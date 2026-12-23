import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { planDownloads, recentWindow, type DownloadFrame } from "../../src/downloads/model";
import { DownloadFenced } from "../../src/downloads/store";
import { appendDocumentUpdate } from "../../src/storage";
import { applyChanges, readFrames } from "../../src/sync/catalog";
import { DatabaseReplica } from "../../src/database/model/replica";
import { dataset, fakeProjection, row, selection } from "../database/fixture";
import { nodeSql } from "../storage/node-driver";
import { catalog, fixture, generation, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const database = { ...page(selection.databaseId), kind: "database" as const };
const pin = (id: string) => ({ kind: "page" as const, id });
const spacePin = { kind: "space", id: "w" } as const;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(load = true) {
  const root = makeTestTempDir("nibloft-database-downloads-");
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  await catalog(f.replica, [space(), database]);
  const projection = fakeProjection([...dataset(1, 5), row("filtered", "row-0", { amount: 0 })], 2);
  projection.generation(generation);
  const source = new DatabaseReplica(f.replica, { ...projection.transport, session: async () => "session" });
  await source.followForViewing(selection);
  if (load) expect(await source.refresh(selection)).toBe("current");
  await f.queue.settled();
  return { ...f, source, projection };
}

it.each([pin(database.id), spacePin])("downloads all source rows for a $kind pin", async (root) => {
  const f = await setup();
  expect(f.calls.bodies).toEqual([]);
  expect(f.queue.getSnapshot().catalog.has("filtered")).toBe(false);
  await f.queue.pin(root, true);
  await f.queue.settled();
  expect(f.calls.bodies.sort()).toEqual(["filtered", "row-0"]);
  expect(f.calls.manifests.sort()).toEqual(["filtered", "row-0", database.id]);
  expect(f.queue.getSnapshot().pages.get("filtered")).toMatchObject({ selected: true, canRemove: false, readiness: { status: "ready" } });
  expect(f.queue.getSnapshot().catalog.has("target-a")).toBe(false);
  await f.queue.pin(pin("filtered"), true);
  await f.queue.pin(root, false);
  await f.queue.settled();
  expect(await f.queue.readDocument("row-0")).toBeNull();
  expect(await f.queue.readDocument("filtered")).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("filtered")?.canRemove).toBe(true);
  f.tick(300_001);
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["filtered"]);
});

it("deduplicates a catalog favorite, an independent row pin and 10,000 inherited bodies without making them projection pins", () => {
  const ids = Array.from({ length: 10_000 }, (_, i) => "row-" + i);
  const catalog = new Map<string, DownloadFrame>([[database.id, database]]);
  for (const id of ids) catalog.set(id, { ...page(id), kind: "row", retentionOnly: 1 });
  catalog.set("row-0", { ...page("row-0"), kind: "row", parentId: database.id });
  const plan = planDownloads({
    catalog,
    now,
    generation,
    pins: [spacePin, pin(database.id), pin("row-1")],
    databaseRows: new Map([[database.id, { ids, partial: false }]]),
    visits: new Map(),
    dirty: new Set(),
    stored: new Map(),
  });
  expect(plan.fetch).toHaveLength(ids.length + 1);
  expect(plan.pinned).toEqual(new Set([database.id, ...ids]));
  expect(plan.roots).toEqual(new Set([database.id, "row-0", "row-1"]));
  expect(plan.inherited.has("row-9999")).toBe(true);
});

