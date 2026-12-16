import { ConnectionError } from "../../src/connection/errors";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { freeSpaceFloor, noRetry } from "../../src/downloads/model";
import { bodyBeforeSend, DownloadFailure, downloadWire, type BodyDownloader, type BodyRequest } from "../../src/downloads/wire";
import type { WriteTransaction } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { applyChanges, readFrames } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { cacheCopy, catalog, content, fixture, generation, hash, identity, now, page, space } from "./fixtures";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
function directory() {
  const root = makeTestTempDir("nibloft-adapters-");
  cleanup.push(() => removeTestTempDir(root));
  return root;
}
async function open(root = directory(), accountId = identity.accountId) {
  const f = await fixture(root, { accountId });
  cleanup.push(f.close);
  return f;
}
const pin = (id: string) => ({ kind: "page" as const, id });
const workspace = { kind: "space" as const, id: "w" };
const board = { ...page("board"), pageType: "whiteboard" as const };
const file = { ...page("file"), pageType: "file" as const };
const book = { ...page("book"), pageType: "notebook" as const };
const db = { ...page("db"), kind: "database" as const };
const fileAdapter = downloadWire(
  {
    pinAccount: async () => {
      throw new Error("unexpected connection");
    },
  },
  { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId },
).bodies.get("file")!;
type Fixture = Awaited<ReturnType<typeof open>>;
function register(f: Fixture, ...adapters: BodyDownloader[]) {
  const bodies = new Map(f.wire.bodies);
  for (const adapter of adapters) bodies.set(adapter.kind, adapter);
  f.wire.bodies = bodies;
  f.queue.wake();
}

it("keeps a legacy PDF original readable without certifying a complete File body", async () => {
  const f = await open();
  register(f, fileAdapter);
  await catalog(f.replica, [space(), file]);
  const failed = vi.fn();
  const pane = f.queue.openReader("file", failed);
  pane.load();
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  expect(await f.queue.readAsset("file", "wrong")).toBeNull();
  expect(failed).not.toHaveBeenCalled();
  expect(f.queue.getSnapshot().pages.get("file")).toMatchObject({ selected: false, readiness: { status: "incomplete", reason: "body_unavailable" } });
});

it("recovers a pre-upgrade space pin only when adapters arrive, even after an offline restart", async () => {
  const root = directory();
  const old = await new ReplicaManager(
    nodeSql,
    nodeFiles(root),
    replicaMigrations.slice(
      0,
      replicaMigrations.findIndex((m) => m.id === 502),
    ),
  ).open(identity);
  try {
    await catalog(old, [space(), board, book, db]);
    await old.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('space','w')");
      for (const [id, kind] of [
        ["board", "whiteboard"],
        ["book", "notebook"],
        ["db", "database"],
      ] as const)
        yield* tx.run(
          { table: "download_pages" },
          `INSERT INTO download_pages(page_id,kind,generation,manifest,checked_at,attempts,retry_at,reason)
          VALUES (?,?,?,1,?,1,?,'body_unavailable')`,
          [id, kind, generation, now, noRetry],
        );
    });
  } finally {
    await old.close();
  }
  const upgraded = await fixture(root);
  try {
    upgraded.network("offline");
    await upgraded.queue.settled();
    expect(upgraded.queue.getSnapshot().account).toMatchObject({ pages: 3, ready: 0 });
    upgraded.network("wifi");
    upgraded.tick(86400000);
    await upgraded.queue.settled();
    expect(await upgraded.replica.read("SELECT attempts, retry_at FROM download_pages")).toEqual(Array(3).fill({ attempts: 1, retry_at: noRetry }));
  } finally {
    await upgraded.close();
  }
  const f = await open(root);
  f.network("offline");
  await f.queue.settled();
  const adapter = f.wire.bodies.get("document")!;
  register(f, ...(["whiteboard", "notebook", "database"] as const).map((kind) => ({ ...adapter, kind })));
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  f.network("wifi");
  f.tick(86400000);
  await f.queue.settled();
  expect(f.calls.bodies.sort()).toEqual(["board", "book", "db"]);
  // The stub supplies a BLOB but no readable database projection.
  expect(f.queue.getSnapshot().account.ready).toBe(2);
  expect(f.queue.getStatuses().get("db")).toBe("incomplete");
});

