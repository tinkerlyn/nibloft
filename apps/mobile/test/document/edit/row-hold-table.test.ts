import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { selectionKey } from "../../../src/database/model/selection";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { readableDocument, readableRows } from "../../../src/downloads/store";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../../src/storage";
import { applyChanges, base64url, markReset, purgeConfirmedPermanentDelete, readFrames, removeConfirmedSpace, replaceCatalog } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation, page, space } from "../../downloads/fixtures";
import { author, device, RESTORED } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, rowFrames, schema, SERVER } from "./row-fixture";
import { expectAccessLocked, expectEnded, expectHeld, recheckRowGrant, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/**
 * The state table of a database row body with unsent work (src/document/edit/README.md, "Every state and event"), one
 * event per row of the README's table and every state of it, for row `r1` with an unsent draft row and with an unsent
 * editor row, each in a cell of its own: what the event does to the state, where the typing shows then (`typingIn`), and
 * the four invariants. The iPad cannot edit a row's body yet, so a draft is the case people meet; a row the catalog
 * lists itself, open in the editor, can have editor rows.
 */

/** Not held (readable); held while the catalog lists its database; held while it does not. */
type State = "none" | "listed" | "unlisted";
/** What a cell leads to. */
type Outcome =
  | State
  | "self" // the catalog still lists the row itself: it is the catalog's page, not held, nothing ended
  | "unreadable" // not held, and not readable until the next catalog or batch
  | "retyped" // not held, and its projection lists it as another page type: its rows stay
  | "released" // the hold goes in this write, and the row is readable
  | "released-later" // held until a catalog lists its database again, which releases it
  | "ended"
  | "locked" // access to its space is unproven: kept as it is, until a fresh exact grant to the row
  | "recovered" // access ended, the body left to the scrub's next step
  | "discarded"
  | "gone"; // nothing is left to keep or send: the hold goes

const states: readonly State[] = ["none", "listed", "unlisted"];

/**
 * Where a cell's outcome leaves the unsent typing for the person, the same for a draft's rows and for editor rows
 * except in `hidden` (`expectTyping`):
 * - `page`: with the page, which is not held: its rows wait to be sent, and the recovery list offers nothing of them;
 * - `held`: once in the recovery list, and in the reader with Retry, Copy and Discard: only the characters typed;
 * - `hidden`: not held, and the page cannot be shown: editor rows as `held`; a draft in the reader only, not listed;
 * - `recovered`: once in the recovery list, and in the reader as recovery text, with Copy and Discard;
 * - `locked`: kept, and shown nowhere: not in the recovery list, not in the reader, and Discard is refused;
 * - `nowhere`: discarded, or the server has it.
 */
const typingIn: Record<Outcome, "page" | "held" | "hidden" | "recovered" | "locked" | "nowhere"> = {
  none: "page",
  self: "page",
  unreadable: "hidden",
  retyped: "hidden",
  released: "page",
  listed: "held",
  unlisted: "held",
  "released-later": "held",
  ended: "recovered",
  locked: "locked",
  recovered: "recovered",
  discarded: "nowhere",
  gone: "nowhere",
};

/** Database `DB` under page `P` in space `w`, both listed with full access. */
const under = (): PageFrame[] => [page("P"), { ...database(), parentId: "P" } as PageFrame];
/** Row `r1` as the catalog lists it when it is a favourite or one of the recents: a page frame of a row under `DB`. */
const rowFrame = (id = "r1"): PageFrame => ({ ...page(id), kind: "row", parentId: DB }) as PageFrame;
/** Row `r1` as the catalog lists it when it is shared directly and its database is not listed: no parent. */
const sharedRow = (id = "r1"): PageFrame => ({ ...page(id), kind: "row", parentId: null }) as PageFrame;
/** Typed into row `r1` right after its release, before its body is back. */
const LATER = "kvwtypedafterrelease";

/** Brings row `r1` to `state`: its database under page `P`; a batch leaves the row out; a catalog drops its database. */
async function reach(d: UnsentRow, state: State) {
  await d.publish(under());
  if (state === "listed") await d.remove("r1");
  // Deleted for good on the web, or out of the account's reach: the trash is complete and shows nothing.
  if (state === "unlisted") await d.publish([page("P")]);
}

/** A catalog that lists neither space `w` nor anything in it. */
const without = (d: UnsentRow, seq: string) => {
  const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } };
  return replaceCatalog(d.replica, d.session(), { incarnation: generation, seq, frameCount: 1, proof: "x".repeat(43) }, [sidebar] as never, Date.now());
};

const all = (outcome: Outcome) => Object.fromEntries(states.map((state) => [state, outcome])) as Record<State, Outcome>;
const unchanged = Object.fromEntries(states.map((state) => [state, state])) as Record<State, Outcome>;
const whenHeld = (none: Outcome, outcome: Outcome): Record<State, Outcome> => ({ none, listed: outcome, unlisted: outcome });

type Kind = UnsentRow["kind"];
const kinds: readonly Kind[] = ["draft", "editor"];
const events: { name: string; kind?: Kind; run: (d: UnsentRow, state: State) => Promise<unknown>; outcome: Record<State, Outcome> }[] = [
  {
    name: "a batch lists it as a Document",
    run: (d) => d.upsert("r1"),
    outcome: { none: "none", listed: "released", unlisted: "released-later" },
  },
  {
    name: "a batch lists it as another page type",
    run: async (d) => {
      const [first, ...rest] = rowFrames(["r1", "r2"]);
      const frames = [{ ...first!, row: { ...first!.row, pageType: "board" } }, ...rest];
      d.projection.snapshot(DB, [schema, ...frames]);
      d.projection.nextFrames(frames);
      expect(await d.model.refresh(selection)).toBe("current");
      expect(await d.replica.read("SELECT 1 FROM database_frames WHERE selection = ? AND subject = 'r1'", [selectionKey(selection)])).toHaveLength(1);
    },
    outcome: whenHeld("retyped", "ended"),
  },
  {
    name: "a batch leaves it out",
    run: async (d, state) => {
      if (state === "none") return d.remove("r1");
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("current");
    },
    outcome: { ...unchanged, none: "listed" },
  },
  {
    name: "its database's projection refused (403, 404, 410: the server's answer for the trash and for lost access alike)",
    run: async (d) => {
      d.projection.fault(() => {
        throw apiError(404, { error: "not_found" });
      });
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("unavailable");
      d.projection.fault();
    },
    outcome: { ...unchanged, none: "listed" },
  },
  {
    name: "a batch while the catalog awaits a grant check (`access_changed`): not published",
    run: async (d) => {
      await d.replica.write((tx) => markReset(tx, "access_changed"));
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("superseded");
    },
    outcome: { ...unchanged, none: "unreadable" },
  },
  {
    name: "a catalog lists its database, and its trash shows the row",
    run: (d) => d.publish(under(), { trash: ["r1"] }),
    outcome: { ...unchanged, unlisted: "listed" },
  },
  {
    name: "a catalog lists its database, and its trash shows nothing",
    run: (d) => d.publish(under()),
    outcome: { ...unchanged, unlisted: "listed" },
  },
  {
    name: "a catalog drops its database, and its trash shows the database",
    run: (d) => d.publish([page("P")], { trash: [DB] }),
    outcome: all("unlisted"),
  },
  {
    name: "a catalog drops its database, and its trash shows nothing, complete and with full access to it and the page above it",
    run: (d) => d.publish([page("P")]),
    outcome: all("unlisted"),
  },
  {
    name: "this iPad leaves its space, and the next catalog lists neither the space nor anything in it",
    run: async (d) => {
      await removeConfirmedSpace(d.replica, "w", generation, Date.now(), "leave");
      await without(d, "9001");
    },
    outcome: all("locked"),
  },
  {
    name: "a catalog of another restore generation, which lists its database",
    run: (d) => d.publish(under(), { generation: RESTORED }),
    outcome: { none: "unreadable", listed: "listed", unlisted: "listed" },
  },
  {
    name: "a catalog of a new session (signed in again), which lists its database",
    run: (d) => d.publish(under(), { session: "session-2" }),
    outcome: { none: "unreadable", listed: "listed", unlisted: "listed" },
  },
  {
    name: "this iPad deletes the row for good (it is in the trash, so no batch lists it)",
    run: async (d, state) => {
      if (state === "none") await d.remove("r1");
      await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now()));
    },
    outcome: all("ended"),
  },
  {
    name: "this iPad deletes its database for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now())),
    outcome: all("ended"),
  },
  {
    // A fact only where the catalog lists the database under that page: one it does not list may have moved.
    name: "this iPad deletes the page above its database for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "P", Date.now())),
    outcome: { none: "ended", listed: "ended", unlisted: "unlisted" },
  },
  {
    name: "this iPad deletes its space",
    run: (d) => removeConfirmedSpace(d.replica, "w", generation, Date.now()),
    outcome: { none: "ended", listed: "ended", unlisted: "unlisted" },
  },
  {
    // Listed itself, the row is the catalog's, and a held row is released; dropped again, its database decides: readable
    // through its projection, nothing happens to it; otherwise it is held (the second table below).
    name: "the catalog lists the row itself (a favourite or one of the recents), then drops it while it still lists its database",
    run: async (d) => {
      await d.publish([...under(), rowFrame()]);
      await d.publish(under());
    },
    outcome: { none: "none", listed: "listed", unlisted: "listed" },
  },
  {
    // A held row's, in the reader. Of a row that is not held, a draft's in the reader and editor rows' in the editor.
    name: "Discard",
    run: (d, state) => (d.kind === "editor" && state === "none" ? d.drafts.discardEdits("r1") : d.drafts.discard("r1")),
    outcome: all("discarded"),
  },
  {
    name: "its last unsent row acknowledged by a late reply while its draft stays",
    kind: "draft",
    run: (d) => d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!)),
    outcome: unchanged,
  },
  {
    name: "its last unsent editor row acknowledged by a late reply, with no draft",
    kind: "editor",
    run: (d) => d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!)),
    outcome: whenHeld("none", "gone"),
  },
  {
    name: "the account recovery scrub",
    run: (d) => d.replica.write((tx) => endAccountDocumentAccess(tx)),
    // The scrub's later step purges every downloaded body (`purgeReplicaDerivedData`), a readable row's too.
    outcome: { ...all("ended"), none: "recovered" },
  },
];

