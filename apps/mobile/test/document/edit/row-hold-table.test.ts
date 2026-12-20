import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { apiError } from "../../../src/connection/errors";
import { selectionKey } from "../../../src/database/model/selection";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { endRowBodies } from "../../../src/document/edit/rows";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import { markReset, purgeConfirmedPermanentDelete, removeConfirmedSpace, replaceCatalog } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation, page } from "../../downloads/fixtures";
import { RESTORED } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, rowFrames, schema, SERVER } from "./row-fixture";
import { expectEnded, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * The state table of a database row body with unsent work (src/document/edit/README.md, "Every state and event"), cell
 * by cell, for row `r1` with an unsent draft row: what each event does to each state, then the four invariants. A
 * row's editor rows follow the same table (row-hold-ends.test.ts runs both kinds through its transitions), but the
 * iPad cannot edit a row's body yet, so a draft is the case people meet.
 */

type State = "none" | "trash" | "batch" | "catalog" | "unresolved";
/** What a cell leads to: a state (with the trashed page that holds it, for a trash hold), or an end. */
type Outcome = State | "trash:db" | "released" | "ended" | "recovered" | "discarded";

const states: readonly State[] = ["none", "trash", "batch", "catalog", "unresolved"];

/** Brings row `r1` to `state`, as the batches and catalogs do: trashed on the web, its database listed. */
async function reach(d: UnsentRow, state: State) {
  if (state === "none") return;
  await d.remove("r1");
  if (state === "trash") await d.publish([database()], { trash: ["r1"] });
  else if (state === "catalog") await d.publish([database()]);
  else if (state === "unresolved") await d.publish([database()], { more: true });
}

/** A batch of the database's source projection that omits `r1`, as a watched refresh publishes it. */
async function omit(d: UnsentRow, state: State) {
  if (state === "none") await d.remove("r1");
  else {
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
  }
}

const sameState = (outcome: Outcome) => Object.fromEntries(states.map((state) => [state, state === "none" ? "none" : outcome])) as Record<State, Outcome>;
const all = (outcome: Outcome) => Object.fromEntries(states.map((state) => [state, outcome])) as Record<State, Outcome>;
const unchanged = Object.fromEntries(states.map((state) => [state, state])) as Record<State, Outcome>;

const events: { name: string; run: (d: UnsentRow, state: State) => Promise<void>; outcome: Record<State, Outcome> }[] = [
  {
    name: "a watched batch lists it, its database listed",
    run: (d) => d.upsert("r1"),
    outcome: sameState("released"),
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
    outcome: sameState("ended"),
  },
  {
    name: "a watched batch omits it, fetched after the hold's last move",
    run: omit,
    outcome: { none: "batch", trash: "trash", batch: "batch", catalog: "ended", unresolved: "unresolved" },
  },
  {
    name: "a batch without the watch omits it (the download queue's, or fetched while the hold moved)",
    run: async (d) => {
      await d.replica.write((tx) =>
        tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE selection = ? AND subject = 'r1'", [selectionKey(selection)]),
      );
      await d.replica.write((tx) => endRowBodies(tx, Date.now(), { database: DB, selection: selectionKey(selection) }, { kind: "batch", fetched: undefined }));
    },
    outcome: { none: "batch", trash: "trash", batch: "batch", catalog: "catalog", unresolved: "unresolved" },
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
    outcome: { none: "batch", trash: "trash", batch: "batch", catalog: "batch", unresolved: "unresolved" },
  },
  {
    name: "a catalog whose trash shows the row",
    run: (d) => d.publish([database()], { trash: ["r1"] }),
    outcome: sameState("trash"),
  },
  {
    name: "a catalog without its database, whose trash shows the database",
    run: (d) => d.publish([], { trash: [DB] }),
    outcome: all("trash:db"),
  },
  {
    name: "a catalog with its database, whose trash shows nothing and would have shown the row",
    run: (d) => d.publish([database()]),
    outcome: sameState("catalog"),
  },
  {
    name: "a catalog with its database, whose trash shows nothing and could not have shown the row",
    run: (d) => d.publish([database()], { more: true }),
    outcome: sameState("unresolved"),
  },
  {
    name: "a catalog without its database, whose trash shows nothing and is authoritative for it",
    run: (d) => d.publish([]),
    outcome: all("ended"),
  },
  {
    name: "a catalog without its database, whose trash shows nothing and is not authoritative for it",
    run: (d) => d.publish([], { more: true }),
    outcome: all("unresolved"),
  },
  {
    name: "a later catalog, authoritative, after an earlier one dropped the database: nothing it can read tells",
    run: async (d) => {
      await d.publish([], { more: true });
      await d.publish([]);
    },
    outcome: all("unresolved"),
  },
  {
    name: "this iPad deletes its database for good",
    run: (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now())),
    outcome: all("ended"),
  },
  {
    name: "this iPad deletes its space",
    run: (d) => removeConfirmedSpace(d.replica, "w", generation, Date.now()),
    outcome: all("ended"),
  },
  {
    name: "a catalog of another restore generation",
    run: (d) => d.publish([database()], { generation: RESTORED }),
    outcome: sameState("catalog"),
  },
  {
    name: "a catalog of a new session (signed in again)",
    run: (d) => d.publish([database()], { session: "session-2" }),
    outcome: sameState("catalog"),
  },
  {
    name: "Discard",
    run: (d) => d.drafts.discard("r1"),
    outcome: all("discarded"),
  },
  {
    name: "its unsent row acknowledged by a late reply (the draft keeps its typing)",
    run: (d) => d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!)),
    outcome: unchanged,
  },
  {
    name: "the account recovery scrub",
    run: (d) => d.replica.write((tx) => endAccountDocumentAccess(tx)),
    // The scrub's later step purges every downloaded body (`purgeReplicaDerivedData`), a readable row's too.
    outcome: { ...all("ended"), none: "recovered" },
  },
];

