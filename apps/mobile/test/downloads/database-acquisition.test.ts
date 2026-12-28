import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import { freeSpaceFloor, noRetry, refreshAfter } from "../../src/downloads/model";
import { DownloadFenced } from "../../src/downloads/store";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { dataset, fakeProjection, property, row, selection } from "../database/fixture";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, fixture, generation, hash, identity, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const database = { ...page(selection.databaseId), kind: "database" as const };
const pin = { kind: "page", id: database.id } as const;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

function directory() {
  const root = makeTestTempDir("nibloft-source-download-");
  cleanup.push(() => removeTestTempDir(root));
  return root;
}

async function setup(root = directory(), existing = false) {
  const f = await fixture(root);
  cleanup.push(f.close);
  if (!existing) await catalog(f.replica, [space(), database]);
  const projection = fakeProjection(dataset(1, 5), 2);
  projection.generation(generation);
  const transport = { session: vi.fn(async () => "session"), page: vi.fn(projection.transport.page) };
  const db = new DatabaseReplica(f.replica, transport);
  const adapter = db.downloadAdapter();
  f.wire.bodies = new Map(f.wire.bodies).set("database", adapter);
  const pinAndWait = async () => {
    await f.queue.pin(pin, true);
    await f.queue.settled();
  };
  const stored = () =>
    f.replica.read<{ bytes: number; position: string; registration: number }>(
      "SELECT registration, position, bytes + length(CAST(state AS BLOB)) AS bytes FROM database_selections",
    );
  return { ...f, projection, adapter, transport, db, stored, pinAndWait };
}

it("repairs migration 303 on cold reconnect and publishes all pages atomically", async () => {
  const root = directory();
  const old = await new ReplicaManager(
    nodeSql,
    nodeFiles(root),
    replicaMigrations.slice(
      0,
      replicaMigrations.findIndex((m) => m.id === 303),
    ),
  ).open(identity);
  try {
    await catalog(old, [space(), database]);
    await old.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('space','w')");
      yield* tx.run(
        { table: "download_pages" },
        `INSERT INTO download_pages(page_id,kind,generation,manifest,checked_at,attempts,retry_at,reason)
          VALUES (?,'database',?,1,?,1,?,'body_unavailable')`,
        [database.id, generation, now, noRetry],
      );
    });
  } finally {
    await old.close();
  }
  const f = await setup(root, true);
  f.network("offline");
  await f.queue.settled();
  expect(await f.stored()).toEqual([]);
  expect(f.transport.session).not.toHaveBeenCalled();
  expect(await f.replica.read("SELECT missing_adapter FROM download_pages")).toEqual([{ missing_adapter: 1 }]);
  f.network("online");
  await f.queue.settled();
  expect(f.transport.page).toHaveBeenCalledTimes(3);
  expect(f.queue.getSnapshot().account).toMatchObject({ ready: 2, pages: 2 });
  expect(await f.replica.read("SELECT DISTINCT missing_adapter FROM download_pages")).toEqual([{ missing_adapter: 0 }]);
});

it.each(["partial", "oversize", "wrong schema", "broken chain", "session", "generation"])(
  "rejects a %s response without registering or downloading children",
  async (failure) => {
    const f = await setup();
    if (failure === "partial")
      f.projection.fault((_, offset) => {
        if (offset) throw new ConnectionError("offline");
      });
    if (failure === "session") f.transport.session.mockResolvedValue("other");
    if (failure === "generation") f.projection.generation("1".repeat(32));
    const frames = dataset(1, 5);
    if (failure === "wrong schema" && frames[0]?.type === "schema") frames[0].databaseId = "other";
    if (failure === "broken chain") frames.push(row("orphan", "unknown", {}));
    if (failure === "oversize") frames.push(row("huge", "row-0", { text: "x".repeat(16 * 1024 ** 2) }));
    f.projection.snapshot(database.id, frames);
    await f.pinAndWait();
    expect(await f.stored()).toEqual([]);
    expect(f.calls.bodies).toEqual([]);
    expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
    expect(await f.replica.read("SELECT version FROM download_pages")).toEqual([{ version: null }]);
  },
);