const listed = async (d: UnsentRow) => (await d.replica.read("SELECT 1 FROM sync_frames WHERE key = 'page:' || ?", [DB])).length > 0;
const offered = async (d: UnsentRow) => (await d.sidebarRecovery()).filter((id) => id === "r1").length;
/** Whether row `r1` is readable as a Document: its database's current source projection lists it as one. */
const asDocument = async (d: UnsentRow) =>
  (await d.replica.read(`SELECT 1 ${readableRows} AND r.subject = 'r1' AND coalesce(r.body->>'$.row.pageType', 'document') = 'document'`)).length > 0;
/** Row `r1`'s body as the reader opens it (`readableDocument`): stored, of the catalog's generation, the row readable. */
const body = async (d: UnsentRow) => (await d.replica.read(`SELECT 1 ${readableDocument}`, ["r1"])).length > 0;
/** Whether the catalog lists row `r1` itself (a favourite, one of the recents, shared directly). */
const selfListed = async (d: UnsentRow) => (await d.replica.read("SELECT 1 FROM sync_frames WHERE key = 'page:r1'")).length > 0;
/**
 * Row `r1`, listed by the catalog itself, readable as a Document through its own frame: its body stored and readable,
 * and the catalog awaiting no grant check (the drafts read nothing while it does).
 */
const selfReadable = async (d: UnsentRow) => (await d.replica.read("SELECT 1 FROM sync_catalog WHERE reset IS NULL")).length > 0 && (await body(d));

/**
 * The typing shows where the outcome says (`typingIn`), and nowhere else. Read before anything else runs, so that this
 * is what the event itself leaves. `typed`: the text, when the row has more than one kind of unsent work.
 */
async function expectTyping(d: UnsentRow, outcome: Outcome, typed = TYPED) {
  const reader = await d.drafts.read("r1");
  const where = typingIn[outcome];
  if (where === "recovered") {
    expect(await offered(d)).toBe(1);
    expect(reader).toMatchObject({ text: typed, recovered: true });
    return;
  }
  const unsent = (await d.unsent()).length;
  if (where === "locked") {
    expect(unsent).toBe(1);
    expect(await offered(d)).toBe(0);
    expect(await d.drafts.authored("r1")).toBe(false);
    expect(reader).toBeUndefined();
    return;
  }
  if (unsent && (where === "held" || (where === "hidden" && d.kind === "editor"))) {
    expect(await offered(d)).toBe(1);
    expect(await d.drafts.authored("r1")).toBe(true);
    const edited = await d.replica.read("SELECT 1 FROM document_edits WHERE page_id = 'r1'");
    // A draft of an earlier restore generation is never sent, and says why.
    expect(reader).toEqual({ text: typed, issue: d.kind === "draft" && d.generation() !== generation ? "generation" : "forbidden", ...(edited.length && { edits: true }) });
    return;
  }
  // A draft that has not retired is the page's own reading (`expectInvariants`), and a restore lists it as unsent.
  if (d.kind === "draft" && (await d.draft()) === 0) {
    if (d.generation() === generation) expect(await offered(d)).toBe(0);
    return;
  }
  expect(await offered(d)).toBe(0);
  expect(reader).toBeUndefined();
}

/**
 * What `outcome` says about row `r1` right after the event. `hold`: the database a hold records, `DB`, or the row itself
 * when the replica cannot name its database.
 */
async function expectOutcome(d: UnsentRow, outcome: Outcome, hold = DB) {
  if (outcome === "locked") return expectAccessLocked(d);
  if (outcome === "ended") return expectEnded(d);
  if (outcome === "self") {
    expect(await selfListed(d)).toBe(true);
    expect(await d.held()).toBe(false);
    expect(await d.recovered("r1")).toBeUndefined();
    if (d.kind === "draft") expect(await d.draft()).toBe(0);
    return;
  }
  if (outcome === "recovered") {
    expect(await d.held()).toBe(false);
    expect(await d.unsent()).toEqual([]);
    if (d.kind === "draft") expect(await d.draft()).toBe(1);
    expect(await d.recovered("r1")).toBe(TYPED);
    return;
  }
  if (outcome === "discarded") {
    expect(await d.held()).toBe(false);
    expect(await d.unsent()).toEqual([]);
    expect(await d.recovered("r1")).toBeUndefined();
    expect(await offered(d)).toBe(0);
    expect(await scanReplica(d.replica, [TYPED])).toEqual([]);
    return;
  }
  if (outcome === "gone") {
    expect(await d.held()).toBe(false);
    expect(await d.unsent()).toEqual([]);
    expect(await d.recovered("r1")).toBeUndefined();
    return;
  }
  if (["none", "released", "unreadable", "retyped"].includes(outcome)) {
    expect(await d.held()).toBe(false);
    expect(await selfListed(d)).toBe(false);
    expect(await d.readable("r1")).toBe(outcome !== "unreadable");
    expect(await d.recovered("r1")).toBeUndefined();
    if (d.kind === "draft") expect(await d.draft()).toBe(0);
    return;
  }
  // Held (released later too, until the catalog that lists its database again).
  expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: hold })]);
  expect(await selfListed(d)).toBe(false);
  expect(await d.readable("r1")).toBe(false);
  expect(await d.recovered("r1")).toBeUndefined();
  if (d.kind === "draft") expect(await d.draft()).toBe(0);
  expect(await listed(d)).toBe(outcome === "listed");
  if (outcome === "released-later") {
    await d.publish(under());
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(true);
  }
}

/**
 * Invariant 4's first moment, right after a release and before the row's body is downloaded again (the hold purged
 * it): readable as a Document and not held, no body stored. The draft had its body once, so the server holds text its
 * read now lacks: it waits (the reader's loading state), with no text and no base, and a save is refused; the earlier
 * typing stays in its unsent row. Once the body is back the whole text is shown, the server's and the typing, and can
 * be edited; what is typed then is kept, and sent once with the rest (`expectSent`).
 */
