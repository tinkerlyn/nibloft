import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../../src/account/recovery/flow";
import { apiError } from "../../../src/connection/errors";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { readableRows } from "../../../src/downloads/store";
import { mobileDatabaseFrameKey, type MobileDatabaseFrame } from "../../../src/reuse/database";
import { appendDocumentUpdate } from "../../../src/storage";
import { applyChanges, base64url, markReset, purgeConfirmedPermanentDelete, readFrames, removeConfirmedSpace } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { fakeProjection, row, selection } from "../../database/fixture";
import { generation, identity, page } from "../../downloads/fixtures";
import { author, device, exportedText, RESTORED, START } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// A process killed inside a write that ends a row body's access: after its editor rows became recovery text, before
// the rest of its server state went (the purge of page `purge`).
const fault = vi.hoisted(() => ({ purge: undefined as string | undefined }));
vi.mock("../../../src/storage", async (original) => {
  const actual = await original<typeof import("../../../src/storage")>();
  return {
    ...actual,
    *purgePageData(...args: Parameters<typeof actual.purgePageData>) {
      if (fault.purge === args[1]) {
        fault.purge = undefined;
        throw new Error("killed inside the write");
      }
      return yield* actual.purgePageData(...args);
    },
  };
});

/** The server's text in the row's body: it may be on the iPad only while the row is readable. */
const SERVER = "qzxserverword";
const DB = selection.databaseId;
const database = (id = DB): PageFrame => ({ ...page(id), kind: "database" }) as PageFrame;
const schema: MobileDatabaseFrame = { type: "schema", databaseId: DB, properties: [], role: "full" };
const rowFrames = (ids: readonly string[]) => ids.map((id, index) => row(id, index ? ids[index - 1]! : null, {}));

/**
 * The access fixture's iPad with database `source` in the catalog and its source projection followed, rows `r1` and
 * `r2` in it. Row `r1`'s body holds the server's text, downloaded, as a remote row and an acknowledged row, and an
 * unsent editor row that presses Enter inside the server's paragraph, so its bytes copy part of the server's text.
 */
async function rowDevice(options: { register?: boolean; team?: boolean } = {}) {
  const d = await device([database()], options);
  const projection = fakeProjection([schema, ...rowFrames(["r1", "r2"])]);
  projection.generation(generation);
  // Row `r1`'s own row-scoped projection, for the selections that follow it.
  const scoped = fakeProjection([schema, ...rowFrames(["r1"])]);
  scoped.generation(generation);
  const model = new DatabaseReplica(d.replica, {
    ...projection.transport,
    page: (query, ...args) => (query.rowId ? scoped : projection).transport.page(query, ...args),
    session: async () => d.session(),
  });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  const server = author();
  const ipad = author();
  const base = server.append(`alpha ${SERVER} omega`);
  d.server.web("r1", base);
  ipad.receive(base);
  await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "r1", operationId: "server-body", bytes: base, origin: "remote" }));
  await d.download(d.server.snapshot("r1").update, "r1");
  await d.type(ipad.extend(0, " acked"), " acked", "r1");
  await d.flush();
  await d.type(ipad.split(0, 6), "\n", "r1");
  await d.type(ipad.append("typed here"), "typed here", "r1");
  await d.drafts.journal.settled();
  const r2 = author();
  const other = r2.append("second row");
  d.server.web("r2", other);
  await d.download(d.server.snapshot("r2").update, "r2");
  let listed = ["r1", "r2"];
  /** The server's source projection lists `next`: the next batch removes the rows it no longer lists. */
  const change = (next: string[], removed: string[]) => {
    listed = next;
    projection.snapshot(DB, [schema, ...rowFrames(listed)]);
    projection.next([
      ...rowFrames(removed).map((frame) => ({ op: "remove" as const, key: mobileDatabaseFrameKey(frame) })),
      ...rowFrames(listed).map((frame) => ({ op: "upsert" as const, key: mobileDatabaseFrameKey(frame), frame })),
    ]);
  };
  return {
    ...d,
    projection,
    scoped,
    model,
    change,
    /** Publishes a source projection batch that removes the rows. */
    async remove(...ids: string[]) {
      change(
        listed.filter((id) => !ids.includes(id)),
        ids,
      );
      expect(await model.refresh(selection)).toBe("current");
    },
    /** Publishes a source projection batch that lists the rows again. */
    async upsert(...ids: string[]) {
      change([...ids, ...listed.filter((id) => !ids.includes(id))], []);
      expect(await model.refresh(selection)).toBe("current");
    },
    rows: (id = "r1") => d.rows(id),
    recovered: (id = "r1") => d.recovered(id),
    head: (id = "r1") => d.head(id),
    readable: async (id = "r1") => (await d.replica.read(`SELECT 1 ${readableRows} AND r.subject = ?`, [id])).length > 0,
    serverText: () => scanReplica(d.replica, [SERVER]),
    documentRows: (id = "r1") =>
      d.replica.read<{ origin: string; acknowledged: number }>("SELECT origin, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [id]),
    body: (id = "r1") => d.replica.read("SELECT 1 FROM download_pages WHERE page_id = ?", [id]),
    sources: () => d.replica.read<{ page_id: string; database_id: string }>("SELECT * FROM document_row_sources ORDER BY page_id"),
  };
}
type RowDevice = Awaited<ReturnType<typeof rowDevice>>;

