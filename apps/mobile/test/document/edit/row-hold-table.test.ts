import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { selectionKey } from "../../../src/database/model/selection";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { readableDocument, readableRows } from "../../../src/downloads/store";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import { markReset, purgeConfirmedPermanentDelete, removeConfirmedSpace, replaceCatalog } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation, page, space } from "../../downloads/fixtures";
import { RESTORED } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, rowFrames, schema, SERVER } from "./row-fixture";
import { expectAccessLocked, expectEnded, expectHeld, recheckRowGrant, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * The state table of a database row body with unsent work (src/document/edit/README.md, "Every state and event"), one
 * event per row of the README's table and every state of it, for row `r1` with an unsent draft row (an unsent editor
 * row where the row says so): what each event does to each state, then the four invariants. The iPad cannot edit a
 * row's body yet, so a draft is the case people meet; row-holds.test.ts runs both kinds through the main paths.
 */

/** Not held (readable); held while the catalog lists its database; held while it does not. */
type State = "none" | "listed" | "unlisted";
/** What a cell leads to. */
type Outcome =
  | State
  | "unreadable" // not held, and not readable until the next catalog or batch
  | "released" // the hold goes in this write, and the row is readable
  | "released-later" // held until a catalog lists its database again, which releases it
  | "ended"
  | "locked"
  | "recovered" // access ended, the body left to the scrub's next step
  | "discarded"
  | "gone"; // nothing is left to keep or send: the hold goes

const states: readonly State[] = ["none", "listed", "unlisted"];

/** Database `DB` under page `P` in space `w`, both listed with full access. */
const under = (): PageFrame[] => [page("P"), { ...database(), parentId: "P" } as PageFrame];
/** Row `r1` as the catalog lists it when it is a favourite or one of the recents: a page frame of a row under `DB`. */
const rowFrame = (): PageFrame => ({ ...page("r1"), kind: "row", parentId: DB }) as PageFrame;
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

const events: { name: string; kind?: "editor"; run: (d: UnsentRow, state: State) => Promise<unknown>; outcome: Record<State, Outcome> }[] = [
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
    outcome: whenHeld("none", "ended"),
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
    // The exception, as on main: a row the catalog lists itself follows the catalog-page rule (see the README).
    name: "the catalog lists the row itself (a favourite or one of the recents), then drops it while it still lists its database",
    run: async (d) => {
      await d.publish([...under(), rowFrame()]);
      await d.publish(under());
    },
    outcome: all("ended"),
  },
  {
    name: "Discard",
    run: (d) => d.drafts.discard("r1"),
    outcome: all("discarded"),
  },
  {
    name: "its last unsent row acknowledged by a late reply while its draft stays",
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

/** What `outcome` says about row `r1` right after the event. */
async function expectOutcome(d: UnsentRow, outcome: Outcome) {
  if (outcome === "locked") return expectAccessLocked(d);
  if (outcome === "ended") return expectEnded(d);
  if (outcome === "recovered") {
    expect(await d.held()).toBe(false);
    expect(await d.unsent()).toEqual([]);
    expect(await d.draft()).toBe(1);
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
  if (outcome === "none" || outcome === "released" || outcome === "unreadable") {
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(outcome !== "unreadable");
    expect(await d.recovered("r1")).toBeUndefined();
    if (d.kind === "draft") expect(await d.draft()).toBe(0);
    return;
  }
  // Held (released later too, until the catalog that lists its database again).
  expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: DB })]);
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
 * see "Not yet supported" in the README.)
 */
async function expectInvariants(d: UnsentRow, outcome: Outcome, later = false) {
  if (outcome === "locked") return;
  const listedRow = await d.readable("r1");
  const readable = await asDocument(d);
  const isHeld = await d.held();
  const reader = await d.drafts.read("r1");
  const retired = await d.draft();
  const unsent = (await d.unsent()).length;
  let sendable = false;
  if (outcome === "discarded") expect(await offered(d)).toBe(0);
  else if (retired) {
    expect(await d.recovered("r1")).toBe(TYPED);
    expect(await offered(d)).toBe(1);
  } else if (!unsent) {
    // Acknowledged: the server has the typing; the draft keeps it until it retires.
    expect(await d.recovered("r1")).toBeUndefined();
  } else if (isHeld) {
    if (d.kind === "draft") {
      expect(await offered(d)).toBe(1);
      expect(reader?.text).toBe(TYPED);
    } else expect(await d.head("r1")).toBe("gone");
  } else if (readable) sendable = true;
  // Unreadable, neither held nor ended: offered by the reader, or a draft of an earlier session or of a catalog that
  // awaits a grant check, which waits for its row to be readable again and is then sent.
  else if (reader?.text !== TYPED) sendable = true;
  if (!listedRow) expect(JSON.stringify(reader ?? null)).not.toContain(SERVER);
  if (!readable && (isHeld || retired)) expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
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
    if (!readable) await d.publish(under());
    if (!(await asDocument(d))) await d.upsert("r1");
    await expectSent(d);
  }
}

/**
 * Released: its unsent row is sent once with its bytes, under its ID, or under a new one when it was written in an
 * earlier session (the sender reconciles it, `reconcileDocumentRows`), once its body is downloaded again; and what was
 * typed right after the release (`later`), once, after it.
 */
async function expectSent(d: UnsentRow, later = false) {
  await d.publish(under());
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
        it(`${state} → ${outcome}`, async () => {
          const d = await unsentRow(event.kind ?? "draft");
          await reach(d, state);
          await event.run(d, state);
          await expectOutcome(d, outcome);
          const released = outcome === "released" || outcome === "released-later";
          if (released) {
            await expectReleased(d);
            await expectSent(d, true);
          }
          await expectInvariants(d, outcome, released);
        });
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

describe("a row with unsent work that the catalog lists itself (a favourite or one of the recents) follows the catalog-page rule, as on main and v0.2.0 (not yet supported)", () => {
  // Expected failures: each asserts the row rule, and fails because `purgePage` ends the row's access when the catalog
  // stops listing it (and clears its database's projection) unless the catalog's trash shows it. See "Not yet supported".
  it.fails("FAULT: dropped from the recents while its database still lists it, the row's access ends", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.publish([database()]);
    expect(await d.draft()).toBe(0);
  });

  it.fails("FAULT: dropped from the recents while its database still lists it, its database's projection is cleared", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.publish([database()]);
    expect(await d.projected()).toBe(true);
  });

  it.fails("FAULT: trashed on the web, the trash shows it, then a catalog whose trash is past its first 50: access ends", async () => {
    const d = await unsentRow("draft");
    await d.publish([database(), rowFrame()]);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await d.publish([database()], { more: true });
    expect(await d.draft()).toBe(0);
  });

  it.fails("FAULT: trashed by itself while the account has edit access only (the trash cannot show it): access ends", async () => {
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
});