async function expectReleased(d: UnsentRow) {
  expect(await asDocument(d)).toBe(true);
  expect(await d.held()).toBe(false);
  expect(await body(d)).toBe(false);
  expect(await d.drafts.read("r1")).toEqual({ text: "", awaitingBody: true });
  await expect(d.drafts.save("r1", `${TYPED}\n${LATER}`, undefined)).rejects.toBeInstanceOf(ConnectionError);
  expect(await d.unsent()).toHaveLength(1);
  await d.download(d.server.snapshot("r1").update, "r1");
  const reader = await d.drafts.read("r1");
  expect(reader).toMatchObject({ issue: undefined, base: expect.anything() });
  expect(reader!.text.split("\n").sort()).toEqual([`alpha ${SERVER}r1 omega`, TYPED].sort());
  await d.drafts.save("r1", `${reader!.text}\n${LATER}`, reader!.base);
  expect((await d.drafts.read("r1"))?.text).toBe(`${reader!.text}\n${LATER}`);
}

/**
 * The four invariants, whatever the cell: the typing is still sendable or offered once (or the server has it, or the
 * person discarded it); nothing is sent twice; nothing of other people's text is readable for a row its database's
 * projection does not list; a row readable as a Document is not held, and once its body is back (always, but right
 * after a release: `expectReleased`) its body is stored and shown, the server's text with the typing. `later`: text
 * was typed right after the release. (A row listed as another page type keeps its Document rows while it is not held:
 * see "Not yet supported" in the README.) A row the catalog lists itself is readable through its own frame. `frames`:
 * what a catalog that lets the row be read lists, when the invariant has to send the typing.
 */
async function expectInvariants(d: UnsentRow, outcome: Outcome, later = false, frames = under()) {
  if (outcome === "locked") return;
  const self = await selfListed(d);
  const listedRow = self || (await d.readable("r1"));
  const readable = self ? await selfReadable(d) : await asDocument(d);
  const isHeld = await d.held();
  const reader = await d.drafts.read("r1");
  const retired = await d.draft();
  // Access ended: the draft retired, or editor rows became recovery text.
  const ended = d.kind === "draft" ? !!retired : (await d.recovered("r1")) !== undefined;
  const unsent = (await d.unsent()).length;
  let sendable = false;
  if (outcome === "discarded") expect(await offered(d)).toBe(0);
  else if (ended) {
    expect(await d.recovered("r1")).toBe(TYPED);
    expect(await offered(d)).toBe(1);
  } else if (!unsent) {
    // Acknowledged: the server has the typing; the draft keeps it until it retires.
    expect(await d.recovered("r1")).toBeUndefined();
  } else if (isHeld) {
    expect(await offered(d)).toBe(1);
    expect(reader?.text).toBe(TYPED);
    if (d.kind === "editor") expect(await d.head("r1")).toBe("gone");
  } else if (readable) sendable = true;
  // Editor rows of an earlier restore generation: the sender reconciles them once the restored body is downloaded
  // (access.test.ts, "reconciliation after a restore"); a draft's are offered by the reader (below).
  else if (d.kind === "editor" && d.generation() !== generation) expect(unsent).toBeGreaterThan(0);
  // Unreadable, neither held nor ended: offered by the reader, or a draft of an earlier session or of a catalog that
  // awaits a grant check. Editor rows and such a draft wait for the row to be readable again and are then sent.
  else if (d.kind === "editor" || reader?.text !== TYPED) sendable = true;
  if (!listedRow) expect(JSON.stringify(reader ?? null)).not.toContain(SERVER);
  if (!readable && (isHeld || ended)) expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  if (readable) {
    expect(isHeld).toBe(false);
    expect(await body(d)).toBe(true);
    if (d.kind === "draft" && reader && !retired) {
      expect(reader.text).toContain(SERVER + "r1");
      expect(reader.text).toContain(TYPED);
      if (later) expect(reader.text).toContain(LATER);
    }
  }
  for (let i = 0; i < 2; i++) await d.flush();
  const accepted = d.accepted();
  expect(new Set(accepted.map(({ id }) => id)).size).toBe(accepted.length);
  expect(accepted.length).toBeLessThanOrEqual(later ? 2 : 1);
  expect(d.server.text("r1").split(TYPED).length - 1).toBeLessThanOrEqual(1);
  expect(d.server.text("r1").split(LATER).length - 1).toBe(later ? 1 : 0);
  if (isHeld) expect(d.sent()).toEqual([]);
  if (sendable && !["released", "released-later"].includes(outcome)) {
    if (!readable) await d.publish(frames);
    if (!(await selfListed(d)) && !(await asDocument(d))) await d.upsert("r1");
    await expectSent(d, false, frames);
  }
}

/**
 * Released: its unsent row is sent once with its bytes, under its ID, or under a new one when it was written in an
 * earlier session (the sender reconciles it, `reconcileDocumentRows`), once its body is downloaded again; and what was
 * typed right after the release (`later`), once, after it.
 */
async function expectSent(d: UnsentRow, later = false, frames = under()) {
  await d.publish(frames);
  await d.download(d.server.snapshot("r1").update, "r1");
  for (let i = 0; i < 3; i++) await d.flush();
  const accepted = d.accepted();
  expect(accepted[0]).toEqual({ id: d.session() === "session" ? d.before[0] : expect.any(String), update: d.beforeBytes });
  expect(accepted).toHaveLength(later ? 2 : 1);
  expect(d.server.text("r1").split(TYPED).length - 1).toBe(1);
  expect(d.server.text("r1").split(LATER).length - 1).toBe(later ? 1 : 0);
  expect(await d.recovered("r1")).toBeUndefined();
}

describe("the state table of a database row body with unsent work", () => {
  for (const event of events) {
    describe(event.name, () => {
      for (const state of states) {
        const outcome = event.outcome[state];
        for (const kind of event.kind ? [event.kind] : kinds) {
          it(`${state} (${kind}) → ${outcome}, the typing: ${typingIn[outcome]}`, async () => {
            const d = await unsentRow(kind);
            await reach(d, state);
            await event.run(d, state);
            await expectTyping(d, outcome);
            await expectOutcome(d, outcome);
            const released = outcome === "released" || outcome === "released-later";
            // What is typed right after a release goes through the draft's own field; editor rows are only sent.
            const later = released && kind === "draft";
            if (later) await expectReleased(d);
            if (released) await expectSent(d, later);
            await expectInvariants(d, outcome, later);
          });
        }
      }
    });
  }
});

/**
 * The second table: row `r1` with unsent work while the catalog lists it itself (a favourite, one of the recents,
 * shared directly), every state against every event, then the same four invariants. While the catalog lists the row it
 * is the catalog's page: readable through its own frame whatever its database's projection says, and the batches leave
 * it alone. Once the catalog drops it, its database decides, as for any row with unsent work: readable through its
 * database's projection, nothing happens to it; otherwise it is held. Being dropped never ends it, never clears its
 * database's projection, and what the trash shows plays no part.
 *
 * - `readable`: the catalog lists the row and its database (under page `P`), whose projection lists the row;
 * - `left`: the same, but a batch left the row out (trashed on the web, say): only its own frame lets it be read;
 * - `alone`: the catalog lists the row with no parent (shared directly, its database not listed), and page `P`; the
 *   replica knows its database from the frames it kept (`document_row_sources`) and, for a draft, the draft;
 * - `unnamed`: as `alone`, with unsent editor rows and no draft, and no recorded source (as on an iPad that opened the
 *   row from the catalog alone): a hold records the row itself as its database.
 */
type SelfState = "readable" | "left" | "alone" | "unnamed";
const selfStates: readonly SelfState[] = ["readable", "left", "alone", "unnamed"];
/** What the catalog lists in each state. */
const selfFrames = (state: SelfState): PageFrame[] => (state === "readable" || state === "left" ? [...under(), rowFrame()] : [page("P"), sharedRow()]);
/** The same catalog without the row. */
const selfDropped = (state: SelfState): PageFrame[] => (state === "readable" || state === "left" ? under() : [page("P")]);