it("keeps a registration and interrupted projection incomplete until the entire source publishes, then follows a delta", async () => {
  const f = await setup(false);
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  f.projection.pageLength(1);
  f.projection.fault((_, offset) => {
    if (offset > 4) throw new ConnectionError("offline");
  });
  await expect(f.source.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(f.queue.getSnapshot().catalog.has("row-0")).toBe(false);
  f.projection.fault();
  await f.source.refresh(selection);
  await f.queue.settled();
  f.projection.next([
    { op: "remove", key: JSON.stringify(["row", "filtered"]) },
    { op: "upsert", key: JSON.stringify(["row", "new"]), frame: row("new", "row-0", {}) },
  ]);
  await f.source.refresh(selection);
  await f.queue.settled();
  expect(f.calls.bodies.sort()).toEqual(["filtered", "new", "row-0"]);
  expect(await f.queue.readDocument("filtered")).toBeNull();
  expect(f.queue.getSnapshot().catalog.has("filtered")).toBe(false);
  expect(await f.queue.readDocument("new")).toBeTruthy();
});

it("propagates missing dependencies and unsupported typed bodies even if the parent has verified bytes", async () => {
  const f = await setup();
  const book = row("book", "embedded", {});
  book.row.pageType = "notebook";
  f.projection.nextFrames([row("embedded", "filtered", {}), book]);
  await f.source.refresh(selection);
  // Stand in for a future database adapter so its absence cannot mask a false Ready.
  f.wire.bodies = new Map(f.wire.bodies).set("database", { ...f.wire.bodies.get("document")!, kind: "database" });
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  const view = f.queue.getSnapshot();
  expect(view.pages.get("book")?.readiness).toEqual({ status: "incomplete", reason: "body_unavailable" });
  expect(view.pages.get("embedded")?.readiness).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
  expect(view.pages.get(database.id)?.readiness.status).toBe("incomplete");
  expect(view.spaces.get("w")).toMatchObject({ ready: 2, pages: 5 });
  expect(f.calls.manifests).toContain("book");
  expect(f.calls.bodies).not.toContain("book");
});

it("ignores linked and scoped projections, stale sessions and generations, and never expands visits or transient loads", async () => {
  const f = await setup();
  await f.queue.recordOpen("filtered");
  const reader = f.queue.openReader(database.id);
  reader.load();
  await f.queue.settled();
  reader.close();
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  for (const field of ["row_scope", "owner_page", "session", "generation"]) {
    await f.replica.write((tx) => tx.run({ table: "database_selections" }, `UPDATE database_selections SET ${field} = 'other'`));
    await f.queue.pin(pin(database.id), true);
    await f.queue.settled();
    expect(f.queue.getSnapshot().catalog.has("filtered")).toBe(false);
    expect(f.calls.bodies).toEqual([]);
    await f.queue.pin(pin(database.id), false);
    await f.replica.write((tx) =>
      tx.run({ table: "database_selections" }, "UPDATE database_selections SET row_scope = NULL, owner_page = NULL, session = 'session', generation = ?", [
        generation,
      ]),
    );
  }
  await catalog(f.replica, [space(), { ...page("row-0"), kind: "row", title: "Shared" }], "2");
  await f.queue.pin(pin("row-0"), true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["row-0"]);
  expect([...f.queue.getSnapshot().catalog.keys()]).toEqual(["row-0"]);
  expect(f.queue.getSnapshot().catalog.get("row-0")?.title).toBe("Shared");
});

it("does not use an expired source checkpoint or an expired dormant pin", async () => {
  const f = await setup();
  await f.replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins VALUES ('page', ?, ?)", [database.id, now - recentWindow]));
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  f.projection.fault((mode) => {
    if (mode === "changes") throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "projection_unavailable" });
    throw new ConnectionError("offline");
  });
  await expect(f.source.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
});

it.each(["replace", "move", "revoke", "unpin"])("rejects a row continuation and late response after %s", async (change) => {
  const f = await setup();
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  let changed = false;
  let rejected = false;
  adapter.fetch = async (input) => {
    const body = await fetch(input);
    if (input.pageId !== "filtered" || changed) return body;
    changed = true;
    if (change === "replace") {
      await f.source.unfollow(selection);
      await f.source.follow(selection);
      await f.source.refresh(selection);
      f.setVersion("2");
    } else if (change === "move") {
      await catalog(f.replica, [space(), database, { ...page("filtered", "outside"), kind: "row", parentId: "other" }], "2");
    } else if (change === "revoke") await catalog(f.replica, [space()], "2");
    else await f.queue.pin(pin(database.id), false);
    try {
      await input.beforeSend?.();
    } catch (error) {
      rejected = error instanceof DownloadFenced;
    }
    return body;
  };
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  expect(rejected).toBe(true);
  expect((await f.queue.readDocument("filtered"))?.version).toBe(change === "replace" ? "2" : undefined);
  expect(f.calls.bodies.filter((id) => id === "filtered")).toHaveLength(change === "replace" ? 2 : 1);
});

it("drops a range when the source is lost, preserving the local journal", async () => {
  const f = await setup();
  f.projection.nextFrames([row("file", "filtered", {})]);
  await f.source.refresh(selection);
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "file", operationId: "local", origin: "local", bytes: Uint8Array.of(0, 0) }));
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    const response = await chunk(...args);
    await f.source.unfollow(selection);
    return response;
  };
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([0]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "local" }]);
  expect(await f.replica.read("SELECT * FROM replica_blob_owners")).toEqual([]);
});