it.each(["budget", "free_space"] as const)("reserves the complete source before its first commit under %s pressure", async (reason) => {
  const f = await setup();
  if (reason === "budget") await f.queue.settings({ budget: 5 });
  else f.disk(freeSpaceFloor + 5);
  await f.pinAndWait();
  expect(await f.stored()).toEqual([]);
  expect(f.calls.bodies).toEqual([]);
  expect(f.calls.manifests).toEqual([]);
  expect(f.queue.getSnapshot()).toMatchObject({ paused: reason, account: { used: 0, ready: 0 } });
  const required = f.queue.getSnapshot().pinnedBytes;
  expect(required).toBeGreaterThan(5);
  f.disk(freeSpaceFloor + required + 2);
  await f.queue.settings({ budget: required + 2 });
  f.tick(1001);
  await f.queue.settled();
  expect(f.queue.getSnapshot().account).toMatchObject({ used: required + 2, ready: 2 });
});

it("charges an existing source once, rejects growth, and retains the old registration and children on rollback", async () => {
  const f = await setup();
  await f.db.follow(selection);
  expect(await f.db.refresh(selection)).toBe("current");
  await f.queue.settled();
  const [first] = await f.stored();
  expect(f.queue.getSnapshot().account.used).toBe(first!.bytes);
  await f.pinAndWait();
  const [prior] = await f.stored();
  expect(prior!.registration).toBe(first!.registration);
  const used = prior!.bytes + 2;
  expect(f.queue.getSnapshot()).toMatchObject({ pinnedBytes: used, account: { used, ready: 2 } });
  await f.queue.settings({ budget: used });
  f.projection.nextFrames([row("added", "row-0", {})]);
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(await f.stored()).toEqual([prior]);
  expect(f.queue.getSnapshot()).toMatchObject({ paused: "budget", account: { used } });
  const needed = f.queue.getSnapshot().pinnedBytes + 2;
  await f.queue.settings({ budget: needed });
  await f.queue.settled();
  expect(f.queue.getSnapshot()).toMatchObject({ pinnedBytes: needed, account: { used: needed, ready: 3 } });
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(f.queue.getSnapshot()).toMatchObject({ pinnedBytes: 0, account: { used: needed - 4 } });
});

it.each(["unpin", "revoke", "replace"])("fences continuations, retries and publication after %s", async (action) => {
  const f = await setup();
  let rejected = false;
  f.transport.page.mockImplementationOnce(async (...args) => {
    const result = await f.projection.transport.page(...args);
    const guard = args[6]!;
    if (action === "unpin") await f.queue.pin(pin, false);
    if (action === "revoke") await catalog(f.replica, [space()], "2");
    if (action === "replace") {
      await f.db.follow(selection);
      f.transport.session.mockRejectedValue(new ConnectionError("offline"));
    }
    try {
      await guard();
    } catch (error) {
      rejected = error instanceof DownloadFenced;
    }
    return result;
  });
  await f.pinAndWait();
  expect(rejected).toBe(true);
  expect(f.transport.page).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
  expect(f.calls.bodies).toEqual([]);
});

it("rolls the new registration, rows, metadata and reservation back at the native commit fence", async () => {
  const open = vi.spyOn(nodeSql, "open");
  const f = await setup();
  const writer = await open.mock.results[0]!.value;
  const commit = writer.commitGuarded;
  vi.spyOn(writer, "commitGuarded").mockImplementation(async (check) => {
    if (f.replica.isCommitting(new Set(["database_frames"]))) f.network("offline");
    await commit(check);
  });
  await f.pinAndWait();
  vi.restoreAllMocks();
  expect(await f.stored()).toEqual([]);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  f.network("online");
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(2);
});

it("keeps a newer foreground result when the first background snapshot arrives late", async () => {
  const f = await setup();
  const newer = fakeProjection([...dataset(1, 5), row("new", "row-0", {})]);
  newer.generation(generation);
  newer.next([], 3);
  const foreground = new DatabaseReplica(f.replica, { ...newer.transport, session: async () => "session" });
  f.projection.pageLength(100);
  f.transport.page.mockImplementationOnce(async (...args) => {
    const stale = await f.projection.transport.page(...args);
    await foreground.followForViewing(selection);
    await foreground.refresh(selection);
    f.transport.page.mockImplementation(newer.transport.page);
    return stale;
  });
  await f.pinAndWait();
  expect((await f.stored())[0]?.position).toContain(":3:");
  expect(await f.queue.readDocument("new")).toBeTruthy();
  expect(f.queue.getSnapshot().account.ready).toBe(3);
});