/** What ending access left: typed text only, offered in the recovery list and by the reader. */
async function expectEnded(d: RowDevice, id = "r1") {
  expect(await d.serverText()).toEqual([]);
  // Nor in the files: the write-ahead log was truncated after the write that ended access (the log scrub it owed).
  expect(await scanFiles(d.replica, d.root, [SERVER])).toEqual([]);
  expect(await d.documentRows(id)).toEqual([]);
  expect(await d.body(id)).toEqual([]);
  expect(await d.head(id)).toBeUndefined();
  expect(await d.recovered(id)).toBe("typed here");
  expect(await d.sidebarRecovery()).toContain(id);
  expect(await d.drafts.authored(id)).toBe(true);
  expect(await d.drafts.read(id)).toMatchObject({ text: "typed here", issue: "gone", recovered: true });
  expect((await d.sources()).map(({ page_id }) => page_id)).not.toContain(id);
}

/**
 * Held, its hold naming the row itself and its database: as in the trash, only its unsent rows stay, with their IDs,
 * nothing is sent and nothing is recovered yet.
 */
async function expectHeld(d: RowDevice, id = "r1") {
  expect(await d.replica.read("SELECT root, database_id FROM document_trash WHERE page_id = ?", [id])).toEqual([{ root: id, database_id: DB }]);
  expect(await d.readable(id)).toBe(false);
  expect(await d.body(id)).toEqual([]);
  expect(await d.documentRows(id)).toEqual([
    { origin: "local", acknowledged: 0 },
    { origin: "local", acknowledged: 0 },
  ]);
  expect(await d.head(id)).toBe("gone");
  expect(await d.recovered(id)).toBeUndefined();
}

/**
 * Released and its body downloaded again: its unsent rows, merged before their first request, are sent once under the
 * journal's ID, and nothing is recovered.
 */
async function expectSentOnce(d: RowDevice) {
  expect(await d.replica.read("SELECT 1 FROM document_trash WHERE page_id = 'r1'")).toEqual([]);
  await d.download(d.server.snapshot("r1").update, "r1");
  await d.flush();
  const sent = d.requests.filter(({ pageId }) => pageId === "r1").flatMap(({ ids }) => ids);
  expect(sent).toHaveLength(2);
  expect(d.server.accepted.filter(({ pageId }) => pageId === "r1").map(({ id }) => id)).toEqual(sent);
  expect(d.server.text("r1")).toContain("<paragraph>typed here</paragraph>");
  expect(await d.rows("r1")).toEqual([]);
  expect(await d.recovered()).toBeUndefined();
}