async function reachSelf(d: UnsentRow, state: SelfState) {
  await d.publish(selfFrames(state));
  if (state === "left") await d.remove("r1");
  if (state === "unnamed") {
    await d.replica.write((tx) => tx.run({ table: "document_row_sources", key: "r1" }, "DELETE FROM document_row_sources WHERE page_id = 'r1'"));
    expect(await d.replica.read("SELECT 1 FROM database_frames WHERE subject = 'r1'")).toEqual([]);
    expect(await d.draft()).toBeUndefined();
  }
  expect(await selfReadable(d)).toBe(true);
  expect(await d.readable("r1")).toBe(state === "readable");
}

const selfAll = (outcome: Outcome | null) => Object.fromEntries(selfStates.map((state) => [state, outcome])) as Record<SelfState, Outcome | null>;
/** Dropped: readable through its database's projection, held while its database is listed, held while it is not. */
const dropped: Record<SelfState, Outcome> = { readable: "none", left: "listed", alone: "unlisted", unnamed: "unlisted" };
const heldDropped: Record<SelfState, Outcome> = { readable: "listed", left: "listed", alone: "unlisted", unnamed: "unlisted" };
const editorFrame = (frame: PageFrame) => ({ ...frame, role: "editor" }) as PageFrame;
/** The first table's event whose name starts with `prefix`, for an event that does not depend on the state. */
const named = (prefix: string) => (d: UnsentRow) => events.find(({ name }) => name.startsWith(prefix))!.run(d, "none");

const selfEvents: {
  name: string;
  /** Which unsent work: each in a cell of its own, unless one is named. `unnamed` is editor rows. */
  kind?: Kind;
  run: (d: UnsentRow, state: SelfState) => Promise<unknown>;
  outcome: Record<SelfState, Outcome | null>;
}[] = [
  { name: "a batch lists it as a Document", run: (d) => d.upsert("r1"), outcome: selfAll("self") },
  { name: "a batch lists it as another page type", run: named("a batch lists it as another page type"), outcome: selfAll("self") },
  {
    name: "a batch leaves it out",
    run: async (d, state) => {
      if (state === "readable") return d.remove("r1");
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("current");
    },
    outcome: selfAll("self"),
  },
  { name: "its database's projection refused (403, 404, 410)", run: named("its database's projection refused"), outcome: selfAll("self") },
  {
    name: "a batch while the catalog awaits a grant check (`access_changed`): not published",
    run: named("a batch while the catalog awaits a grant check"),
    outcome: selfAll("self"),
  },
  { name: "a catalog lists it and its database", run: (d) => d.publish([...under(), rowFrame()]), outcome: selfAll("self") },
  {
    name: "a catalog drops its database and still lists the row, its trash showing the database",
    run: (d) => d.publish([page("P"), sharedRow()], { trash: [DB] }),
    outcome: selfAll("self"),
  },
  {
    name: "a catalog drops its database and still lists the row, its trash showing nothing",
    run: (d) => d.publish([page("P"), sharedRow()]),
    outcome: selfAll("self"),
  },
  {
    name: "this iPad leaves its space, and the next catalog lists neither the space nor anything in it",
    run: async (d) => {
      await removeConfirmedSpace(d.replica, "w", generation, Date.now(), "leave");
      await without(d, "9003");
    },
    // As in the first table: nothing shows any more that the space is the account's own.
    outcome: selfAll("locked"),
  },
  {
    name: "a catalog of another restore generation, which lists it",
    run: (d, state) => d.publish(selfFrames(state), { generation: RESTORED }),
    outcome: selfAll("self"),
  },
  {
    name: "a catalog of a new session (signed in again), which lists it",
    run: (d, state) => d.publish(selfFrames(state), { session: "session-2" }),
    outcome: selfAll("self"),
  },
  {
    name: "this iPad deletes the row for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now())),
    outcome: selfAll("ended"),
  },
  {
    // Listed under its database, the row is below it. Listed alone, it ends only where its database's current source
    // projection lists it, which no projection does once the catalog dropped the database: a database the replica only
    // recorded for it may be stale (the row moved), so the catalog's next write decides, as for any page it lists.
    name: "this iPad deletes its database for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now())),
    outcome: { readable: "ended", left: "ended", alone: "self", unnamed: "self" },
  },
  {
    name: "this iPad deletes the page above its database for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "P", Date.now())),
    outcome: { readable: "ended", left: "ended", alone: "self", unnamed: "self" },
  },
  { name: "this iPad deletes its space", run: (d) => removeConfirmedSpace(d.replica, "w", generation, Date.now()), outcome: selfAll("ended") },
  {
    // Editor rows of a page the catalog lists are discarded in the editor.
    name: "Discard",
    run: (d) => (d.kind === "editor" ? d.drafts.discardEdits("r1") : d.drafts.discard("r1")),
    outcome: selfAll("discarded"),
  },
  {
    name: "its last unsent row acknowledged by a late reply while its draft stays",
    kind: "draft",
    run: (d) => d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!)),
    outcome: { ...selfAll("self"), unnamed: null },
  },
  {
    name: "its last unsent editor row acknowledged by a late reply, with no draft",
    kind: "editor",
    run: (d) => d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!)),
    outcome: selfAll("self"),
  },
  // The catalog's body stays until the scrub's later step purges every downloaded body (`purgeReplicaDerivedData`).
  { name: "the account recovery scrub", run: (d) => d.replica.write((tx) => endAccountDocumentAccess(tx)), outcome: selfAll("recovered") },
  // The catalog drops the row: from now on its database decides.
  {
    name: "the catalog drops it (out of the recents, no longer a favourite), its trash showing nothing",
    run: (d, state) => d.publish(selfDropped(state)),
    outcome: dropped,
  },
  { name: "the catalog drops it, its trash showing it", run: (d, state) => d.publish(selfDropped(state), { trash: ["r1"] }), outcome: dropped },
  {
    name: "the catalog drops it, its trash past its first 50",
    run: (d, state) => d.publish(selfDropped(state), { more: true }),
    outcome: dropped,
  },
  {
    name: "the catalog drops it, with edit access only (the trash cannot show it)",
    run: (d, state) => d.publish(selfDropped(state).map(editorFrame)),
    outcome: dropped,
  },
  {
    name: "the catalog drops it and its database, its trash showing the database",
    run: (d) => d.publish([page("P")], { trash: [DB] }),
    outcome: selfAll("unlisted"),
  },
  { name: "the catalog drops it and its database, its trash showing nothing", run: (d) => d.publish([page("P")]), outcome: selfAll("unlisted") },
  {
    // Row `r2` has no unsent work, so its drop clears the database's projection (the catalog-page rule), and row `r1`
    // can no longer be read through it: held, not ended, until the database's next batch.
    name: "the catalog drops it and another row of its database that it listed, without unsent work",
    run: async (d, state) => {
      const other = state === "readable" || state === "left" ? rowFrame("r2") : sharedRow("r2");
      await d.publish([...selfFrames(state), other]);
      await d.publish(selfDropped(state));
    },
    outcome: heldDropped,
  },
  {
    name: "a catalog of another restore generation, which no longer lists it",
    run: (d, state) => d.publish(selfDropped(state), { generation: RESTORED }),
    outcome: heldDropped,
  },
  {
    name: "a catalog of a new session (signed in again), which no longer lists it",
    run: (d, state) => d.publish(selfDropped(state), { session: "session-2" }),
    outcome: heldDropped,
  },
  {
    // The catalog's own rule for its pages, unchanged: editor rows end, and a page created on this iPad keeps the
    // drafts' rules.
    name: "a catalog lists it as another page type",
    kind: "editor",
    run: (d, state) => d.publish(selfFrames(state).map((frame) => (frame.id === "r1" ? ({ ...frame, pageType: "board" } as PageFrame) : frame))),
    outcome: selfAll("ended"),
  },
];