function staged() {
  let version = "v1";
  let cost = 16;
  const publish = vi.fn<() => void>();
  const fetch = vi.fn(async ({ pageId }: BodyRequest) => {
    const revision = version;
    return {
      version: revision,
      bytes: Uint8Array.of(1, 2),
      dependencies: [] as string[],
      requiredAssets: [] as string[],
      stage: {
        bytes: cost,
        *publish(tx: WriteTransaction) {
          yield* tx.run({ table: "surface_ink_heads", key: pageId }, "INSERT OR REPLACE INTO surface_ink_heads(page_id,manifest) VALUES (?,?)", [
            pageId,
            revision,
          ]);
          publish();
        },
      },
    };
  });
  const adapter: BodyDownloader = { kind: "whiteboard", fetch, verify: () => true, bytes: (body) => body.bytes.byteLength };
  return {
    adapter,
    fetch,
    publish,
    update: (value: string, bytes = 16) => {
      version = value;
      cost = bytes;
    },
  };
}
const heads = (f: Fixture) => f.replica.read("SELECT page_id,manifest FROM surface_ink_heads ORDER BY page_id");
const stored = (f: Fixture) => f.replica.read("SELECT page_id, version, bytes, reason FROM download_pages ORDER BY page_id");

it("isolates simultaneous staged Loads of the same page across a session change and a watermark-only update", async () => {
  const root = directory();
  const first = await open(root);
  const second = await open(root, "other-user");
  const release = Promise.withResolvers<void>();
  const begin = async (f: Fixture, revision: string) => {
    const a = staged();
    a.update(revision);
    const fetching = Promise.withResolvers<void>();
    register(f, {
      ...a.adapter,
      async fetch(input) {
        const result = await a.fetch(input);
        fetching.resolve();
        await release.promise;
        return result;
      },
    });
    await catalog(f.replica, [space(), board]);
    const pane = f.queue.openReader("board");
    pane.load();
    await fetching.promise;
    return { a, pane };
  };
  const left = await begin(first, "old");
  const right = await begin(second, "other");
  try {
    for (const f of [first, second]) {
      const frames = await f.replica.readSnapshot(readFrames);
      await applyChanges(
        f.replica,
        f === first ? "replacement" : "session",
        frames,
        {
          changes: [],
          watermark: { incarnation: generation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) },
          cursor: { stream: "catalog", generation, position: "done" },
        },
        now,
      );
    }
  } finally {
    release.resolve();
  }
  await Promise.all([first.queue.settled(), second.queue.settled()]);
  expect(left.a.publish).not.toHaveBeenCalled();
  expect(await heads(first)).toEqual([]);
  expect(await stored(first)).toEqual([]);
  expect(right.a.fetch).toHaveBeenCalledOnce();
  expect(await heads(second)).toEqual([{ page_id: "board", manifest: "other" }]);
  left.a.update("fresh");
  left.pane.load();
  await first.queue.settled();
  expect(await heads(first)).toEqual([{ page_id: "board", manifest: "fresh" }]);
  expect(await heads(second)).toEqual([{ page_id: "board", manifest: "other" }]);
});