/** Row `r2`, which kept access, is as it was. */
async function expectKept(d: RowDevice) {
  expect(await d.readable("r2")).toBe(true);
  expect(await d.body("r2")).toHaveLength(1);
}

// A row with unsent work is held whatever makes it unreadable, as nothing the iPad is told can tell the trash from
// deletion for good, and only a fact ends the hold (rows.ts). A row with nothing unsent ends at once.
describe("a database row's body: held or ended", () => {
  it("holds the server's text while readable", async () => {
    const d = await rowDevice();
    expect(await d.readable()).toBe(true);
    expect(await d.serverText()).not.toEqual([]);
    expect((await d.documentRows()).map(({ acknowledged }) => acknowledged)).toEqual([1, 1, 0, 0]);
    expect(await d.server.accepted).toHaveLength(1);
  });

  it("held when its database leaves the catalog, through the catalogs after it, until this iPad deletes the database for good; a row with nothing unsent ends at once", async () => {
    const d = await rowDevice();
    await d.publish([]);
    await expectHeld(d);
    expect(await d.body("r2")).toEqual([]);
    expect(await d.recovered("r2")).toBeUndefined();
    await d.publish([]);
    await expectHeld(d);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, START));
    await expectEnded(d);
  });

  it("held when a delta catalog removes its database, as when a whole catalog drops it", async () => {
    const d = await rowDevice();
    const frames = await d.replica.readSnapshot(readFrames);
    const index = frames.findIndex((frame) => frame.type === "page" && frame.id === DB);
    const mask = new Uint8Array(Math.ceil(frames.length / 8));
    mask[index >> 3]! |= 1 << (index % 8);
    await applyChanges(
      d.replica,
      d.session(),
      frames,
      {
        changes: [{ type: "remove", mask: base64url(mask) }],
        watermark: { incarnation: generation, seq: "100", frameCount: frames.length - 1, proof: "x".repeat(43) },
        cursor: { stream: "catalog", generation, position: "100" },
      },
      START,
    );
    await expectHeld(d);
    expect(await d.body("r2")).toEqual([]);
  });

  it("a row the catalog lists as its own page, in the write that drops its database, is the catalog's: its body stays", async () => {
    const d = await rowDevice();
    await d.publish([page("r2")]);
    await expectHeld(d);
    expect(await d.body("r2")).toHaveLength(1);
    await d.publish([page("r2")]);
    expect(await d.body("r2")).toHaveLength(1);
  });

  it("held when a source projection batch removes the row (trashed, deleted or moved out), through every catalog and batch after it, until this iPad deletes the row for good", async () => {
    const d = await rowDevice();
    await d.remove("r1");
    await expectHeld(d);
    await expectKept(d);
    await d.publish([database()]);
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await d.publish([database()], { trash: [] });
    await expectHeld(d);
    await expectKept(d);
    // Nothing is sent while it is held.
    await d.flush();
    expect(d.requests.filter(({ pageId }) => pageId === "r1")).toHaveLength(1);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", START));
    await expectEnded(d);
    await expectKept(d);
  });

  it("held when the first projection after the replica dropped it no longer lists the row; dropping it holds nothing", async () => {
    const d = await rowDevice();
    await d.model.unfollow(selection);
    expect(await d.readable()).toBe(false);
    expect(await d.documentRows()).toHaveLength(4);
    expect(await d.recovered()).toBeUndefined();
    d.projection.snapshot(DB, [schema, ...rowFrames(["r2"])]);
    await d.model.follow(selection);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d);
    await d.publish([database()]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d);
    await expectKept(d);
  });

  // A refusal cannot tell revoked access from the trash or deletion for good (the server answers 404 for all three).
  for (const status of [403, 404, 410]) {
    it(`held when the database's projection is refused (${status}), through the catalogs and batches after it; listed again, released and sent once`, async () => {
      const d = await rowDevice();
      d.projection.fault(() => {
        throw apiError(status, { error: status === 403 ? "forbidden" : "not_found" });
      });
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("unavailable");
      await expectHeld(d);
      d.projection.fault();
      await d.publish([database()]);
      d.change(["r2"], ["r1"]);
      expect(await d.model.refresh(selection)).toBe("current");
      await expectHeld(d);
      // Row `r2` had no unsent work: the refusal ended its body at once, and the batch makes it readable again.
      expect(await d.readable("r2")).toBe(true);
      await d.upsert("r1");
      await expectSentOnce(d);
    });
  }

  it("held when its own row-scoped projection is refused, while the database's still lists it, through the catalogs and batches after it", async () => {
    const d = await rowDevice();
    const scoped = { ...selection, rowId: "r1" };
    await d.model.follow(scoped);
    expect(await d.model.refresh(scoped)).toBe("current");
    d.scoped.fault(() => {
      throw apiError(403, { error: "forbidden" });
    });
    d.scoped.next([]);
    expect(await d.model.refresh(scoped)).toBe("unavailable");
    await expectHeld(d);
    await d.publish([database()]);
    // The refusal also cleared the database's projections that listed the row (`purgeDatabasePage`); the next one
    // makes row `r2` readable again, and without row `r1` it holds that row still.
    d.change(["r2"], ["r1"]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d);
    await expectKept(d);
  });

  it("never through a row-scoped projection: only the database's source projection makes a row's body readable", async () => {
    const d = await rowDevice();
    const scoped = { ...selection, rowId: "r1" };
    await d.model.follow(scoped);
    expect(await d.model.refresh(scoped)).toBe("current");
    await d.model.unfollow(selection);
    // The row-scoped projection still lists the row; dropping the source projection ends nothing, but reads nothing.
    expect(
      await d.replica.read("SELECT 1 FROM database_frames r JOIN database_selections s ON s.key = r.selection WHERE s.row_scope = 'r1' AND r.subject = 'r1'"),
    ).toHaveLength(1);
    expect(await d.readable()).toBe(false);
    expect(await d.drafts.read("r1")).not.toMatchObject({ text: expect.stringContaining(SERVER) });
    expect(await d.documentRows()).toHaveLength(4);
  });

  it("ended when this iPad deletes its space; held when the space is left and the next catalog does not list the database", async () => {
    const deleted = await rowDevice();
    await removeConfirmedSpace(deleted.replica, "w", generation, START, "delete");
    await expectEnded(deleted);

    const left = await rowDevice({ team: true });
    await removeConfirmedSpace(left.replica, "w", generation, START, "leave");
    expect(await left.documentRows()).toHaveLength(2);
    await left.publish([]);
    expect(await left.replica.read("SELECT page_id, workspace_id, database_id FROM document_edit_holds")).toEqual([
      { page_id: "r1", workspace_id: "w", database_id: DB },
    ]);
    expect(await left.readable()).toBe(false);
    expect(await left.body()).toEqual([]);
    expect(await left.documentRows()).toHaveLength(2);
    expect(await left.recovered()).toBeUndefined();
  });

  it("ended when its database is deleted for good from this iPad", async () => {
    const d = await rowDevice();
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, START));
    await expectEnded(d);
  });

  it("ended in the account recovery scrub, which offers only the typed text, in the replica and in the export", async () => {
    const d = await rowDevice();
    let intent: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(d.manager, identity, {
      load: async () => intent,
      save: async (value) => void (intent = value),
      remove: async () => void (intent = null),
    });
    await recovery.begin("session_revoked", d.replica);
    expect(await recovery.finish()).toBe(false);
    expect(await d.serverText()).toEqual([]);
    // Nor in the files: the scrub's write owed a log scrub of its own.
    expect(await scanFiles(d.replica, d.root, [SERVER])).toEqual([]);
    expect(await d.documentRows()).toEqual([]);
    expect(await d.recovered()).toBe("typed here");
    let content = "";
    await recovery.export(async (value) => {
      content = value;
      return false;
    }, String);
    const data = JSON.parse(content.slice(content.indexOf("{"))) as { documentUpdates: { pageId: string; updateBase64url: string }[] };
    expect(data.documentUpdates.filter(({ pageId }) => pageId === "r1").map(exportedText)).toEqual(["typed here"]);
    expect(content).not.toContain(SERVER);
  });

  it("does not end when the replica clears projections to check grants again, or on a new catalog session", async () => {
    const d = await rowDevice();
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    await d.publish([database()], { session: "session-2" });
    expect(await d.documentRows()).toHaveLength(4);
    expect(await d.recovered()).toBeUndefined();
    await d.model.refresh(selection);
    expect(await d.readable()).toBe(true);
    expect(await d.serverText()).not.toEqual([]);
  });

  it("keeps a row created on this iPad that no projection lists yet through a batch; held once its database leaves the catalog, ended once this iPad deletes the database", async () => {
    const d = await rowDevice();
    await d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "document_drafts", key: "draft-row" },
        "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('draft-row', 'create-1', ?, ?, ?)",
        [d.session(), generation, DB],
      );
    });
    await d.remove("r1");
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = 'draft-row'")).toEqual([{ retired: 0 }]);
    expect(await d.replica.read("SELECT 1 FROM document_trash WHERE page_id = 'draft-row'")).toEqual([]);
    await d.publish([]);
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = 'draft-row'")).toEqual([{ retired: 0 }]);
    expect(await d.replica.read("SELECT root FROM document_trash WHERE page_id = 'draft-row'")).toEqual([{ root: "draft-row" }]);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, START));
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = 'draft-row'")).toEqual([{ retired: 1 }]);
    expect(await d.replica.read("SELECT 1 FROM document_trash WHERE page_id = 'draft-row'")).toEqual([]);
  });

  it("ends a row created on this iPad that no projection lists yet, never held, once this iPad deletes its database", async () => {
    const d = await rowDevice();
    await d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "document_drafts", key: "draft-row" },
        "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('draft-row', 'create-1', ?, ?, ?)",
        [d.session(), generation, DB],
      );
    });
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, START));
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = 'draft-row'")).toEqual([{ retired: 1 }]);
  });

  it("is one write: killed inside it changes nothing, and the relaunch ends access once; killed after it, nothing runs twice", async () => {
    const d = await rowDevice();
    // Killed inside the batch's write that holds the row: nothing changed, and the relaunch holds it.
    fault.purge = "r1";
    await expect(d.remove("r1")).rejects.toThrow("killed inside the write");
    expect(await d.documentRows()).toHaveLength(4);
    expect(await d.recovered()).toBeUndefined();
    expect(await d.readable()).toBe(true);
    await d.remove("r1");
    await expectHeld(d);
    await d.publish([database()]);
    // Killed inside this iPad's write that deletes the row for good, which ends access.
    fault.purge = "r1";
    await expect(d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", START))).rejects.toThrow("killed inside the write");
    await expectHeld(d);
    await d.replica.close();
    const replica = await d.manager.open(identity);
    try {
      // The server confirmed the delete: the relaunch's sync engine writes it again.
      await replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", START));
      expect(await scanReplica(replica, [SERVER])).toEqual([]);
      expect(await replica.read("SELECT 1 FROM document_updates WHERE page_id = 'r1'")).toEqual([]);
      const recovered = await replica.read<{ n: number }>("SELECT count(*) AS n FROM sync_detached_updates WHERE page_id = 'r1'");
      expect(recovered).toEqual([{ n: 1 }]);
      // Killed after the commit: the relaunch finds it done, and a second delete and batch add nothing.
      await replica.close();
      const again = await d.manager.open(identity);
      try {
        await again.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", START));
        const relaunched = new DatabaseReplica(again, { ...d.projection.transport, session: async () => d.session() });
        d.change(["r2"], ["r1"]);
        expect(await relaunched.refresh(selection)).toBe("current");
        expect(await again.read<{ n: number }>("SELECT count(*) AS n FROM sync_detached_updates WHERE page_id = 'r1'")).toEqual([{ n: 1 }]);
        const { readRecoveredText } = await import("../../../src/document/edit/access");
        expect(await again.readSnapshot((tx) => readRecoveredText(tx, "r1"))).toBe("typed here");
      } finally {
        await again.close();
      }
    } finally {
      await replica.close().catch(() => undefined);
    }
  });

  it("killed inside the catalog's write that removes the database changes nothing, and the next catalog write holds the row", async () => {
    const d = await rowDevice();
    fault.purge = "r1";
    await expect(d.publish([])).rejects.toThrow("killed inside the write");
    expect(await d.documentRows()).toHaveLength(4);
    expect(await d.readable()).toBe(true);
    await d.publish([]);
    await expectHeld(d);
    await d.publish([]);
    await expectHeld(d);
  });
});