it("requires a Files cell original and never lends a database-only manifest grant to its row", async () => {
  const f = await setup();
  const schema = { type: "schema" as const, ...selection, properties: [property("files", "file")], role: "full" as const };
  f.projection.snapshot(database.id, [schema, row("one", null, { files: [{ id: "attachment", name: "notes.txt" }] })]);
  await f.pinAndWait();
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(f.queue.getSnapshot().pages.get(database.id)?.copy).toMatchObject({
    readiness: { status: "incomplete" },
    updatedAt: null,
  });
  const bytes = Buffer.from("notes");
  f.wire.chunk = async () => ({ bytes, restart: false });
  f.wire.manifest = async ({ pageId }) => (pageId === database.id ? [{ id: "attachment", hash: hash(bytes), size: bytes.length, reason: null }] : []);
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(f.queue.getStatuses().get(database.id)).toBe("ready");
  const [source] = await f.stored();
  expect(f.queue.getSnapshot().pages.get(database.id)?.copy).toMatchObject({
    readiness: { status: "ready" },
    updatedAt: now + refreshAfter,
    used: source!.bytes + bytes.length,
  });
  expect(await f.queue.readAsset(database.id, "attachment")).toBeTruthy();
  expect(await f.queue.readAsset("one", "attachment")).toBeNull();
  await f.db.unfollow(selection);
  const invalidated = f.queue.getSnapshot();
  expect(invalidated.pages.get(database.id)?.copy.readiness.status).toBe("incomplete");
  expect(invalidated.pages.has("one")).toBe(false);
  expect(invalidated.account.ready).toBe(0);
});

it.each(["denied", "grants_changed", "projection_unavailable"])(
  "fences an already published source on %s and recovers with a fresh snapshot",
  async (failure) => {
    const f = await setup();
    await f.pinAndWait();
    f.transport.page.mockRejectedValueOnce(
      new ConnectionError(
        "api_error",
        failure === "denied"
          ? { status: 403 }
          : { status: 409, serverCode: "database_projection_reset", reason: failure === "grants_changed" ? "grants_changed" : "projection_unavailable" },
      ),
    );
    f.tick(refreshAfter);
    await f.queue.settled();
    expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
    if (failure === "projection_unavailable") {
      expect(f.queue.getSnapshot().pages.get("row-0")).toMatchObject({ selected: false, readiness: { status: "incomplete" } });
    } else expect(f.queue.getSnapshot().catalog.has("row-0")).toBe(false);
    expect((await f.stored())[0]?.position).toBeNull();
    if (failure !== "projection_unavailable") expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
    f.transport.page.mockClear();
    f.tick(1001);
    await f.queue.settled();
    expect(f.transport.page.mock.calls[0]?.[1]).toBe("projection");
    expect(f.queue.getSnapshot().account.ready).toBe(2);
  },
);

it("respects the selection cap without borrowing an editor slot", async () => {
  const f = await setup();
  for (let i = 0; i < 16; i++) await f.db.follow({ databaseId: "other-" + i });
  await f.pinAndWait();
  expect(f.transport.session).not.toHaveBeenCalled();
  expect(await f.stored()).toHaveLength(16);
  expect(f.queue.getSnapshot().pages.get(database.id)?.readiness).toEqual({ status: "incomplete", reason: "storage" });
});