it("repairs a new individual pin on registration and refreshes the body and its version only while pinned", async () => {
  const root = directory();
  const first = await fixture(root);
  const a = staged();
  try {
    await catalog(first.replica, [space(), board]);
    await first.queue.pin(pin("board"), true);
    await first.queue.settled();
    expect(await first.replica.read("SELECT version,manifest,retry_at,reason,missing_adapter FROM download_pages")).toEqual([
      { version: null, manifest: 1, retry_at: noRetry, reason: "body_unavailable", missing_adapter: 1 },
    ]);
    register(first, a.adapter);
    await first.queue.settled();
    expect(first.queue.getSnapshot().account).toEqual({ ready: 1, pages: 1, total: 18, used: 18 });
    expect(first.queue.getSnapshot().pinnedBytes).toBe(18);
    first.tick(299999);
    await first.queue.settled();
    expect(a.fetch).toHaveBeenCalledOnce();
    a.update("v2", 22);
    first.tick(1);
    await first.queue.settled();
    expect(a.fetch).toHaveBeenCalledTimes(2);
    expect(a.fetch.mock.calls[1]![0]).toMatchObject({ previousVersion: "v1", previous: Uint8Array.of(1, 2) });
    expect(first.queue.getSnapshot().account.used).toBe(24);
    expect(first.calls.changes).toEqual([]);
  } finally {
    await first.close();
  }
  const f = await open(root);
  f.network("offline");
  register(f, a.adapter);
  await f.queue.settled();
  expect(await heads(f)).toEqual([{ page_id: "board", manifest: "v2" }]);
  expect(await stored(f)).toEqual([{ page_id: "board", version: "v2", bytes: 24, reason: null }]);
  expect(f.queue.getSnapshot().account).toMatchObject({ ready: 1, used: 24 });
  const reader = f.queue.openReader("board");
  await f.queue.pin(pin("board"), false);
  f.network("wifi");
  f.tick(86400000);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledTimes(2);
  expect(f.calls.manifests).toEqual([]);
  reader.close();
  await f.queue.settled();
  expect(await stored(f)).toEqual([]);
});

it("does not mistake an adapter refusal for missing support across restarts", async () => {
  const root = directory();
  const first = await fixture(root);
  const a = staged();
  a.fetch.mockRejectedValueOnce(new DownloadFailure("body_unavailable", true));
  try {
    await catalog(first.replica, [space(), board]);
    await first.queue.pin(pin("board"), true);
    await first.queue.settled();
    register(first, a.adapter);
    await first.queue.settled();
    expect(await first.replica.read("SELECT missing_adapter,attempts,retry_at FROM download_pages")).toEqual([
      { missing_adapter: 0, attempts: 1, retry_at: noRetry },
    ]);
  } finally {
    await first.close();
  }
  const f = await open(root);
  register(f, a.adapter);
  f.tick(86400000);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledOnce();
  expect(await heads(f)).toEqual([]);
  expect(f.queue.getSnapshot().pages.get("board")?.readiness).toEqual({ status: "incomplete", reason: "body_unavailable" });
});

it("selects only explicit Load, retains the copy for another pane and never polls it", async () => {
  const f = await open();
  const a = staged();
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  const first = f.queue.openReader("board");
  const second = f.queue.openReader("board");
  await f.queue.recordOpen("board");
  await f.queue.settled();
  expect(a.fetch).not.toHaveBeenCalled();
  first.load();
  await f.queue.settled();
  first.close();
  f.tick(86400000);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("board")).toMatchObject({ selected: false, used: 18, readiness: { status: "ready" } });
  expect(a.fetch).toHaveBeenCalledOnce();
  second.close();
  await f.queue.settled();
  expect(await stored(f)).toEqual([]);
});

it.each(["budget", "free_space"] as const)("reserves staged data before publication under %s pressure", async (reason) => {
  const f = await open();
  const a = staged();
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  if (reason === "budget") await f.queue.settings({ wifiOnly: true, budget: 1 });
  else f.disk(freeSpaceFloor + 5);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  expect(a.publish).not.toHaveBeenCalled();
  expect(await heads(f)).toEqual([]);
  expect(await stored(f)).toEqual([{ page_id: "board", version: null, bytes: 0, reason }]);
  expect(f.queue.getSnapshot().pinnedBytes).toBe(18);
  expect(f.queue.getSnapshot().account.used).toBe(0);
  f.disk(freeSpaceFloor + 18);
  await f.queue.settings({ wifiOnly: true, budget: 18 });
  f.tick(1001);
  await f.queue.settled();
  expect(a.publish).toHaveBeenCalledOnce();
  expect(f.queue.getSnapshot().account.used).toBe(18);
});

const otherBoard = { ...board, id: "other" };