const hold = async (d: UnsentRow) =>
  (await d.replica.read<{ root: string; pending: string | null }>("SELECT root, pending FROM document_trash WHERE page_id = 'r1'"))[0];
const offered = async (d: UnsentRow) => (await d.sidebarRecovery()).filter((id) => id === "r1").length;

/** What `outcome` says about row `r1` right after the event. */
async function expectOutcome(d: UnsentRow, outcome: Outcome) {
  if (outcome === "ended") return expectEnded(d);
  if (outcome === "recovered") {
    expect(await hold(d)).toBeUndefined();
    expect(await d.unsent()).toEqual([]);
    expect(await d.draft()).toBe(1);
    expect(await d.recovered("r1")).toBe(TYPED);
    return;
  }
  if (outcome === "discarded") {
    expect(await hold(d)).toBeUndefined();
    expect(await d.unsent()).toEqual([]);
    expect(await d.recovered("r1")).toBeUndefined();
    expect(await offered(d)).toBe(0);
    expect(await scanReplica(d.replica, [TYPED])).toEqual([]);
    return;
  }
  if (outcome === "none" || outcome === "released") {
    expect(await hold(d)).toBeUndefined();
    expect(await d.draft()).toBe(0);
    return;
  }
  const pending = { trash: null, "trash:db": null, batch: "batch", catalog: "catalog", unresolved: "unresolved" }[outcome];
  const root = outcome === "trash:db" ? DB : (await hold(d))?.root;
  expect(await hold(d)).toEqual({ root, pending });
  expect(await d.readable("r1")).toBe(false);
  expect(await d.draft()).toBe(0);
  expect(await d.recovered("r1")).toBeUndefined();
}

/**
 * The four invariants, whatever the cell: the typing is still sendable or offered once (or the server has it, or the
 * person discarded it); nothing is sent twice; nothing of other people's text is readable for an unreadable row; a
 * readable row is never blank (it is not held, so its body is shown and its rows are sent).
 */