describe("the state table of a database row body with unsent work that the catalog lists itself", () => {
  for (const event of selfEvents) {
    describe(event.name, () => {
      for (const state of selfStates) {
        const outcome = event.outcome[state];
        if (!outcome) continue;
        for (const kind of state === "unnamed" ? (["editor"] as const) : event.kind ? [event.kind] : kinds) {
          it(`${state} (${kind}) → ${outcome}, the typing: ${typingIn[outcome]}`, async () => {
            const d = await unsentRow(kind);
            await reachSelf(d, state);
            await event.run(d, state);
            await expectTyping(d, outcome);
            await expectOutcome(d, outcome, state === "unnamed" ? "r1" : DB);
            await expectInvariants(d, outcome, false, selfFrames(state));
          });
        }
      }
    });
  }
});

/** Restored: the catalog lists `frames`, then the database's projection lists the row; its row is sent once. */
async function expectSentAfterRestore(d: UnsentRow, frames: PageFrame[]) {
  await d.publish(frames);
  await d.upsert("r1");
  await d.publish(frames);
  if (await d.locked()) {
    await expectAccessLocked(d);
    await recheckRowGrant(d, frames.find(({ id }) => id === DB)!);
  }
  expect(await d.held()).toBe(false);
  await d.download(d.server.snapshot("r1").update, "r1");
  for (let i = 0; i < 2; i++) await d.flush();
  expect(await d.recovered("r1")).toBeUndefined();
  expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
}

type Catalog = Parameters<typeof replaceCatalog>[3];
let seq = 5_000;
/** A catalog with the space's role given (the access fixture's always has `space()` as owner). */
async function publishAs(d: UnsentRow, frames: PageFrame[], spaceRole: string) {
  const list = [
    { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } },
    { ...space(), role: spaceRole },
    ...frames,
  ] as Catalog;
  seq++;
  await replaceCatalog(d.replica, d.session(), { incarnation: generation, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, Date.now());
}

describe("a row whose database leaves the catalog is held, whatever the catalog's trash shows (the fourth check's findings)", () => {
  it("its database moved under another page, which is then trashed, between two catalogs: held; restored there, sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish([page("P1"), page("P2"), { ...database(), parentId: "P1" } as PageFrame]);
    expect(await d.readable("r1")).toBe(true);
    // On the web the database moves under P2, then P2 is trashed: the trash lists P2 only.
    await d.publish([page("P1")], { trash: ["P2"] });
    await expectHeld(d);
    await expectSentAfterRestore(d, [page("P1"), page("P2"), { ...database(), parentId: "P2" } as PageFrame]);
  });

  it("…or P2 deleted for good from this iPad: the catalog does not list the database, so it stays held; deleting the database ends it", async () => {
    const d = await unsentRow("draft");
    await d.publish([page("P1"), page("P2"), { ...database(), parentId: "P1" } as PageFrame]);
    await d.publish([page("P1")], { trash: ["P2"] });
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "P2", Date.now()));
    await expectHeld(d);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
    await expectEnded(d);
  });

  it("access lowered from a full grant to edit in the interval that trashes the database: held; restored with edit access, sent once", async () => {
    const d = await unsentRow("draft");
    // A space member as commenter, with a full grant on the top-level database.
    await publishAs(d, [{ ...database(), role: "full" } as PageFrame], "commenter");
    expect(await d.readable("r1")).toBe(true);
    await publishAs(d, [], "commenter");
    await expectAccessLocked(d);
    await expectSentAfterRestore(d, [{ ...database(), role: "editor" } as PageFrame]);
  });

  it("control: the space role lowered from owner to commenter in the catalog that drops the database: held", async () => {
    const d = await unsentRow("draft");
    await publishAs(d, [{ ...database(), role: "full" } as PageFrame], "owner");
    await publishAs(d, [], "commenter");
    await expectAccessLocked(d);
  });

  for (const [label, frames, options] of [
    ["the trash past its first 50", under(), { more: true }],
    ["edit access only to the page and the database", under().map((frame) => ({ ...frame, role: "editor" }) as PageFrame), {}],
    ["full access to the database but not to the page above it", [{ ...page("P"), role: "editor" } as PageFrame, under()[1]!], {}],
    ["in a space the account is no member of", [{ ...database(), workspaceId: "elsewhere" } as PageFrame], {}],
    ["the trash complete, everything in full access, and showing nothing (deleted for good, or out of reach)", under(), {}],
    ["the trash showing the page above it", under(), { trash: ["P"] }],
  ] as const) {
    it(`${label}: held; restored, sent once`, async () => {
      const source = frames.find(({ id }) => id === DB)!;
      const d = await unsentRow("draft", false, source);
      await d.publish([...frames]);
      expect(await d.readable("r1")).toBe(true);
      await d.publish([], { ...options, trash: "trash" in options ? [...options.trash] : [] });
      if (source.workspaceId === "elsewhere") await expectAccessLocked(d);
      else await expectHeld(d);
      await expectSentAfterRestore(d, [...frames]);
    });
  }

  it("control: a batch fetched before the trash and written after the catalog that shows it: superseded, held, sent once after the restore", async () => {
    const d = await unsentRow("draft");
    let once = true;
    d.projection.fault(async () => {
      if (!once) return;
      once = false;
      await d.publish([], { trash: [DB] });
    });
    d.projection.next([]);
    await d.model.refresh(selection);
    await expectHeld(d);
    d.projection.fault();
    await expectSentAfterRestore(d, [database()]);
  });
});