it.each(["commit", "rollback", "cancel"] as const)("rechecks capacity for a concurrent Load after a staged %s", async (outcome) => {
  const f = await open();
  const a = staged();
  a.update("v1", 12);
  await catalog(f.replica, [space(), board, otherBoard, page("cache")]);
  await f.queue.settings({ wifiOnly: true, budget: outcome === "commit" ? 28 : 16 });
  await cacheCopy(f, "cache");
  const failed = vi.fn();
  const first = f.queue.openReader("board", failed);
  const secondFailed = vi.fn();
  const second = f.queue.openReader("other", secondFailed);
  const fetching = Promise.withResolvers<void>();
  const publishing = Promise.withResolvers<void>();
  register(f, {
    ...a.adapter,
    async fetch(input) {
      if (input.pageId === "board") await fetching.promise;
      else {
        fetching.resolve();
        await publishing.promise;
      }
      return a.fetch(input);
    },
  });
  // Release the second response while the first writer owns the transaction.
  a.publish.mockImplementationOnce(() => {
    publishing.resolve();
    if (outcome === "cancel") first.close();
    if (outcome === "rollback") throw new Error("rejected base");
  });
  first.load();
  second.load();
  await f.queue.settled();
  expect(secondFailed).not.toHaveBeenCalled();
  expect(f.queue.getStatuses().get("other")).toBe("ready");
  expect(await heads(f)).toEqual([...(outcome === "commit" ? [{ page_id: "board", manifest: "v1" }] : []), { page_id: "other", manifest: "v1" }]);
  if (outcome === "commit") {
    expect(failed).not.toHaveBeenCalled();
    expect(await f.queue.readDocument("cache")).toBeNull();
    expect(f.queue.getSnapshot().account.used).toBe(28);
  } else {
    if (outcome === "rollback") expect(failed).toHaveBeenCalledWith("network");
    expect(await f.queue.readDocument("cache")).toBeTruthy();
    expect(f.queue.getSnapshot().account.used).toBe(16);
  }
});

it("lets an independent Document pin finish while a staged pin repeatedly rolls back", async () => {
  const f = await open();
  const a = staged();
  a.update("v1", 12);
  const publishing = Promise.withResolvers<void>();
  const document = f.wire.bodies.get("document")!;
  register(f, a.adapter, {
    ...document,
    async fetch(input) {
      await publishing.promise;
      return document.fetch(input);
    },
  });
  a.publish.mockImplementation(() => {
    publishing.resolve();
    throw new Error("recoverable publication failure");
  });
  await catalog(f.replica, [space(), board, page("doc")]);
  await f.queue.settings({ wifiOnly: true, budget: 14 });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  expect(await f.queue.readDocument("doc")).toMatchObject({ version: "1" });
  // Keep the new attempts small enough to reach publication alongside the Document.
  a.update("v2", 10);
  for (let attempt = 2; attempt <= 12; attempt++) {
    f.tick(300001);
    await f.queue.settled();
    expect(a.publish).toHaveBeenCalledTimes(attempt);
    expect(f.queue.getSnapshot().account).toMatchObject({ used: 2, ready: 1 });
  }
  expect(f.calls.bodies).toEqual(["doc"]);
  expect(await heads(f)).toEqual([]);
});

it("fences both the publishing and waiting workers when the byte limit changes", async () => {
  const f = await open();
  const a = staged();
  a.update("v1", 12);
  register(f, a.adapter);
  await catalog(f.replica, [space(), board, otherBoard]);
  await f.queue.settings({ wifiOnly: true, budget: 28 });
  let changed: Promise<void> | undefined;
  a.publish.mockImplementationOnce(() => {
    // Cancel outside the SQL callback, before the guarded COMMIT.
    changed = Promise.resolve().then(() => f.queue.settings({ wifiOnly: true, budget: 14 }));
  });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  await changed;
  await f.queue.settled();
  expect(f.queue.getSnapshot()).toMatchObject({ budget: 14, paused: "budget", account: { used: 14, ready: 1 } });
  expect(await heads(f)).toHaveLength(1);
  await f.queue.settings({ wifiOnly: true, budget: 28 });
  await f.queue.settled();
  expect(f.queue.getSnapshot().account).toMatchObject({ used: 28, ready: 2 });
  expect(await heads(f)).toHaveLength(2);
});