describe("a database row's body in the trash", () => {
  it("keeps the row's unsent rows with their IDs while the trash shows it, and sends them once it is restored", async () => {
    const d = await rowDevice();
    const before = (await d.rows("r1")).map(({ operationId }) => operationId);
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    // As a catalog page in the trash, only the unsent rows stay, bytes and all: the body and acknowledged rows go.
    expect(await d.serverText()).toEqual(["document_updates.bytes"]);
    expect(await d.body()).toEqual([]);
    expect((await d.rows("r1")).map(({ operationId }) => operationId)).toEqual(before);
    expect(await d.documentRows()).toEqual([
      { origin: "local", acknowledged: 0 },
      { origin: "local", acknowledged: 0 },
    ]);
    expect(await d.head("r1")).toBe("gone");
    expect(await d.recovered()).toBeUndefined();
    await d.flush();
    expect(d.requests.filter(({ pageId }) => pageId === "r1")).toHaveLength(1);
    // Restored: the catalog no longer shows it in the trash, then the projection lists it again.
    await d.publish([database()]);
    expect((await d.rows("r1")).map(({ operationId }) => operationId)).toEqual(before);
    await d.upsert("r1");
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    // The two rows were merged before their first request: the ID sent is the journal's, once, and nothing was recovered.
    const sent = d.requests.filter(({ pageId }) => pageId === "r1").flatMap(({ ids }) => ids);
    expect(sent).toHaveLength(2);
    expect(d.server.accepted.filter(({ pageId }) => pageId === "r1").map(({ id }) => id)).toEqual(sent);
    expect(d.server.text("r1")).toContain("<paragraph>typed here</paragraph>");
    expect(await d.rows("r1")).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
  });

  it("stays held once the trash no longer shows it, through its database's batches: deleted for good and out of view look alike", async () => {
    const d = await rowDevice();
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    await expectHeld(d);
    await d.publish([database()]);
    await expectHeld(d);
    // A batch with no changes still says the row is not in the database.
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d);
  });

  // No catalog can tell a database deleted for good from one whose access changed while it stayed in the trash: the
  // row stays held until its database is listed again, this iPad deletes it for good or its space, the account
  // recovery scrub, or sign-out.
  it("keeps holding the row while the trash shows its database instead, and still when the database leaves the trash", async () => {
    const d = await rowDevice();
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    await d.publish([], { trash: [DB] });
    await expectHeld(d);
    expect(await d.rows("r1")).toHaveLength(2);
    await d.publish([]);
    await expectHeld(d);
    await d.publish([]);
    await expectHeld(d);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
    await expectEnded(d);
  });

  it("holds rows of a database moved to the trash, and still once it leaves the trash; restored, they are sent once", async () => {
    const d = await rowDevice();
    await d.publish([], { trash: [DB] });
    expect(await d.serverText()).toEqual(["document_updates.bytes"]);
    expect(await d.body()).toEqual([]);
    expect(await d.rows("r1")).toHaveLength(2);
    expect(await d.head("r1")).toBe("gone");
    await d.publish([]);
    await expectHeld(d);
    await d.publish([database()]);
    await expectHeld(d);
    expect(await d.model.refresh(selection)).toBe("current");
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    expect(d.server.text("r1")).toContain("<paragraph>typed here</paragraph>");
    expect(await d.rows("r1")).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
  });
});