describe("this iPad deleting for good what is above a held row ends it only where the catalog lists its database (the fifth check's findings)", () => {
  /** Database `DB` under page `P`, under page `G`, in space `w`. */
  const nested = (): PageFrame[] => [page("G"), { ...page("P"), parentId: "G" } as PageFrame, { ...database(), parentId: "P" } as PageFrame];
  const deleteHere = (d: UnsentRow, id: string) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, id, Date.now()));
  /** A catalog with the spaces given (the access fixture's always has space `w`), and `trash` in its trash. */
  async function publishSpaces(d: UnsentRow, spaces: string[], frames: PageFrame[]) {
    const list = [
      { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } },
      ...spaces.map((id) => space(id)),
      ...frames,
    ] as Catalog;
    seq++;
    await replaceCatalog(
      d.replica,
      d.session(),
      { incarnation: generation, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) },
      list,
      Date.now(),
    );
  }

  for (const [level, deleted] of [
    ["the page above its database", "P"],
    ["the page above that", "G"],
  ] as const) {
    it(`held while the catalog lists its database there, this iPad deletes ${level} for good: access ends, the typing offered once`, async () => {
      const d = await unsentRow("draft");
      await d.publish(nested());
      await d.remove("r1");
      await expectHeld(d);
      await deleteHere(d, deleted);
      await expectEnded(d);
      expect(await offered(d)).toBe(1);
    });
  }

  it("held while the catalog lists its database in its space, this iPad deletes the space: access ends", async () => {
    const d = await unsentRow("draft");
    await d.publish(nested());
    await d.remove("r1");
    await removeConfirmedSpace(d.replica, "w", generation, Date.now());
    await expectEnded(d);
  });

  it("a database the catalog lists under a parent it does not list (a grant on the database alone): deleting that parent ends it", async () => {
    const d = await unsentRow("draft");
    await d.publish([{ ...database(), parentId: "X" } as PageFrame]);
    await d.remove("r1");
    await deleteHere(d, "Y");
    await expectHeld(d);
    await deleteHere(d, "X");
    await expectEnded(d);
  });

  for (const [level, deleted] of [
    ["the row", "r1"],
    ["its database", DB],
  ] as const) {
    it(`its database no longer listed, this iPad deletes ${level} for good: access ends, the typing offered once`, async () => {
      const d = await unsentRow("draft");
      await d.publish(nested());
      await d.publish([page("G"), { ...page("P"), parentId: "G" } as PageFrame]);
      await expectHeld(d);
      await deleteHere(d, deleted);
      await expectEnded(d);
      expect(await offered(d)).toBe(1);
    });
  }

  for (const [level, remove] of [
    ["the page above its database", (d: UnsentRow) => deleteHere(d, "P")],
    ["the page above that", (d: UnsentRow) => deleteHere(d, "G")],
    ["its space", (d: UnsentRow) => removeConfirmedSpace(d.replica, "w", generation, Date.now())],
  ] as const) {
    it(`its database no longer listed, this iPad deletes ${level} for good: still held, as where the database is now is unknown`, async () => {
      const d = await unsentRow("draft");
      await d.publish(nested());
      await d.publish([page("G"), { ...page("P"), parentId: "G" } as PageFrame]);
      await remove(d);
      await expectHeld(d);
      expect(await offered(d)).toBe(1);
    });
  }

  it("this iPad deletes a page not above it, or leaves its space: still held", async () => {
    const d = await unsentRow("draft");
    await d.publish([...nested(), page("Q")]);
    await d.publish([page("Q")]);
    await expectHeld(d);
    await deleteHere(d, "Q");
    await expectHeld(d);
    await removeConfirmedSpace(d.replica, "w", generation, Date.now(), "leave");
    await without(d, "9002");
    await expectAccessLocked(d);
  });

  it("held while its database is listed, which then moves under another page: deleting the page it was under leaves the hold", async () => {
    const d = await unsentRow("draft");
    await d.publish([...nested(), page("Q")]);
    await d.remove("r1");
    // The database moves under Q; the catalog lists it there, so that is where it is.
    await d.publish([...nested().slice(0, 2), page("Q"), { ...database(), parentId: "Q" } as PageFrame]);
    await deleteHere(d, "P");
    await expectHeld(d);
    await deleteHere(d, "Q");
    await expectEnded(d);
  });

  it("E1: the database moved under P2, then P2 trashed, between two catalogs; this iPad deletes P1, where it was last listed: still held; P2 restored, sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish([page("P1"), page("P2"), { ...database(), parentId: "P1" } as PageFrame]);
    await d.publish([page("P1")], { trash: ["P2"] });
    await d.publish([], { trash: ["P2", "P1"] });
    // The server deletes P1 and what is under it now: the database is under P2.
    await deleteHere(d, "P1");
    await expectHeld(d);
    await expectSentAfterRestore(d, [page("P2"), { ...database(), parentId: "P2" } as PageFrame]);
  });

  it("E3: the page above it moved from G to H while the database is out of view; this iPad deletes G: still held; restored, sent once", async () => {
    const d = await unsentRow("draft");
    const P = (parent: string) => ({ ...page("P"), parentId: parent }) as PageFrame;
    await d.publish([page("G"), page("H"), P("G"), { ...database(), parentId: "P" } as PageFrame]);
    // The database trashed on the web, the trash past its first 50; then P moved under H.
    await d.publish([page("G"), page("H"), P("G")], { more: true });
    await d.publish([page("G"), page("H"), P("H")], { more: true });
    await d.publish([page("H"), P("H")], { trash: ["G"] });
    await deleteHere(d, "G");
    await expectHeld(d);
    await expectSentAfterRestore(d, [page("H"), P("H"), { ...database(), parentId: "P" } as PageFrame]);
  });

  it("keeps the row locked when its database is later listed in a different workspace", async () => {
    const d = await unsentRow("draft");
    await publishSpaces(d, ["w"], [database()]);
    await publishSpaces(d, ["w"], []);
    await removeConfirmedSpace(d.replica, "w", generation, Date.now(), "delete");
    await expectAccessLocked(d);
    // Invited to w2: the database is listed there, and its projection lists the row.
    const there = [{ ...database(), workspaceId: "w2" } as PageFrame];
    await publishSpaces(d, ["w2"], there);
    await d.upsert("r1");
    await publishSpaces(d, ["w2"], there);
    await recheckRowGrant(d, there[0]!);
    await expectAccessLocked(d);
  });

  it("E4: nothing moved, the database dropped (the trash past its first 50), then the page above it trashed and deleted from this iPad: still held, as in E1, which no catalog tells from it; deleting the database ends it", async () => {
    const d = await unsentRow("draft");
    await d.publish([page("P1"), { ...database(), parentId: "P1" } as PageFrame]);
    await d.publish([page("P1")], { more: true });
    await d.publish([], { trash: ["P1"] });
    await deleteHere(d, "P1");
    await expectHeld(d);
    await deleteHere(d, DB);
    await expectEnded(d);
  });
});

/** A delta catalog (`applyChanges`) that removes page `id` from the stored catalog. */
async function removeByDelta(d: UnsentRow, id: string) {
  const frames = await d.replica.readSnapshot(readFrames);
  const index = frames.findIndex((frame) => frame.type === "page" && frame.id === id);
  const mask = new Uint8Array(Math.ceil(frames.length / 8));
  mask[index >> 3]! |= 1 << (index % 8);
  await applyChanges(
    d.replica,
    d.session(),
    frames,
    {
      changes: [{ type: "remove", mask: base64url(mask) }],
      watermark: { incarnation: generation, seq: "900000", frameCount: frames.length - 1, proof: "x".repeat(43) },
      cursor: { stream: "catalog", generation, position: "900000" },
    },
    Date.now(),
  );
}