it("blocks a transport retry inside the native registration commit window", async () => {
  const open = vi.spyOn(nodeSql, "open");
  const f = await setup();
  const writer = await open.mock.results[0]!.value;
  const exec = writer.exec;
  const retry = vi.fn();
  let fenced = false;
  f.transport.page.mockImplementationOnce(async (...args) => {
    const guard = args[6]!;
    await guard();
    const acknowledge = vi.spyOn(writer, "exec").mockImplementation(async (sql) => {
      await exec(sql);
      if (sql !== "COMMIT" || !f.replica.isCommitting(new Set(["database_selections"]))) return;
      acknowledge.mockRestore();
      try {
        guard.checkAtDispatch!();
        retry();
      } catch (error) {
        fenced = error instanceof DownloadFenced;
      }
    });
    await f.db.follow(selection);
    await f.queue.pin(pin, false);
    return f.projection.transport.page(...args);
  });
  await f.pinAndWait();
  expect(fenced).toBe(true);
  expect(retry).not.toHaveBeenCalled();
  expect(f.transport.page).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("rechecks a concurrent foreground source's growth under the writer lock", async () => {
  const f = await setup();
  const other = { databaseId: "other" };
  await catalog(f.replica, [space(), database, { ...page(other.databaseId), kind: "database" }], "2");
  const foreground = fakeProjection([]);
  foreground.generation(generation);
  foreground.snapshot(other.databaseId, [{ type: "schema", ...other, properties: [], role: "full" }, row("big", null, { notes: "y".repeat(9000) })]);
  const db = new DatabaseReplica(f.replica, { ...foreground.transport, session: async () => "session" });
  await db.follow(other);
  await f.queue.settings({ budget: 10_000 });
  const fetch = f.adapter.fetch;
  f.adapter.fetch = async (input) => {
    const result = await fetch(input);
    await db.refresh(other);
    return result;
  };
  await f.pinAndWait();
  expect(f.queue.getSnapshot().paused).toBe("budget");
  expect(await f.replica.read("SELECT database_id FROM database_selections")).toEqual([{ database_id: "other" }]);
  expect(f.calls.bodies).toEqual([]);
});

it("keeps a pin read-only through guarded view revision dispatch", async () => {
  const f = await setup();
  const observed: string[] = [];
  const source = new DatabaseReplica(f.replica, {
    ...f.transport,
    supportsViews: () => true,
    async viewRevisions(_, __, ___, guard) {
      await guard!();
      guard!.checkAtDispatch!();
      observed.push("view");
      throw new ConnectionError("offline");
    },
  });
  f.wire.bodies = new Map(f.wire.bodies).set("database", source.downloadAdapter());
  await f.pinAndWait();
  expect(observed).toContain("view");
  expect(f.queue.getSnapshot().account.ready).toBe(2);
  expect(await f.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("retains verified rows through an interrupted checkpoint replacement without expanding the old source", async () => {
  const root = directory();
  const f = await setup(root);
  await f.pinAndWait();
  const prior = await f.queue.readDocument("row-0");
  const pinnedBytes = f.queue.getSnapshot().pinnedBytes;
  expect(prior).toBeTruthy();
  f.transport.page.mockRejectedValueOnce(
    new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "projection_unavailable" }),
  );
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("row-0")?.selected).not.toBe(true);
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(f.queue.getSnapshot()).toMatchObject({ pinnedBytes, account: { used: pinnedBytes, ready: 0 } });
  expect(await f.queue.readDocument("row-0")).toEqual(prior);
  await f.close();

  const reopened = await setup(root, true);
  reopened.network("offline");
  await reopened.queue.settled();
  expect(await reopened.queue.readDocument("row-0")).toEqual(prior);
  reopened.projection.snapshot(database.id, [...dataset(1, 5), row("new", "row-0", {})]);
  reopened.projection.fault((mode, offset) => {
    if (mode === "projection" && offset) throw new ConnectionError("offline");
  });
  reopened.network("online");
  reopened.tick(refreshAfter + 1001);
  await reopened.queue.settled();
  expect(reopened.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(reopened.calls.bodies).toEqual([]);
  expect(await reopened.queue.readDocument("row-0")).toEqual(prior);
  reopened.projection.fault();
  reopened.tick(2001);
  await reopened.queue.settled();
  expect(reopened.calls.bodies).toEqual(["new"]);
  expect(reopened.queue.getSnapshot().account.ready).toBe(3);
  expect(await reopened.queue.readDocument("row-0")).toEqual(prior);
});

const fileSchema = { type: "schema" as const, ...selection, properties: [property("files", "file")], role: "full" as const };
const fileRow = (id: string, after: string | null, file?: string) => row(id, after, { files: file ? [{ id: file, name: "notes.txt" }] : [] });
const notes = Buffer.from("notes");
const original = (id: string) => ({ id, hash: hash(notes), size: notes.length, reason: null });

async function pinFiles() {
  const f = await setup();
  f.projection.snapshot(database.id, [fileSchema, fileRow("one", null, "attachment")]);
  const chunk = vi.fn(async () => ({ bytes: notes, restart: false }));
  f.wire.chunk = chunk;
  f.wire.manifest = async ({ pageId }) => (pageId === database.id ? [original("attachment")] : []);
  await f.pinAndWait();
  const path = await f.queue.readAsset(database.id, "attachment");
  expect(path).toBeTruthy();
  f.transport.page.mockClear();
  return { ...f, chunk, path };
}

it.each(["foreground", "queue"])("requires a fresh manifest after %s denial, keeping an independent grant on the same bytes", async (entry) => {
  const f = await pinFiles();
  await catalog(f.replica, [space(), database, page("other")], "2");
  f.wire.manifest = async ({ pageId }) => (pageId === "other" ? [original("independent")] : []);
  await f.queue.pin({ kind: "page", id: "other" }, true);
  await f.queue.settled();
  expect(await f.queue.readAsset("other", "independent")).toBe(f.path);
  f.transport.page.mockRejectedValueOnce(new ConnectionError("api_error", { status: 403 }));
  if (entry === "foreground") {
    f.network("offline");
    expect(await f.db.refresh(selection)).toBe("unavailable");
  } else f.tick(refreshAfter);
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
  expect(await f.queue.readAsset("other", "independent")).toBe(f.path);
  f.network("offline");
  expect(await f.db.refresh(selection)).toBe("current");
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
  const manifest = vi
    .fn()
    .mockRejectedValueOnce(new ConnectionError("offline"))
    .mockResolvedValue([original("attachment")]);
  f.wire.manifest = async ({ pageId }) => (pageId === database.id ? manifest() : []);
  f.network("online");
  await f.queue.settled();
  expect(f.queue.getStatuses().get(database.id)).not.toBe("ready");
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
  f.tick(1001);
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "attachment")).toBe(f.path);
  expect(f.queue.getStatuses().get(database.id)).toBe("ready");
  expect(f.chunk).toHaveBeenCalledOnce();
});

it("keeps the source manifest across denied linked and row selectors and a superseded source refusal", async () => {
  const f = await pinFiles();
  f.network("offline");
  for (const scope of [
    { ...selection, owner: { pageId: "host", blockId: "block" } },
    { ...selection, rowId: "one" },
  ]) {
    await f.db.follow(scope);
    f.transport.page.mockRejectedValueOnce(new ConnectionError("api_error", { status: 404 }));
    expect(await f.db.refresh(scope)).toBe("unavailable");
    expect(await f.queue.readAsset(database.id, "attachment")).toBe(f.path);
  }
  await f.db.refresh(selection);
  const newer = new DatabaseReplica(f.replica, { ...f.projection.transport, session: async () => "session" });
  f.transport.page.mockImplementationOnce(async () => {
    f.projection.nextFrames([fileRow("two", "one")]);
    expect(await newer.refresh(selection)).toBe("current");
    throw new ConnectionError("api_error", { status: 410 });
  });
  await f.db.refresh(selection);
  expect(await f.stored()).toContainEqual(expect.objectContaining({ position: expect.stringContaining(":2:") }));
  expect(await f.queue.readAsset(database.id, "attachment")).toBe(f.path);
});

it("fences an in-flight database manifest when a foreground denial commits", async () => {
  const f = await pinFiles();
  f.wire.manifest = async () => {
    f.transport.page.mockRejectedValueOnce(new ConnectionError("api_error", { status: 404 }));
    await f.db.refresh(selection);
    f.transport.page.mockRejectedValue(new ConnectionError("offline"));
    return [original("attachment"), original("late")];
  };
  await f.queue.retry(database.id);
  await f.queue.settled();
  expect(await f.replica.read("SELECT asset_id, grant_pending FROM download_assets")).toEqual([{ asset_id: "attachment", grant_pending: 1 }]);
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
});

it("reconciles changed and unchanged Files cells locally, charges growth and waits for manifest coverage", async () => {
  const f = await pinFiles();
  const metadata = async () => {
    const [page] = await f.replica.read<{ version: string; required_assets: string; bytes: number }>(
      "SELECT version, required_assets, bytes FROM download_pages WHERE page_id = ?",
      [database.id],
    );
    const [stored] = await f.stored();
    expect(page).toMatchObject({ version: "source:" + stored!.position, bytes: stored!.bytes });
    return JSON.parse(page!.required_assets).sort();
  };
  f.projection.nextFrames([fileRow("two", "one", "second")]);
  await f.db.refresh(selection);
  await f.queue.settled();
  expect(await metadata()).toEqual(["attachment", "second"]);
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(f.transport.page).toHaveBeenCalledOnce();
  f.wire.manifest = async () => [original("second")];
  f.projection.nextFrames([fileRow("one", null)]);
  await f.db.refresh(selection);
  await f.queue.settled();
  expect(await metadata()).toEqual(["second"]);
  expect(f.transport.page).toHaveBeenCalledTimes(2);
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
  expect(await f.queue.readAsset(database.id, "second")).toBeTruthy();
  const used = (await f.stored())[0]!.bytes + 4 + notes.length;
  expect(f.queue.getSnapshot()).toMatchObject({ account: { used, ready: 3 }, pinnedBytes: used });
});

it("retains the old copy through a foreground checkpoint reset only while access still holds", async () => {
  const f = await pinFiles();
  f.network("offline");
  f.transport.page
    .mockRejectedValueOnce(new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "projection_unavailable" }))
    .mockRejectedValueOnce(new ConnectionError("offline"));
  await expect(f.db.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "attachment")).toBe(f.path);
  expect(await f.queue.readDocument("one")).toBeTruthy();
  expect(f.queue.getSnapshot().account.ready).toBe(0);
  f.transport.page.mockRejectedValueOnce(new ConnectionError("api_error", { status: 404 }));
  expect(await f.db.refresh(selection)).toBe("unavailable");
  await f.queue.settled();
  expect(await f.queue.readAsset(database.id, "attachment")).toBeNull();
  expect(await f.queue.readDocument("one")).toBeNull();
});