it.each(["exact", "over", "rollback", "floor"] as const)("charges staged replacement growth after a shrink (%s)", async (outcome) => {
  const f = await open();
  const a = staged();
  a.update("v1", 12);
  register(f, a.adapter);
  await catalog(f.replica, [space(), board, otherBoard]);
  await f.queue.settings({ wifiOnly: true, budget: 28 });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.used).toBe(28);

  const releaseGrowth = Promise.withResolvers<void>();
  const detach = f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table, key }) => table === "surface_ink_heads" && key === "board")) releaseGrowth.resolve();
  });
  if (outcome === "rollback")
    a.publish.mockImplementationOnce(() => {
      releaseGrowth.resolve();
      throw new Error("rejected shrink");
    });
  if (outcome === "floor") f.disk(freeSpaceFloor + 23);
  a.update("v2", 2);
  a.adapter.fetch = async (input) => {
    const body = await a.fetch(input);
    if (input.pageId === "other") {
      await releaseGrowth.promise;
      body.stage.bytes = outcome === "over" ? 23 : 22;
    }
    return body;
  };
  f.tick(300001);
  await f.queue.settled();
  detach();
  expect(await stored(f)).toEqual([
    outcome === "rollback" ? { page_id: "board", version: "v1", bytes: 14, reason: "network" } : { page_id: "board", version: "v2", bytes: 4, reason: null },
    outcome === "exact"
      ? { page_id: "other", version: "v2", bytes: 24, reason: null }
      : { page_id: "other", version: "v1", bytes: 14, reason: outcome === "floor" ? "free_space" : "budget" },
  ]);
  expect(await heads(f)).toEqual([
    { page_id: "board", manifest: outcome === "rollback" ? "v1" : "v2" },
    { page_id: "other", manifest: outcome === "exact" ? "v2" : "v1" },
  ]);
  expect(f.queue.getSnapshot().account.used).toBe(outcome === "over" || outcome === "floor" ? 18 : 28);
});

it.each([6, 7])("shares the committed replacement budget with Document and asset workers (%i bytes)", async (size) => {
  const f = await open();
  const a = staged();
  a.update("v1", 12);
  register(f, a.adapter);
  const shared = Buffer.alloc(8, 1);
  const extra = Buffer.alloc(size, 2);
  const chunks: string[] = [];
  f.wire.manifest = async ({ pageId }) =>
    pageId === "doc" || pageId === "alias" ? [{ id: "shared", hash: hash(shared), size: shared.length, reason: null }] : [];
  f.wire.chunk = async (_input, asset) => {
    chunks.push(asset.id);
    return { bytes: asset.id === "shared" ? shared : extra, restart: false };
  };
  await catalog(f.replica, [space(), board, page("doc"), page("alias"), page("asset")]);
  await f.queue.settings({ wifiOnly: true, budget: 28 });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().account).toMatchObject({ used: 28, ready: 4 });
  const original = await f.queue.readAsset("doc", "shared");
  expect(original).toBeTruthy();

  // Make a Document replacement, an asset and a staged refresh due together.
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET wanted_version='2' WHERE page_id='doc'");
    yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id,asset_id,hash,size) VALUES ('asset','extra',?,?)", [hash(extra), size]);
  });
  const publishing = Promise.withResolvers<void>();
  a.update("v2", 2);
  a.publish.mockImplementationOnce(publishing.resolve);
  const document = f.wire.bodies.get("document")!;
  document.fetch = async () => {
    await publishing.promise;
    return { bytes: new Uint8Array(6), version: "2", dependencies: [], requiredAssets: [] };
  };
  f.tick(300001);
  await f.queue.settled();
  expect(await f.queue.readDocument("doc")).toMatchObject({ version: "2" });
  expect(await f.queue.readAsset("alias", "shared")).toBe(original);
  expect(await f.queue.readAsset("doc", "shared")).toBe(original);
  expect(chunks).toEqual(size === 6 ? ["shared", "extra"] : ["shared"]);
  expect(f.queue.getSnapshot().account).toMatchObject(size === 6 ? { used: 28, ready: 4 } : { used: 22, ready: 3 });
  if (size === 7) expect(f.queue.getSnapshot().pages.get("asset")?.readiness).toEqual({ status: "incomplete", reason: "budget" });
});