describe("a row with unsent work that the catalog lists itself (a favourite or one of the recents) is held by the row rule once it drops it", () => {
  // These four were expected failures while such a row followed the catalog-page rule (main and v0.2.0): `purgePage`
  // ended its access when the catalog stopped listing it, and cleared its database's projection, unless the catalog's
  // trash showed it, which held it only until the trash no longer did.
  it("dropped from the recents while its database still lists it, the row's access does not end", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.publish([database()]);
    expect(await d.draft()).toBe(0);
  });

  it("dropped from the recents while its database still lists it, its database's projection is kept", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.publish([database()]);
    expect(await d.projected()).toBe(true);
  });

  it("trashed on the web, the trash shows it, then a catalog whose trash is past its first 50: access does not end", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await d.publish([database()], { more: true });
    expect(await d.draft()).toBe(0);
  });

  it("trashed by itself while the account has edit access only (the trash cannot show it): access does not end", async () => {
    const d = await unsentRow("draft");
    const editor = (frame: PageFrame) => ({ ...frame, role: "editor" }) as PageFrame;
    await d.publish([editor(database()), editor(rowFrame())]);
    await d.remove("r1");
    await d.publish([editor(database())]);
    expect(await d.draft()).toBe(0);
  });

  it("control: trashed on the web, the trash shows it, restored: sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await d.publish([database(), rowFrame()]);
    await d.upsert("r1");
    await d.publish([database(), rowFrame()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 3; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
  });

  it("dropped while its projection lists it: nothing of it changes; its body stays, and the catalog's title entry and page index row go", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    const indexed = () => d.replica.read<{ source: string }>("SELECT source FROM replica_search_entries WHERE page_id = 'r1' ORDER BY source");
    const pageRow = () => d.replica.read("SELECT 1 FROM search_pages WHERE page_id = 'r1'");
    expect(await indexed()).toContainEqual({ source: "catalog" });
    expect(await pageRow()).toHaveLength(1);
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    expect(await body(d)).toBe(true);
    expect(await d.drafts.read("r1")).toMatchObject({ issue: undefined, text: expect.stringContaining(SERVER + "r1") });
    expect(await indexed()).not.toContainEqual({ source: "catalog" });
    expect(await pageRow()).toEqual([]);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    // Its database's next batch leaves it out: held, by the row rule, and nothing of its body is left.
    await d.remove("r1");
    await expectHeld(d);
  });

  it("dropped by a delta catalog while its projection lists it: not held, its body stays; the next whole catalog lets it be read, and it is sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), rowFrame()]);
    await removeByDelta(d, "r1");
    expect(await d.held()).toBe(false);
    // Stored, and unreadable only while the catalog awaits its grant check (`access_changed`), as every row body is.
    expect(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = 'r1' AND body IS NOT NULL")).toHaveLength(1);
    expect(await d.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: "access_changed" }]);
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    await expectSent(d);
  });

  it("dropped by a delta catalog after a batch left it out: held by the row rule; restored, sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), rowFrame()]);
    await d.remove("r1");
    await removeByDelta(d, "r1");
    await expectHeld(d);
    await expectSentAfterRestore(d, under());
  });

  it("dropped by a catalog of another restore generation: the old generation's body and acknowledged rows go, as any row body's, and it is held", async () => {
    const d = await unsentRow("draft");
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "r1", operationId: "acknowledged-r1", bytes: d.ipad.append(" earlier"), origin: "local" });
      yield* acknowledgeDocumentUpdate(tx, "r1", "acknowledged-r1");
    });
    await d.publish([...under(), rowFrame()]);
    await d.publish(under(), { generation: RESTORED });
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: DB })]);
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE page_id = 'r1' AND acknowledged = 1")).toEqual([]);
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
    expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  });

  it("dropped while its projection lists it: what the catalog kept of it goes (backlinks, comment threads, sidebar revision, command proofs, a linked view that lists it); its database's source projection stays", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), page("P"), rowFrame()]);
    const COMMENT = "qzxcommentwordr1";
    const view = selectionKey({ databaseId: DB, owner: { pageId: "P", blockId: "b1" } });
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "library_links" }, "INSERT INTO library_links VALUES ('l1', 'P', 'r1', 'link', 1)");
      yield* tx.run({ table: "personal_comment_pages" }, "INSERT INTO personal_comment_pages(page_id) VALUES ('r1') ON CONFLICT DO NOTHING");
      yield* tx.run({ table: "personal_comment_threads" }, "INSERT INTO personal_comment_threads VALUES ('r1', 't1', ?)", [JSON.stringify({ body: COMMENT })]);
      yield* tx.run({ table: "sidebar_revisions" }, "INSERT INTO sidebar_revisions VALUES ('r1', ?, ?, '{}')", [d.session(), generation]);
      yield* tx.run(
        { table: "sync_command_proofs" },
        "INSERT INTO sync_command_proofs(id, wire_id, generation, session, target_id, expires_at) VALUES ('proof-r1', 'wire-r1', ?, ?, 'r1', 9999999999999)",
        [generation, d.session()],
      );
      yield* tx.run(
        { table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, owner_page, session, generation, state) VALUES (?, ?, 'P', ?, ?, '{}')",
        [view, DB, d.session(), generation],
      );
      yield* tx.run(
        { table: "database_frames" },
        "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES (?, 'row:r1', 'row', 'r1', ?, '{}', 2)",
        [view, DB],
      );
    });
    await d.publish([database(), page("P")]);
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(true);
    expect(await d.projected()).toBe(true);
    expect(await d.replica.read("SELECT 1 FROM library_links WHERE source = 'r1' OR target = 'r1'")).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM personal_comment_threads WHERE page_id = 'r1'")).toEqual([]);
    expect(await scanReplica(d.replica, [COMMENT])).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM sidebar_revisions WHERE page_id = 'r1'")).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM sync_command_proofs WHERE target_id = 'r1'")).toEqual([]);
    expect(await d.replica.read("SELECT state FROM database_selections WHERE key = ?", [view])).toEqual([{ state: null }]);
    expect(await d.replica.read("SELECT 1 FROM database_frames WHERE selection = ?", [view])).toEqual([]);
  });

  it("moved to another database on the web and listed under it, then dropped: held under the database it was listed under, and deleting the database it left ends nothing", async () => {
    const d = await unsentRow("editor");
    await d.publish([database(), database("db2"), rowFrame()]);
    // DB's batch leaves the row out (moved): the replica records DB; the catalog then lists the row under db2.
    await d.remove("r1");
    await d.publish([database(), database("db2"), { ...rowFrame(), parentId: "db2" } as PageFrame]);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    await d.publish([database(), database("db2")]);
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: "db2" })]);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: "db2" }]);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: "db2" })]);
    expect(await d.recovered("r1")).toBeUndefined();
  });

  it("a draft whose rows were all sent, dropped while its projection does not list it: held by the row rule, its draft kept", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    expect(await d.unsent()).toEqual([]);
    await d.remove("r1");
    await d.publish([database()]);
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: DB })]);
    expect(await d.draft()).toBe(0);
    expect(await d.recovered("r1")).toBeUndefined();
  });
});

describe("a row shared directly, its database never listed or downloaded on this iPad, with unsent editor rows", () => {
  it("dropped by the catalog: held under its own id; its body and everything of other people's go, its typing stays; listed again, sent once", async () => {
    const d = await device([sharedRow()]);
    const server = author();
    const base = server.append(`alpha ${SERVER}r1 omega`);
    d.server.web("r1", base);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "r1", operationId: "server-body-r1", bytes: base, origin: "remote" }));
    await d.download(d.server.snapshot("r1").update, "r1");
    const ipad = author();
    ipad.receive(d.server.snapshot("r1").update);
    const typed = ipad.append(TYPED);
    await d.type(typed, TYPED, "r1");
    await d.drafts.journal.settled();
    const [{ operation_id: id }] = await d.replica.read<{ operation_id: string }>(
      "SELECT operation_id FROM document_updates WHERE page_id = 'r1' AND origin = 'local' AND acknowledged = 0",
    );
    expect(await d.replica.read("SELECT 1 FROM document_row_sources WHERE page_id = 'r1'")).toEqual([]);
    await d.publish([]);
    expect(await d.replica.read("SELECT root, database_id FROM document_trash")).toEqual([{ root: "r1", database_id: "r1" }]);
    expect(await d.head("r1")).toBe("gone");
    expect(await scanReplica(d.replica, [SERVER])).toEqual([]);
    expect((await scanReplica(d.replica, [TYPED])).length).toBeGreaterThan(0);
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE page_id = 'r1'")).toEqual([{ operation_id: id }]);
    expect(await d.recovered("r1")).toBeUndefined();
    await d.flush();
    expect(d.requests).toEqual([]);
    // Held through the catalogs after it, whatever their trash shows.
    await d.publish([], { more: true });
    expect(await d.replica.read("SELECT database_id FROM document_trash")).toEqual([{ database_id: "r1" }]);
    // Shared again: listed, released; its body back, the typing is sent once under its id.
    await d.publish([sharedRow()]);
    expect(await d.replica.read("SELECT 1 FROM document_trash")).toEqual([]);
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 3; i++) await d.flush();
    expect(d.server.accepted.filter(({ pageId }) => pageId === "r1").map(({ id: sent }) => sent)).toEqual([id]);
    expect(d.server.text("r1").split(TYPED).length - 1).toBe(1);
  });

  it("dropped by the catalog, then deleted for good from this iPad: access ends, the typing offered once", async () => {
    const d = await device([sharedRow()]);
    await d.type(author().append(TYPED), TYPED, "r1");
    await d.drafts.journal.settled();
    await d.publish([]);
    expect(await d.replica.read("SELECT database_id FROM document_trash")).toEqual([{ database_id: "r1" }]);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now()));
    expect(await d.replica.read("SELECT 1 FROM document_trash")).toEqual([]);
    expect(await d.recovered("r1")).toBe(TYPED);
  });
});

describe("a catalog page's hold that an earlier build gave such a row (the trash showed it) becomes a row hold at the next catalog write", () => {
  /** As an earlier build left it: the trash held the row as a catalog page, recording no database. */
  async function legacyHold(d: UnsentRow, forget: { source?: boolean } = {}) {
    await d.publish([database(), rowFrame()]);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_trash", key: "r1" }, "UPDATE document_trash SET database_id = NULL WHERE page_id = 'r1'");
      if (forget.source) yield* tx.run({ table: "document_row_sources", key: "r1" }, "DELETE FROM document_row_sources WHERE page_id = 'r1'");
    });
    expect(await d.hold()).toEqual([{ root: "r1", database_id: null }]);
  }

  it("its database known through the frames the replica kept (`document_row_sources`): held by the row rule; restored, sent once", async () => {
    const d = await unsentRow("editor");
    await legacyHold(d);
    expect(await d.draft()).toBeUndefined();
    await d.publish([database()], { more: true });
    await expectHeld(d);
    await expectSentAfterRestore(d, [database()]);
  });

  it("its database known only through its draft: held by the row rule; restored, sent once", async () => {
    const d = await unsentRow("draft");
    await legacyHold(d, { source: true });
    await d.publish([database()], { more: true });
    await expectHeld(d);
    await expectSentAfterRestore(d, [database()]);
  });

  it("its database unknown: the old rule, held while the trash shows it, and access ends once it no longer does", async () => {
    const d = await unsentRow("editor");
    await legacyHold(d, { source: true });
    await d.publish([database()], { trash: ["r1"] });
    expect(await d.hold()).toEqual([{ root: "r1", database_id: null }]);
    await d.publish([database()], { more: true });
    await expectEnded(d);
  });
});