it("retires a projection-only row omitted by a fresh foreground replacement after an offline failure", async () => {
  const root = directory();
  const f = await setup(root);
  const rowId = "row-0";
  await f.pinAndWait();
  const prior = await f.queue.readDocument(rowId);
  expect(prior).toBeTruthy();
  expect(f.queue.getSnapshot().catalog.get(rowId)?.retentionOnly).toBe(1);

  f.network("offline");
  f.transport.page
    .mockRejectedValueOnce(new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "projection_unavailable" }))
    .mockRejectedValueOnce(new ConnectionError("offline"));
  await expect(f.db.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  await f.queue.settled();
  expect(await f.queue.readDocument(rowId)).toEqual(prior);
  expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
  expect(f.queue.getSnapshot().catalog.has(rowId)).toBe(true);

  f.projection.snapshot(database.id, dataset(0, 5));
  f.projection.next([]);
  f.transport.page.mockClear();
  const calls = structuredClone(f.calls);
  const published: boolean[] = [];
  const detach = f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "database_frames")) {
      published.push(f.queue.getSnapshot().catalog.has(rowId) || f.queue.getStatuses().has(rowId));
    }
  });
  try {
    expect(await f.db.refresh(selection)).toBe("current");
  } finally {
    detach();
  }
  await f.queue.settled();
  expect(published).toEqual([false]);
  expect(f.queue.getSnapshot().catalog.has(rowId) || f.queue.getStatuses().has(rowId)).toBe(false);
  expect(await f.replica.read("SELECT subject FROM database_frames WHERE subject = ?", [rowId])).toEqual([]);
  expect(await f.replica.read("SELECT page_id FROM download_pages WHERE page_id = ?", [rowId])).toEqual([]);
  expect(await f.queue.readDocument(rowId)).toBeNull();
  expect(f.queue.getSnapshot().error).toBeUndefined();
  expect(f.calls).toEqual(calls);
  expect(f.transport.page.mock.calls.map(([scope, mode]) => [scope, mode])).toEqual([
    [selection, "projection"],
    [selection, "projection"],
  ]);
  await f.close();

  const reopened = await setup(root, true);
  reopened.network("offline");
  await reopened.queue.settled();
  expect(reopened.queue.getSnapshot().catalog.has(rowId)).toBe(false);
  expect(reopened.queue.getStatuses().has(rowId)).toBe(false);
  expect(await reopened.queue.readDocument(rowId)).toBeNull();
  expect(reopened.transport.page).not.toHaveBeenCalled();

  reopened.projection.nextFrames([row(rowId, null, {})], 3);
  expect(await reopened.db.refresh(selection)).toBe("current");
  reopened.network("online");
  await reopened.queue.settled();
  expect(reopened.calls.bodies).toEqual([rowId]);
  expect(reopened.queue.getStatuses().get(rowId)).toBe("ready");
  expect(await reopened.queue.readDocument(rowId)).toBeTruthy();
});

it("remembers that a downloaded database outgrew the limit, so that its page can say so without asking", async () => {
  const f = await setup();
  await f.pinAndWait();
  const kept = await f.stored();
  expect(await f.replica.read("SELECT stopped FROM database_copy_state")).toEqual([{ stopped: null }]);
  f.projection.fault(() => {
    throw new ConnectionError("api_error", { status: 413, serverCode: "database_projection_too_large" });
  });
  const input = { pageId: database.id, generation, signal: new AbortController().signal, beforeSend: async () => undefined };
  await expect(f.adapter.fetch(input)).rejects.toMatchObject({ details: { status: 413 } });
  expect(await f.stored()).toEqual(kept);
  expect(await f.replica.read("SELECT stopped FROM database_copy_state")).toEqual([{ stopped: "too_large" }]);
});