it.each([-1, 0, 1.5, NaN, Number.MAX_SAFE_INTEGER])("rejects an invalid stage cost of %s", async (cost) => {
  const f = await open();
  const a = staged();
  a.update("bad", cost);
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  expect(a.publish).not.toHaveBeenCalled();
  expect(f.queue.getSnapshot().pages.get("board")?.readiness).toEqual({ status: "incomplete", reason: "integrity" });
});

it.each(["offline", "unpin", "signout", "close", "regrant"] as const)("discards the staged response after %s", async (action) => {
  const f = await open();
  const a = staged();
  const frames = [space(), board];
  await catalog(f.replica, frames);
  const pane = f.queue.openReader("board");
  const fetch = a.adapter.fetch;
  a.adapter.fetch = async (input) => {
    const body = await fetch(input);
    if (body.version === "v1") {
      if (action === "offline") f.network("offline");
      if (action === "unpin") await f.queue.pin(pin("board"), false);
      if (action === "signout") f.session(false);
      if (action === "close") pane.close();
      if (action === "regrant") {
        await catalog(f.replica, [space()], "2");
        a.update("v2");
        await catalog(f.replica, frames, "3");
      }
    }
    return body;
  };
  register(f, a.adapter);
  if (action === "close") pane.load();
  else await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledTimes(action === "regrant" ? 2 : 1);
  expect(a.publish).toHaveBeenCalledTimes(action === "regrant" ? 1 : 0);
  expect(await heads(f)).toEqual(action === "regrant" ? [{ page_id: "board", manifest: "v2" }] : []);
});