async function expectInvariants(d: UnsentRow, outcome: Outcome) {
  const readable = await d.readable("r1");
  const held = await hold(d);
  const retired = await d.draft();
  const unsent = (await d.unsent()).length;
  const reader = await d.drafts.read("r1");
  let sendable = false;
  if (outcome === "discarded") expect(await offered(d)).toBe(0);
  else if (retired) {
    expect(await d.recovered("r1")).toBe(TYPED);
    expect(await offered(d)).toBe(1);
  } else if (!unsent) {
    // Acknowledged: the server has the typing; the draft keeps it until it retires.
    expect(await d.recovered("r1")).toBeUndefined();
  } else if (held) {
    expect(await offered(d)).toBe(1);
    expect(reader?.text).toBe(TYPED);
  } else if (readable) sendable = true;
  // Unreadable, neither held nor ended: offered by the reader, or a draft of an earlier session that waits for its row
  // to be listed again, when the sender reconciles and sends it.
  else if (reader?.text !== TYPED) sendable = true;
  if (!readable) {
    expect(JSON.stringify(reader ?? null)).not.toContain(SERVER);
    if (held || retired) expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  } else expect(held).toBeUndefined();
  for (let i = 0; i < 2; i++) await d.flush();
  const accepted = d.accepted();
  expect(new Set(accepted.map(({ id }) => id)).size).toBe(accepted.length);
  expect(accepted.length).toBeLessThanOrEqual(1);
  expect(d.server.text("r1").split(TYPED).length - 1).toBeLessThanOrEqual(1);
  if (held) expect(d.sent()).toEqual([]);
  if (sendable && outcome !== "released") {
    if (!readable) await d.upsert("r1");
    await expectSent(d);
  }
}

/**
 * Released: once a newer catalog lets it, its unsent row is sent once with its bytes, under its ID, or under a new one
 * when it was written in an earlier session (the sender reconciles it, `reconcileDocumentRows`).
 */
async function expectSent(d: UnsentRow) {
  await d.publish([database()]);
  await d.download(d.server.snapshot("r1").update, "r1");
  for (let i = 0; i < 3; i++) await d.flush();
  expect(d.accepted()).toEqual([{ id: d.session() === "session" ? d.before[0] : expect.any(String), update: d.beforeBytes }]);
  expect(d.server.text("r1").split(TYPED).length - 1).toBe(1);
  expect(await d.recovered("r1")).toBeUndefined();
}

describe("the state table of a database row body with unsent work", () => {
  for (const event of events) {
    describe(event.name, () => {
      for (const state of states) {
        const outcome = event.outcome[state];
        it(`${state} → ${outcome}`, async () => {
          const d = await unsentRow("draft");
          await reach(d, state);
          await event.run(d, state);
          await expectOutcome(d, outcome);
          await expectInvariants(d, outcome);
          if (outcome === "released") await expectSent(d);
        });
      }
    });
  }
});

/** Database `DB` under page `P`, both in the catalog with `role`. */
const under = (role = "full"): PageFrame[] => [{ ...page("P"), role } as PageFrame, { ...database(), parentId: "P", role } as PageFrame];