describe("a row moved out of its database, which the catalog then lists as a page, keeps the catalog page's rule", () => {
  /** Moved out on the web: its database's batch leaves it out (held), then the catalog lists it as a top-level page. */
  async function movedOut(d: UnsentRow) {
    await d.publish([database()]);
    await d.remove("r1");
    await d.publish([database(), page("r1")]);
    expect(await d.held()).toBe(false);
    expect(await d.replica.read("SELECT 1 FROM document_row_sources WHERE page_id = 'r1'")).toEqual([]);
  }

  it("trashed with unsent editor rows: held while the trash shows it, and access ends once it no longer does", async () => {
    const d = await unsentRow("editor");
    await movedOut(d);
    await d.publish([database()], { trash: ["r1"] });
    expect(await d.hold()).toEqual([{ root: "r1", database_id: null }]);
    await d.publish([database()]);
    await expectEnded(d);
  });

  for (const kind of ["draft", "editor"] as const) {
    it(`this iPad deleting its former database for good ends nothing (${kind})`, async () => {
      const d = await unsentRow(kind);
      await movedOut(d);
      await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
      expect(await d.held()).toBe(false);
      expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
      expect(await d.recovered("r1")).toBeUndefined();
      if (kind === "draft") expect(await d.draft()).toBe(0);
    });
  }
});

describe("a held row is released once it can be read, and the database it is read through is recorded (the review's B1)", () => {
  it("held under its own id, then its database listed and its projection listing it: released at the next catalog write, and sent once", async () => {
    const d = await unsentRow("editor");
    await d.publish([page("P"), sharedRow()]);
    await d.replica.write((tx) => tx.run({ table: "document_row_sources", key: "r1" }, "DELETE FROM document_row_sources WHERE page_id = 'r1'"));
    await d.publish([page("P")]);
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: "r1" })]);
    await d.publish([page("P"), database()]);
    await d.upsert("r1");
    // The batch releases the holds of its database; this one records the row itself, so the catalog's next write does.
    expect(await d.held()).toBe(true);
    await d.publish([page("P"), database()]);
    expect(await d.held()).toBe(false);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    await d.publish([page("P"), database()]);
    expect(await d.held()).toBe(false);
    await expectSent(d, false, [page("P"), database()]);
  });

  it("readable through its database, the one recorded for it stale (the row moved) and no longer listed: never held, and the record follows the database it is read through", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), database("old")]);
    await d.replica.write((tx) => tx.run({ table: "document_row_sources", key: "r1" }, "INSERT OR REPLACE INTO document_row_sources VALUES ('r1', 'old')"));
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(true);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    await expectSent(d, false, [database()]);
  });
});

describe("while the catalog lists a row itself, this iPad deleting a database ends the row only where that database's projection lists it (the review's B3)", () => {
  const deleteHere = (d: UnsentRow, id: string) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, id, Date.now()));

  it("listed alone, the database recorded for it stale (it moved away), this iPad deletes that database: nothing ends; the catalog's next write decides", async () => {
    const d = await unsentRow("draft");
    // Its database's batch leaves it out (recorded under DB, held), then the catalog lists it alone: released.
    await d.remove("r1");
    await d.publish([...under(), sharedRow()]);
    expect(await d.replica.read("SELECT database_id FROM document_row_sources WHERE page_id = 'r1'")).toEqual([{ database_id: DB }]);
    expect(await d.held()).toBe(false);
    await deleteHere(d, DB);
    expect(await d.draft()).toBe(0);
    expect(await d.recovered("r1")).toBeUndefined();
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
    // The row lives on in another database: the next catalog still lists it, and its typing is sent once.
    await expectSent(d, false, [page("P"), sharedRow()]);
  });

  for (const kind of ["draft", "editor"] as const) {
    it(`listed alone while its database's current source projection lists it, this iPad deletes that database: access ends at the delete, the typing offered once (${kind})`, async () => {
      const d = await unsentRow(kind);
      await d.publish([...under(), sharedRow()]);
      expect(await d.readable("r1")).toBe(true);
      await deleteHere(d, DB);
      await expectEnded(d);
    });
  }

  it("listed alone while its database's projection lists it, this iPad deletes the space: access ends, through the space's own purge of the row's page", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), sharedRow()]);
    await removeConfirmedSpace(d.replica, "w", generation, Date.now());
    await expectEnded(d);
  });

  for (const kind of ["draft", "editor"] as const) {
    it(`moved out of its database and listed as a top-level page before the database's next batch, this iPad deletes that database: nothing ends (${kind})`, async () => {
      const d = await unsentRow(kind);
      // The database's projection still lists it as a row; the catalog lists it as a page, which is not a row.
      await d.publish([...under(), page("r1")]);
      expect(await d.held()).toBe(false);
      await deleteHere(d, DB);
      expect(await d.held()).toBe(false);
      expect(await d.recovered("r1")).toBeUndefined();
      expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
      if (kind === "draft") expect(await d.draft()).toBe(0);
    });
  }

  it("listed alone with nothing unsent, its database's projection listing it, this iPad deletes that database: nothing ends at the delete, as on main", async () => {
    const d = await unsentRow("editor");
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    await d.publish([...under(), sharedRow()]);
    await deleteHere(d, DB);
    expect(await body(d)).toBe(true);
    expect(await d.recovered("r1")).toBeUndefined();
  });

  it("listed under another database while its database's projection still lists it, this iPad deletes that database: nothing ends at the delete", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), database("db2"), { ...rowFrame(), parentId: "db2" } as PageFrame]);
    expect(await d.readable("r1")).toBe(true);
    await deleteHere(d, DB);
    expect(await d.draft()).toBe(0);
    expect(await d.recovered("r1")).toBeUndefined();
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
  });
});

describe("what decides that a dropped row page takes the row rule (the review's survivors)", () => {
  it("shared directly with nothing recorded, but a linked view of its database lists it: held under that database when the catalog drops it", async () => {
    const d = await unsentRow("editor");
    await d.publish([page("P"), sharedRow()]);
    const view = selectionKey({ databaseId: DB, owner: { pageId: "P", blockId: "b1" } });
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_row_sources", key: "r1" }, "DELETE FROM document_row_sources WHERE page_id = 'r1'");
      yield* tx.run(
        { table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, owner_page, session, generation, state) VALUES (?, ?, 'P', ?, ?, '{}')",
        [view, DB, d.session(), generation],
      );
      yield* tx.run(
        { table: "database_frames" },
        "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES (?, 'row:r1', 'row', 'r1', ?, '{}', 2)",
        [view, DB],
      );
    });
    await d.publish([page("P")]);
    expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: DB })]);
  });

  it("its typing all sent (rows acknowledged, its draft retired), dropped while its projection lists it: the catalog page's rule, as on main", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), rowFrame()]);
    await d.replica.write(function* (tx) {
      yield* acknowledgeDocumentUpdate(tx, "r1", d.before[0]!);
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET retired = 1 WHERE page_id = 'r1'");
    });
    await d.publish(under());
    expect(await d.held()).toBe(false);
    // The catalog page's purge clears its database's projection until its next batch, and its body goes.
    expect(await d.projected()).toBe(false);
    expect(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = 'r1' AND body IS NOT NULL")).toEqual([]);
  });

  it("dropped by a whole catalog while a grant check is pending (a delta removed another page): its projection lists it, so it is not held", async () => {
    const d = await unsentRow("draft");
    await d.publish([...under(), rowFrame(), page("Q")]);
    await removeByDelta(d, "Q");
    expect(await d.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: "access_changed" }]);
    await d.publish(under());
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(true);
    await expectSent(d);
  });
});