it("keeps background projection refresh scoped to actual pins, including an independently pinned row", async () => {
  const f = await setup();
  const individual = { ...selection, rowId: "filtered" };
  await f.source.follow(individual);
  const scopes = async () => {
    const result = [];
    for await (const job of f.source.periodicRefreshes(
      () => true,
      () => now,
    ))
      result.push(job.selection);
    return result;
  };
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  expect(await scopes()).toEqual([selection]);
  await f.queue.pin(pin("filtered"), true);
  await f.queue.pin(pin(database.id), false);
  await f.queue.settled();
  expect(await scopes()).toEqual([individual]);
});

it("keeps each Files manifest grant separate even when a row and parent share verified bytes", async () => {
  const f = await setup();
  f.projection.nextFrames([row("file", "filtered", {})]);
  await f.source.refresh(selection);
  const manifest = f.wire.manifest;
  f.wire.manifest = async (input) => {
    if (input.pageId !== database.id) return manifest(input);
    return (await manifest({ ...input, pageId: "file" })).map((entry) => ({ ...entry, id: "parent-only" }));
  };
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  const path = await f.queue.readAsset(database.id, "parent-only");
  expect(path).toBeTruthy();
  expect(await f.queue.readAsset("file", "parent-only")).toBeNull();
  expect(await f.queue.readAsset("file", "file")).toBe(path);
  expect(f.calls.chunks).toHaveLength(3);
  await f.queue.pin(pin("file"), true);
  await f.queue.pin(pin(database.id), false);
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "parent-only")).toBeNull();
  expect(await f.queue.readAsset("file", "file")).toBe(path);
});

it("does not commit an outdated change check across re-registration", async () => {
  const f = await setup();
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  const changes = f.wire.changes;
  f.wire.changes = async () => {
    f.wire.changes = changes;
    await f.source.unfollow(selection);
    await f.source.follow(selection);
    await f.source.refresh(selection);
    return { unavailable: ["filtered"], changed: [] };
  };
  f.tick(300_001);
  await f.queue.settled();
  expect(await f.queue.readDocument("filtered")).toBeTruthy();
  expect(f.calls.changes.sort()).toEqual(["filtered", "row-0"]);
  expect(f.queue.getStatuses().get("filtered")).toBe("ready");
});

async function pinnedRows(count: number) {
  const f = await setup(false);
  f.projection.snapshot(database.id, dataset(count, 5));
  f.projection.pageLength(128);
  await f.source.refresh(selection);
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(count);
  return f;
}

it("finishes a projected document refresh across regular empty catalog syncs", async () => {
  const f = await pinnedRows(1_280);
  const frames = await f.replica.readSnapshot(readFrames);
  const snapshots = vi.spyOn(f.replica, "readSnapshot");
  const changes = f.wire.changes;
  let batches = 0;
  const intervals: number[] = [];
  f.wire.changes = async (...args) => {
    const response = await changes(...args);
    f.tick(2_200);
    if (++batches % 14 === 0 && intervals.length < 12) {
      intervals.push(new Set(f.calls.changes).size);
      const seq = String(intervals.length + 1);
      await applyChanges(
        f.replica,
        "session",
        frames,
        {
          changes: [],
          watermark: { incarnation: generation, seq, frameCount: frames.length, proof: "x".repeat(43) },
          cursor: { stream: "catalog", generation, position: seq },
        },
        now + 300_000 + batches * 2_200,
      );
    }
    return response;
  };
  f.tick(300_000);
  await f.queue.settled();
  expect({ batches, checks: f.calls.changes.length, unique: new Set(f.calls.changes).size, intervals }).toEqual({
    batches: 20,
    checks: 1_280,
    unique: 1_280,
    intervals: [896],
  });
  expect(snapshots.mock.calls.length).toBeLessThan(6);
}, 90_000);