describe("a row held under a trashed page above its database (the third check's findings, with their controls)", () => {
  it("restored, its database's batch listing the row before the next catalog keeps the hold; that catalog releases it, sent once", async () => {
    const d = await unsentRow("draft");
    await d.publish(under());
    await d.publish([], { trash: ["P"] });
    expect(await hold(d)).toEqual({ root: "P", pending: null });
    // Page P restored on the web; the database's projection is fetched before the next catalog, which still does not
    // list the database.
    await d.upsert("r1");
    expect(await hold(d)).toEqual({ root: "P", pending: null });
    expect(await d.draft()).toBe(0);
    expect(await d.recovered("r1")).toBeUndefined();
    await d.publish(under());
    expect(await hold(d)).toBeUndefined();
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 2; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
  });

  // The table's "a batch lists it while the stored catalog does not list its database" row, for the states a database
  // can be unlisted in: a trash hold of the database, an `unresolved` hold of a database that left the catalog. A
  // batch while a grant check is pending is not published at all.
  for (const [label, leave] of [
    ["held by the trash under its trashed database", (d: UnsentRow) => d.publish([], { trash: [DB] })],
    ["held `unresolved` after its database left a catalog whose trash could not show it", (d: UnsentRow) => d.publish([], { more: true })],
  ] as const) {
    it(`${label}: a batch listing it before the next catalog keeps the hold; that catalog releases it, sent once`, async () => {
      const d = await unsentRow("draft");
      await leave(d);
      const before = await hold(d);
      expect(before).toBeDefined();
      await d.upsert("r1");
      expect(await hold(d)).toEqual(before);
      expect(await d.draft()).toBe(0);
      expect(await d.recovered("r1")).toBeUndefined();
      expect(await offered(d)).toBe(1);
      await d.publish([database()]);
      expect(await hold(d)).toBeUndefined();
      await d.download(d.server.snapshot("r1").update, "r1");
      for (let i = 0; i < 2; i++) await d.flush();
      expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
    });
  }

  /** A catalog that lists neither space `w` nor anything in it. */
  const without = (d: UnsentRow, seq: string) => {
    const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } };
    return replaceCatalog(d.replica, d.session(), { incarnation: generation, seq, frameCount: 1, proof: "x".repeat(43) }, [sidebar] as never, Date.now());
  };

  it("its space left on this iPad, and the next catalog lists neither the space nor the database: access ends", async () => {
    const d = await unsentRow("draft");
    await removeConfirmedSpace(d.replica, "w", generation, Date.now(), "leave");
    await without(d, "9001");
    await expectEnded(d);
  });

  it("control: removed from the space on the web, the next catalog lists neither: held, as its trash covers no space of it", async () => {
    const d = await unsentRow("draft");
    await without(d, "9001");
    expect(await hold(d)).toEqual({ root: "r1", pending: "unresolved" });
    expect(await offered(d)).toBe(1);
  });

  it("a batch while a grant check is pending is not published: the hold stays as it is", async () => {
    const d = await unsentRow("draft");
    await reach(d, "catalog");
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("superseded");
    expect(await hold(d)).toEqual({ root: "r1", pending: "catalog" });
  });

  for (const [label, frames, options, held] of [
    ["the trash past its first 50", under(), { more: true }, true],
    ["edit access only to the page and the database", under("editor"), {}, true],
    [
      "full access to the database but not to the page above it",
      [{ ...page("P"), role: "editor" } as PageFrame, { ...database(), parentId: "P" } as PageFrame],
      {},
      true,
    ],
    ["control: an authoritative trash that shows nothing above it (deleted for good)", under(), {}, false],
    ["control: the trash shows the page", under(), { trash: ["P"] }, true],
  ] as const) {
    it(`its database leaves the catalog, ${label}`, async () => {
      const d = await unsentRow("draft");
      await d.publish([...frames]);
      expect(await d.readable("r1")).toBe(true);
      await d.publish([], { ...options, trash: "trash" in options ? [...options.trash] : [] });
      if (!held) return expectEnded(d);
      expect(await hold(d)).toEqual({ root: "trash" in options ? "P" : "r1", pending: "trash" in options ? null : "unresolved" });
      // Restored: the catalog lists both again, then the database's projection lists the row.
      await d.publish([...frames]);
      await d.upsert("r1");
      await d.publish([...frames]);
      await d.download(d.server.snapshot("r1").update, "r1");
      for (let i = 0; i < 2; i++) await d.flush();
      expect(await d.recovered("r1")).toBeUndefined();
      expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
    });
  }

  for (const state of ["none", "batch", "unresolved"] as const) {
    it(`its database's projection refused before a catalog shows the trash, ${state === "none" ? "not held" : `held as ${state}`}: held, then sent once after the restore`, async () => {
      const d = await unsentRow("draft");
      await reach(d, state);
      d.projection.fault(() => {
        throw apiError(404, { error: "not_found" });
      });
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("unavailable");
      expect(await hold(d)).toEqual({ root: "r1", pending: state === "none" ? "batch" : state });
      expect(await d.recovered("r1")).toBeUndefined();
      d.projection.fault();
      await d.publish([database()]);
      await d.upsert("r1");
      await d.publish([database()]);
      await d.download(d.server.snapshot("r1").update, "r1");
      for (let i = 0; i < 2; i++) await d.flush();
      expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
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
    expect(await hold(d)).toEqual({ root: DB, pending: null });
    d.projection.fault();
    await d.publish([database()]);
    await d.upsert("r1");
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 2; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
  });
});