describe("a database row's body across a restore generation", () => {
  it("loses the old generation's body, remote and acknowledged rows in the catalog's write, and sends its unsent rows once", async () => {
    const d = await rowDevice();
    d.server.restoreGeneration(RESTORED);
    await d.publish([database()], { generation: RESTORED });
    expect(await d.documentRows()).toEqual([
      { origin: "local", acknowledged: 0 },
      { origin: "local", acknowledged: 0 },
    ]);
    expect(await d.body()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    d.projection.generation(RESTORED);
    await d.model.refresh(selection);
    await d.model.refresh(selection);
    expect(await d.readable()).toBe(true);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    await d.flush();
    expect(await d.rows("r1")).toEqual([]);
    expect(d.server.text("r1")).toContain("typed here");
  });

  // The catalog does not list a row's body, so a refresh of it cannot say whether the row is gone: its database's
  // next source batch does. A new restore generation is the catalog's, for rows too.
  it.each([
    ["404 not_found", () => apiError(404, { error: "not_found" }), 0],
    ["409 mobile_generation_changed", () => apiError(409, { error: "mobile_generation_changed" }), 1],
  ])("when the reconcile's snapshot route answers %s, refreshes the catalog only for what the catalog decides", async (_, failure, refreshes) => {
    const d = await rowDevice();
    d.server.restoreGeneration(RESTORED);
    await d.publish([database()], { generation: RESTORED });
    d.projection.generation(RESTORED);
    await d.model.refresh(selection);
    await d.model.refresh(selection);
    // A body that cannot place the unsent rows (it lacks the paragraph they split): the reconcile asks for a snapshot.
    await d.download(author().append("unrelated"), "r1");
    let refreshed = 0;
    d.onRefresh(async () => {
      refreshed++;
    });
    d.failSnapshots(failure);
    await d.flush();
    expect(d.snapshots).toEqual(["r1"]);
    expect(refreshed).toBe(refreshes);
    expect(await d.rows("r1")).toHaveLength(2);
    expect(await d.recovered()).toBeUndefined();
  });

  it("killed inside that catalog write changes nothing, and the next one purges once", async () => {
    const d = await rowDevice();
    fault.purge = "r1";
    await expect(d.publish([database()], { generation: RESTORED })).rejects.toThrow("killed inside the write");
    expect(await d.documentRows()).toHaveLength(4);
    expect(await d.body()).toHaveLength(1);
    await d.publish([database()], { generation: RESTORED });
    expect(await d.documentRows()).toEqual([
      { origin: "local", acknowledged: 0 },
      { origin: "local", acknowledged: 0 },
    ]);
    await d.publish([database()], { generation: RESTORED });
    expect(await d.rows("r1")).toHaveLength(2);
    expect(await d.recovered()).toBeUndefined();
  });

  it("keeps nothing of the old generation for a row with no unsent rows (the review's probe)", async () => {
    const d = await device([database()]);
    const projection = fakeProjection([schema, ...rowFrames(["r1"])]);
    projection.generation(generation);
    const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => d.session() });
    await model.follow(selection);
    await model.refresh(selection);
    const ipad = author();
    d.server.web("r1", ipad.append("base"));
    await d.type(ipad.append("acked in G1"), "acked in G1", "r1");
    await d.flush();
    expect(await d.replica.read("SELECT origin, acknowledged FROM document_updates WHERE page_id = 'r1'")).toEqual([{ origin: "local", acknowledged: 1 }]);
    await d.publish([database()], { generation: "d".repeat(32) });
    expect(await d.replica.read("SELECT origin, acknowledged FROM document_updates WHERE page_id = 'r1'")).toEqual([]);
  });
});