it.each(["publish", "commit", "cancel"] as const)("rolls back feature SQL and metadata together on %s and lets independent pages progress", async (failure) => {
  let intercept: (() => void) | undefined;
  const openDb = nodeSql.open;
  vi.spyOn(nodeSql, "open").mockImplementation(async (path) => {
    const db = await openDb(path);
    const commit = db.commitGuarded;
    db.commitGuarded = async (check) => {
      const hook = intercept;
      intercept = undefined;
      hook?.();
      await commit(check);
    };
    return db;
  });
  const f = await open();
  const a = staged();
  register(f, a.adapter);
  await catalog(f.replica, [space(), board, page("other")]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  a.update("v2");
  a.publish.mockImplementationOnce(() => {
    if (failure === "publish") throw new Error("rejected base");
    intercept = () => {
      if (failure === "cancel") f.network("offline");
      else throw new Error("failed COMMIT");
    };
  });
  f.setVersion("2");
  f.tick(300001);
  await f.queue.settled();
  expect(await heads(f)).toEqual([{ page_id: "board", manifest: "v1" }]);
  expect((await stored(f))[0]).toMatchObject({ version: "v1", bytes: 18, reason: failure === "cancel" ? null : "network" });
  if (failure !== "cancel") expect(await f.queue.readDocument("other")).toMatchObject({ version: "2" });
  f.network("wifi");
  f.tick(1001);
  await f.queue.settled();
  expect(await heads(f)).toEqual([{ page_id: "board", manifest: "v2" }]);
  expect(f.queue.getSnapshot().account.ready).toBe(2);
});

it("reuses the verified original when a real File body replaces the placeholder", async () => {
  const f = await open();
  register(f, fileAdapter);
  await catalog(f.replica, [space(), file]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  const original = await f.queue.readAsset("file", "file");
  expect(original).toBeTruthy();
  const before = f.queue.getSnapshot().account.used;
  expect(f.queue.getSnapshot().account.ready).toBe(0);
  await f.replica.write((tx) =>
    tx.run({ table: "file_ink_reads", key: "file" }, "INSERT INTO file_ink_reads VALUES ('file', ?, NULL, 'file', ?)", [generation, hash(content)]),
  );
  const a = staged();
  register(f, { ...a.adapter, kind: "file", fetch: async (input) => ({ ...(await a.fetch(input)), requiredAssets: ["file"] }) });
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBe(original);
  expect(f.calls.chunks).toHaveLength(3);
  expect(f.queue.getSnapshot().account).toMatchObject({ ready: 1, used: before + 18 });
  expect(a.fetch).toHaveBeenCalledOnce();
  f.tick(300001);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledTimes(2);
  expect(f.calls.chunks).toHaveLength(3);
  expect(f.queue.getSnapshot().account.used).toBe(before + 18);
});

it("checks each continuation and a retry at dispatch while an unpin COMMIT is durable but unacknowledged", async () => {
  const durable = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending = false;
  const openDb = nodeSql.open;
  vi.spyOn(nodeSql, "open").mockImplementation(async (path) => {
    const db = await openDb(path);
    const exec = db.exec;
    db.exec = async (sql) => {
      await exec(sql);
      if (sql === "COMMIT" && pending && f.replica.isCommitting(new Set(["download_pins"]))) {
        pending = false;
        durable.resolve();
        await release.promise;
      }
    };
    return db;
  });
  const f = await open();
  const a = staged();
  const sent: string[] = [];
  const lastCheck = vi.fn();
  const wraps = vi.fn();
  const attempts: string[] = [];
  let unpin: Promise<unknown> | undefined;
  a.adapter.fetch = async (input) => {
    for (const attempt of ["first", "continuation", "retry"]) {
      const feature = Object.assign(
        async () => {
          attempts.push(attempt);
          return async <T>(start: () => Promise<T>) => {
            wraps();
            if (attempt === "retry") {
              pending = true;
              unpin = f.replica.write((tx) => tx.run({ table: "download_pins" }, "DELETE FROM download_pins WHERE id='board'"));
              await durable.promise;
            }
            return start();
          };
        },
        { checkAtDispatch: lastCheck },
      );
      const beforeSend = bodyBeforeSend(input, feature)!;
      const dispatch = await beforeSend();
      const start = async () => {
        beforeSend.checkAtDispatch?.();
        sent.push(attempt);
      };
      try {
        if (typeof dispatch === "function") await dispatch(start);
        else await start();
      } finally {
        if (attempt === "retry") release.resolve();
      }
    }
    return a.fetch(input);
  };
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  await unpin;
  expect(attempts).toEqual(["first", "continuation", "retry"]);
  expect(lastCheck).toHaveBeenCalledTimes(3);
  expect(wraps).toHaveBeenCalledTimes(3);
  expect(sent).toEqual(["first", "continuation"]);
  expect(await heads(f)).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it("does not continue a moved space download or starve an independent pin", async () => {
  const f = await open();
  const a = staged();
  const frames = (workspaceId: string) => [space(), space("elsewhere"), { ...board, workspaceId }, page("other")];
  const send = vi.fn();
  a.adapter.fetch = async (input) => {
    await input.beforeSend?.();
    send();
    await catalog(f.replica, frames("elsewhere"), "2");
    await input.beforeSend?.();
    send();
    return a.fetch(input);
  };
  register(f, a.adapter);
  await catalog(f.replica, frames("w"));
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  expect(send).toHaveBeenCalledOnce();
  expect(await heads(f)).toEqual([]);
  expect(await f.queue.readDocument("other")).toMatchObject({ version: "1" });
});

it("guards the final SQLite commit after the last pane closes inside a publication", async () => {
  const f = await open();
  const a = staged();
  await catalog(f.replica, [space(), board]);
  const pane = f.queue.openReader("board");
  a.publish.mockImplementationOnce(pane.close);
  register(f, a.adapter);
  pane.load();
  await f.queue.settled();
  expect(a.publish).toHaveBeenCalledOnce();
  expect(await heads(f)).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it("cancels the guarded publication when unpin is waiting behind its writer", async () => {
  let unpin: Promise<void> | undefined;
  let cancel: (() => void) | undefined;
  const openDb = nodeSql.open;
  vi.spyOn(nodeSql, "open").mockImplementation(async (path) => {
    const db = await openDb(path);
    const commit = db.commitGuarded;
    db.commitGuarded = async (check) => {
      const hook = cancel;
      cancel = undefined;
      hook?.();
      await commit(check);
    };
    return db;
  });
  const f = await open();
  const a = staged();
  a.publish.mockImplementationOnce(() => {
    cancel = () => {
      unpin = f.queue.pin(pin("board"), false);
    };
  });
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  expect(unpin).toBeDefined();
  await unpin;
  await f.queue.settled();
  expect(await heads(f)).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it("never publishes a partial body and retains independent progress on a large result", async () => {
  const f = await open();
  const a = staged();
  register(f, { ...a.adapter, verify: () => false });
  await catalog(f.replica, [space(), board, page("other")]);
  await f.queue.settings({ wifiOnly: true, budget: 18 });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("board")?.readiness).toEqual({ status: "incomplete", reason: "integrity" });
  expect(await f.queue.readDocument("other")).toMatchObject({ version: "1" });
  register(f, a.adapter);
  f.tick(1001);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("board")?.readiness).toEqual({ status: "incomplete", reason: "budget" });
  expect(a.publish).not.toHaveBeenCalled();
  expect(await heads(f)).toEqual([]);
  expect(f.queue.getSnapshot().account.used).toBe(2);
});

it("honors a real 403 without issuing dependent requests or repairing it as a missing adapter", async () => {
  const f = await open();
  const a = staged();
  a.fetch.mockRejectedValue(new ConnectionError("forbidden", { status: 403, retryAfterMs: 60000 }));
  register(f, a.adapter);
  await catalog(f.replica, [space(), board]);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  register(f, a.adapter);
  f.tick(59999);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT reason,missing_adapter,retry_at FROM download_pages")).toEqual([
    { reason: "body_unavailable", missing_adapter: 0, retry_at: now + 60000 },
  ]);
  expect(f.calls.manifests).toEqual([]);
  expect(await heads(f)).toEqual([]);
});

it("discards a stale grant epoch even when the page itself stays pinned", async () => {
  const f = await open();
  const a = staged();
  register(f, {
    ...a.adapter,
    fetch: async (input) => {
      const body = await a.fetch(input);
      if (body.version === "v1") {
        await f.replica.write((tx) => tx.run({ table: "download_settings" }, "UPDATE download_settings SET grant_epoch=grant_epoch+1"));
        a.update("v2");
      }
      return body;
    },
  });
  await catalog(f.replica, [space(), board]);
  await f.queue.pin(pin("board"), true);
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledTimes(2);
  expect(a.publish).toHaveBeenCalledOnce();
  expect(await heads(f)).toEqual([{ page_id: "board", manifest: "v2" }]);
});

it("finishes an explicit File replacement against its new manifest and stays passive on reconnect", async () => {
  const f = await open();
  register(f, fileAdapter);
  await catalog(f.replica, [space(), file]);
  const failed = vi.fn();
  const pane = f.queue.openReader("file", failed);
  pane.load();
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  const next = Buffer.from("replacement");
  const digest = hash(next);
  const a = staged();
  register(f, {
    ...a.adapter,
    kind: "file",
    async fetch(input) {
      return {
        ...(await a.fetch(input)),
        requiredAssets: ["next"],
        stage: {
          bytes: 72,
          *publish(tx) {
            yield* tx.run({ table: "file_ink_reads", key: "file" }, "INSERT INTO file_ink_reads VALUES ('file', ?, NULL, 'next', ?)", [generation, digest]);
          },
        },
      };
    },
  });
  const manifest = vi.fn(async () => [{ id: "next", hash: digest, size: next.length, reason: null }]);
  f.wire.manifest = manifest;
  f.wire.chunk = async () => ({ bytes: next, restart: false });
  await f.queue.settled();
  expect(a.fetch).not.toHaveBeenCalled();
  expect(pane.load()).toBe(true);
  await f.queue.settled();
  expect(failed).not.toHaveBeenCalled();
  expect(await f.queue.readAsset("file", "next", digest)).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("file")).toMatchObject({ reader: "view", selected: false, readiness: { status: "ready" } });
  f.network("offline");
  f.tick(300001);
  f.network("wifi");
  await f.queue.settled();
  expect(a.fetch).toHaveBeenCalledOnce();
  expect(manifest).toHaveBeenCalledOnce();
  expect(f.queue.getSnapshot().pins).toEqual([]);
  pane.close();
});