it("rechecks just the replaced document version when the last response arrives late", async () => {
  const open = vi.spyOn(nodeSql, "open");
  const f = await pinnedRows(2);
  const writer = await open.mock.results[0]!.value;
  const exec = writer.exec;
  let blocked = false;
  const batches: string[][] = [];
  f.wire.changes = async (_, items, _signal, beforeSend) => {
    batches.push(items.map(({ id, sequence }) => id + ":" + sequence).sort());
    if (batches.length === 1) {
      const acknowledgement = vi.spyOn(writer, "exec").mockImplementation(async (sql) => {
        await exec(sql);
        if (sql !== "COMMIT") return;
        acknowledgement.mockRestore();
        // A transport retry can run before the native COMMIT is acknowledged.
        try {
          await beforeSend!();
        } catch (error) {
          blocked = error instanceof DownloadFenced;
        }
      });
      await f.replica.write((tx) => tx.run({ table: "download_pages" }, "UPDATE download_pages SET version = '2' WHERE page_id = 'row-0'"));
      return { changed: [], unavailable: ["row-0"] };
    }
    return { changed: [], unavailable: [] };
  };
  f.tick(300_000);
  await f.queue.settled();
  expect(blocked).toBe(true);
  expect(batches).toEqual([["row-0:1", "row-1:1"], ["row-0:2"]]);
  expect((await f.queue.readDocument("row-0"))?.version).toBe("2");
});

it("keeps the whole change batch due after cancellation rolls back its guarded commit", async () => {
  const open = vi.spyOn(nodeSql, "open");
  const f = await pinnedRows(2);
  const writer = await open.mock.results[0]!.value;
  const commit = writer.commitGuarded;
  vi.spyOn(writer, "commitGuarded").mockImplementationOnce(async (check) => {
    f.network("offline");
    await commit(check);
  });
  f.setVersion("2");
  f.tick(300_000);
  await f.queue.settled();
  expect(await f.replica.read("SELECT page_id FROM download_pages WHERE wanted_version IS NOT NULL")).toEqual([]);
  f.network("online");
  await f.queue.settled();
  expect(f.calls.changes.sort()).toEqual(["row-0", "row-0", "row-1", "row-1"]);
  expect((await f.queue.readDocument("row-0"))?.version).toBe("2");
});

it("keeps successful checks through unrelated viewing activity and respects a 503 on the remaining batches", async () => {
  const f = await pinnedRows(130);
  const changes = f.wire.changes;
  const batches: number[] = [];
  f.wire.changes = async (...args) => {
    batches.push(args[1].length);
    if (batches.length === 2) {
      await f.source.followForViewing(selection);
      throw new ConnectionError("server_error", { status: 503, retryAfterMs: 8_000 });
    }
    return changes(...args);
  };
  f.tick(300_000);
  await f.queue.settled();
  f.tick(7_999);
  await f.queue.settled();
  expect(batches).toEqual([64, 64]);
  f.tick(1);
  await f.queue.settled();
  expect(batches).toEqual([64, 64, 64, 2]);
  expect(new Set(f.calls.changes).size).toBe(130);
});

it("plans thousands of SQLite rows in batches without a planning snapshot per worker", async () => {
  const f = await setup(false);
  f.projection.snapshot(database.id, dataset(2_000, 5));
  f.projection.pageLength(128);
  await f.source.refresh(selection);
  await f.queue.settled();
  const snapshots = vi.spyOn(f.replica, "readSnapshot");
  try {
    await f.queue.pin(pin(database.id), true);
    await f.queue.settled();
    expect(new Set(f.calls.bodies).size).toBe(2_000);
    expect(f.calls.manifests).toHaveLength(2_001);
    expect(f.queue.getSnapshot().account).toMatchObject({ pages: 2_001, ready: 2_000 });
    expect(snapshots.mock.calls.length).toBeLessThan(12);
  } finally {
    snapshots.mockRestore();
  }
}, 90_000);

it("hides projection-only metadata while a late verified original waits to publish", async () => {
  const f = await setup();
  f.projection.nextFrames([row("file", "filtered", {})]);
  await f.source.refresh(selection);
  const move = f.files.move;
  const published: string[] = [];
  let visible: boolean | undefined;
  f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "replica_blob_owners")) published.push("owner");
  });
  f.files.move = async (from, to) => {
    await move(from, to);
    if (!to.includes("/originals/")) return;
    await f.source.unfollow(selection);
    visible = f.queue.getSnapshot().catalog.has("file") || f.queue.getStatuses().has("file");
  };
  await f.queue.pin(pin(database.id), true);
  await f.queue.settled();
  expect(visible).toBe(false);
  expect(published).toEqual([]);
  expect(await f.replica.read("SELECT * FROM replica_blob_owners")).toEqual([]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
});
