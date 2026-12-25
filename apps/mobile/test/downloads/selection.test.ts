import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { downloadWire } from "../../src/downloads/wire";
import { purgeReplicaDownloads } from "../../src/downloads/purge";
import { appendDocumentUpdate } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { finishFilePurges, markReset } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, fixture, generation, hash, identity, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
function directory() {
  const root = makeTestTempDir("nibloft-selection-");
  cleanup.push(() => removeTestTempDir(root));
  return root;
}
async function open(root = directory()) {
  const f = await fixture(root);
  cleanup.push(f.close);
  return f;
}
// A File body is a placeholder until its original verifies. A Document
// with an attachment already has a readable body before the first range.
async function openFile() {
  const f = await open();
  const wire = downloadWire(
    {
      pinAccount: async () => {
        throw new Error("unexpected connection");
      },
    },
    { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId },
  );
  f.wire.bodies = wire.bodies;
  await catalog(f.replica, [space(), { ...page("file"), pageType: "file" }]);
  return f;
}
const pin = (id: string) => ({ kind: "page" as const, id });
const noTransfers = { bodies: [], manifests: [], chunks: [], changes: [] };

it.each([0, 1])("upgrades automatic=%i without reselecting visits, dropping copies or changing pin refresh", async (automatic) => {
  const root = directory();
  const old = await new ReplicaManager(
    nodeSql,
    nodeFiles(root),
    replicaMigrations.slice(
      0,
      replicaMigrations.findIndex(({ id }) => id === 302),
    ),
  ).open(identity);
  const frames = [space(), space("other"), page("quote"), page("source"), page("file"), page("visit"), page("inherited", "other")];
  await catalog(old, frames);
  const bytes = Uint8Array.of(1, 2, 3);
  const stage = await old.createStaging();
  await old.appendStaging(stage, bytes);
  await old.publishBlob(stage, { hash: hash(bytes), size: bytes.length, owner: "download:file" });
  await old.write(function* (tx) {
    yield* tx.run({ table: "download_settings" }, "UPDATE download_settings SET automatic = ?, wifi = 0, budget = 123456", [automatic]);
    yield* tx.run({ table: "download_visits" }, "INSERT INTO download_visits(page_id,opened_at) VALUES ('visit', ?), ('file', ?)", [now, now - 100]);
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins VALUES ('page','quote',NULL), ('space','other',NULL), ('page','away',?)", [now]);
    yield* tx.run(
      { table: "download_pages" },
      "INSERT INTO download_pages(page_id,kind,generation,version,body,bytes,manifest,checked_at) VALUES ('file','document',?,'1',x'0000',2,1,0)",
      [generation],
    );
    yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id,asset_id,hash,size,verified) VALUES ('file','pdf',?,3,1)", [hash(bytes)]);
  });
  await old.close();
  const f = await open(root);
  f.queue.wake();
  await f.queue.settled();
  expect(f.queue.getSnapshot().settings).toEqual({ budget: 123456 });
  expect(f.calls.bodies.sort()).toEqual(["inherited", "quote", "source"]);
  expect(await f.queue.readAsset("file", "pdf")).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("file")).toMatchObject({ canRemove: true, selected: false });
  await f.queue.recordOpen("file");
  f.tick(300_001);
  await f.queue.settled();
  expect(f.calls.changes.sort()).toEqual(["inherited", "quote", "source"]);
  await catalog(f.replica, [...frames, page("away")], "2");
  await f.queue.settled();
  expect(f.calls.bodies).toContain("away");
  await f.queue.removeDownloads(pin("file"));
  await f.queue.recordOpen("file");
  await f.queue.settled();
  expect(await f.queue.readDocument("file")).toBeNull();
  expect(await f.replica.originalPath(hash(bytes))).toBeNull();
  expect(f.calls.manifests).not.toContain("file");
});

it("resets the automatic byte budget without bringing back automatic selection", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.queue.settings({ budget: 17 });
  await f.queue.settled();
  await f.replica.write(purgeReplicaDownloads);
  await f.queue.settled();
  expect(f.queue.getSnapshot().settings).toEqual({ budget: null });
  expect((await f.replica.read("SELECT * FROM download_settings"))[0]).not.toHaveProperty("automatic");
  await f.queue.recordOpen("doc");
  await f.queue.settled();
  expect(f.calls).toEqual(noTransfers);
});

it("ranks browser and local visits without loading Home, restored panes or recents on reconnect", async () => {
  const f = await open();
  f.network("offline");
  await catalog(f.replica, [
    space(),
    page("home"),
    page("file"),
    page("browser"),
    { type: "recent", pageId: "browser", order: 0, visitedAt: new Date(now - 1).toISOString() },
  ]);
  const home = f.queue.openReader("home");
  const restored = f.queue.openReader("file");
  await f.queue.recordOpen("home");
  await f.queue.recordOpen("file");
  await f.queue.settled();
  f.network("online");
  f.tick(600_000);
  await f.queue.settled();
  expect(await f.replica.read("SELECT page_id, opened_at FROM download_visits ORDER BY page_id")).toEqual([
    { page_id: "browser", opened_at: now - 1 },
    { page_id: "file", opened_at: now },
    { page_id: "home", opened_at: now },
  ]);
  expect(f.queue.getSnapshot().pins).toEqual([]);
  expect(f.calls).toEqual(noTransfers);
  home.load();
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["home"]);
  expect(await f.queue.readDocument("home")).toBeTruthy();
  home.close();
  restored.close();
  await f.queue.settled();
  expect(await f.queue.readDocument("home")).toBeNull();
});

it("loads an authorized PDF for two panes, keeps it offline while visible and collects it after the last closes", async () => {
  const f = await openFile();
  const first = f.queue.openReader("file");
  first.load();
  await f.queue.settled();
  const second = f.queue.openReader("file");
  first.close();
  first.close();
  f.network("offline");
  await f.queue.settled();
  const path = await f.queue.readAsset("file", "file");
  expect(path).toBeTruthy();
  f.network("online");
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls.manifests).toEqual(["file"]);
  expect(f.queue.getSnapshot().pinnedBytes).toBe(0);
  second.close();
  await f.queue.settled();
  expect(await f.files.exists(path!)).toBe(false);
  expect(await f.replica.read("SELECT * FROM download_gc")).toEqual([]);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
});

it("drops a failed temporary load and needs fresh intent after connectivity or budget becomes available", async () => {
  const f = await openFile();
  const failed = vi.fn();
  const pane = f.queue.openReader("file", failed);
  f.network("offline");
  pane.load();
  await f.queue.settled();
  expect(failed).toHaveBeenCalledWith("offline");
  f.network("online");
  await f.queue.settled();
  expect(f.calls).toEqual(noTransfers);
  await f.queue.settings({ budget: 4 });
  pane.load();
  await f.queue.settled();
  expect(failed).toHaveBeenCalledWith("budget");
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  await f.queue.settings({ budget: null });
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([]);
  pane.load();
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  pane.close();
});

it.each(["close", "unpin"])("rejects a late body after %s even when a journal retains the page", async (action) => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "doc", operationId: "local", origin: "local", bytes: Uint8Array.of(0, 0) }));
  const pane = f.queue.openReader("doc");
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  adapter.fetch = async (input) => {
    if (action === "close") pane.close();
    else await f.queue.pin(pin("doc"), false);
    return fetch(input);
  };
  if (action === "close") pane.load();
  else await f.queue.pin(pin("doc"), true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["doc"]);
  expect(await f.queue.readDocument("doc")).toBeNull();
  expect(await f.replica.read("SELECT operation_id FROM document_updates")).toHaveLength(1);
});

it.each(["close", "unpin"])("fences an asset after the file move crosses %s and cleans the stage and original", async (action) => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  const pane = action === "close" ? f.queue.openReader("file") : undefined;
  const move = f.files.move;
  const published: string[] = [];
  f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "replica_blob_owners")) published.push("owner");
  });
  let crossed = false;
  f.files.move = async (from, to) => {
    await move(from, to);
    if (!to.includes("/originals/")) return;
    crossed = true;
    if (pane) pane.close();
    else await f.queue.pin(pin("file"), false);
  };
  if (pane) pane.load();
  else await f.queue.pin(pin("file"), true);
  await f.queue.settled();
  expect(crossed).toBe(true);
  expect(published).toEqual([]);
  expect(await f.replica.read("SELECT * FROM download_assets")).toEqual([]);
  for (const name of ["staging", "originals"]) expect(await readdir(join(f.replica.accountDirectory, name))).toEqual([]);
});

it("does not revive a temporary request after restart and preserves a journalled copy", async () => {
  const root = directory();
  const first = await open(root);
  await catalog(first.replica, [space(), page("file"), page("draft")]);
  first.queue.openReader("file").load();
  first.queue.openReader("draft").load();
  await first.queue.settled();
  const original = await first.queue.readAsset("file", "file");
  expect(original).toBeTruthy();
  await first.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "draft", origin: "local", operationId: "edit", bytes: Uint8Array.of(0, 0) }));
  await first.close();
  cleanup.pop();
  const f = await open(root);
  f.queue.wake();
  await f.queue.settled();
  expect(f.calls).toEqual(noTransfers);
  expect(await f.files.exists(original!)).toBe(false);
  expect(await f.queue.readDocument("draft")).toBeTruthy();
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("blocks ungranted, restored, resetting and signed-out requests", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  const failed = vi.fn();
  f.queue.openReader("missing", failed).load();
  await f.queue.settled();
  const pane = f.queue.openReader("doc", failed);
  const restored = vi.spyOn(f.replica, "restoredFromBackup", "get").mockReturnValue(true);
  pane.load();
  restored.mockRestore();
  await f.replica.write((tx) => markReset(tx, "generation_changed"));
  pane.load();
  await f.queue.settled();
  f.session(false);
  pane.load();
  await catalog(f.replica, [space(), page("doc")], "2");
  f.session(true);
  await f.queue.settled();
  expect(failed).toHaveBeenCalledTimes(4);
  expect(f.calls).toEqual(noTransfers);
});

it("keeps a shared in-flight request until the last pane closes and discards a late manifest", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  const first = f.queue.openReader("file");
  const second = f.queue.openReader("file");
  const manifest = f.wire.manifest;
  f.wire.manifest = async (input) => {
    first.close();
    expect(input.signal.aborted).toBe(false);
    second.close();
    expect(input.signal.aborted).toBe(true);
    return manifest(input);
  };
  first.load();
  second.load();
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["file"]);
  expect(f.calls.manifests).toEqual(["file"]);
  expect(f.calls.chunks).toEqual([]);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
});

it("rechecks a space pin after the page moves during a fetch", async () => {
  const f = await open();
  await catalog(f.replica, [space(), space("other"), page("doc")]);
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  adapter.fetch = async (input) => {
    await catalog(f.replica, [space(), space("other"), page("doc", "other")], "2");
    return fetch(input);
  };
  const writes: string[] = [];
  f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "download_pages")) writes.push("published");
  });
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["doc"]);
  expect(writes).toEqual([]);
});

it("cancels a temporary transfer on network loss without silently resuming it", async () => {
  const f = await openFile();
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    if (args[2] > 0) f.network("offline");
    return chunk(...args);
  };
  const failed = vi.fn();
  const pane = f.queue.openReader("file", failed);
  pane.load();
  await f.queue.settled();
  expect(failed).toHaveBeenCalledWith("offline");
  f.network("online");
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([0, 1024 ** 2]);
  expect(await readdir(join(f.replica.accountDirectory, "staging"))).toEqual([]);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
});

it("fences the final body COMMIT when a pane closes during the SQLite write", async () => {
  const driver = nodeSql.open;
  const close = vi.fn<() => void>();
  vi.spyOn(nodeSql, "open").mockImplementation(async (directory) => {
    const db = await driver(directory);
    const run = db.run;
    db.run = async (sql, args) => {
      const result = await run(sql, args);
      if (sql.startsWith("UPDATE download_pages SET version =")) close();
      return result;
    };
    return db;
  });
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  const pane = f.queue.openReader("doc");
  const writes: string[] = [];
  f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "download_pages")) writes.push("published");
  });
  close.mockImplementation(pane.close);
  pane.load();
  await f.queue.settled();
  expect(close).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});

it("retries a failed read retained by an edit only on fresh intent after backoff", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "doc", operationId: "local", origin: "local", bytes: Uint8Array.of(0, 0) }));
  const fetch = vi.spyOn(f.wire.bodies.get("document")!, "fetch").mockRejectedValueOnce(new Error("network"));
  const failed = vi.fn();
  const pane = f.queue.openReader("doc", failed);
  pane.load();
  await f.queue.settled();
  expect(failed).toHaveBeenCalledWith("network");
  f.tick(2_000);
  await f.queue.settled();
  expect(fetch).toHaveBeenCalledOnce();
  pane.load();
  await f.queue.settled();
  expect(fetch).toHaveBeenCalledTimes(2);
  pane.close();
  await f.queue.settled();
  expect(await f.queue.readDocument("doc")).toBeTruthy();
  expect(await f.replica.read("SELECT operation_id FROM document_updates")).toHaveLength(1);
});

it.each(["body", "error"])("discards a delayed %s after a grant is lost and restored without replaying independent bodies", async (response) => {
  const f = await open();
  const frames = [space(), page("doc"), page("other")];
  await catalog(f.replica, frames);
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  let revoked = false;
  const beforeRetry: unknown[] = [];
  adapter.fetch = async (input) => {
    const body = await fetch(input);
    if (input.pageId === "doc") {
      if (revoked) beforeRetry.push(await f.queue.readDocument("doc"));
      else {
        revoked = true;
        await catalog(f.replica, [space(), page("other")], "2");
        f.setVersion("2");
        await catalog(f.replica, frames, "3");
        if (response === "error") throw new Error("old connection");
      }
    }
    return body;
  };
  const failed = vi.fn();
  const doc = f.queue.openReader("doc", failed);
  const other = f.queue.openReader("other");
  doc.load();
  other.load();
  await f.queue.settled();
  expect((await f.queue.readDocument("doc"))?.version).toBe("2");
  expect(beforeRetry).toEqual([null]);
  expect(failed).not.toHaveBeenCalled();
  expect(f.calls.bodies.sort()).toEqual(["doc", "doc", "other"]);
  expect(await f.queue.readDocument("other")).toBeTruthy();
  doc.close();
  other.close();
});

it("keeps a pinned PDF in the remaining pane after an interrupted Load, then releases it on last close", async () => {
  const f = await openFile();
  const first = f.queue.openReader("file");
  const failed = vi.fn();
  const second = f.queue.openReader("file", failed);
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    f.network("offline");
    return chunk(...args);
  };
  first.load();
  await f.queue.settled();
  expect(failed).toHaveBeenCalledWith("offline");
  f.wire.chunk = chunk;
  f.network("online");
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([0]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await readdir(join(f.replica.accountDirectory, "staging"))).toEqual([]);
  await f.queue.pin(pin("file"), true);
  await f.queue.settled();
  const path = await f.queue.readAsset("file", "file");
  expect(path).toBeTruthy();
  first.close();
  await f.queue.pin(pin("file"), false);
  await f.queue.settled();
  const calls = structuredClone(f.calls);
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls).toEqual(calls);
  expect(await f.queue.readAsset("file", "file")).toBe(path);
  f.session(false);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  f.session(true);
  second.close();
  await f.queue.settled();
  expect(await f.files.exists(path!)).toBe(false);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
});

it("stops dispatching moved pages while continuing unrelated downloads through catalog changes", async () => {
  const f = await open();
  const moved = Array.from({ length: 64 }, (_, i) => "moved-" + i);
  const kept = Array.from({ length: 8 }, (_, i) => "stay-" + i);
  const frames = (target: string) => [space(), space("other"), ...moved.map((id) => page(id, target)), ...kept.map((id) => page(id))];
  await catalog(f.replica, frames("w"));
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  let move: Promise<void> | undefined;
  let seq = 2;
  adapter.fetch = async (input) => {
    const body = await fetch(input);
    if (moved.includes(input.pageId)) await (move ??= catalog(f.replica, frames("other"), String(seq++)));
    else await catalog(f.replica, [...frames("other"), { ...page("outside", "other"), title: String(seq) }], String(seq++));
    return body;
  };
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(f.calls.bodies.filter((id) => moved.includes(id))).toHaveLength(3);
  expect(f.calls.bodies.filter((id) => kept.includes(id)).sort()).toEqual(kept);
  expect(f.calls.manifests.sort()).toEqual(kept);
  expect(f.queue.getSnapshot().account.ready).toBe(kept.length);
});

it("drops interrupted attachment stages but retains the verified Document for the mounted reader", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    if (args[2] > 0) f.network("offline");
    return chunk(...args);
  };
  const pane = f.queue.openReader("file");
  pane.load();
  await f.queue.settled();
  f.network("online");
  f.tick(600_000);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([0, 1024 ** 2]);
  expect(await readdir(join(f.replica.accountDirectory, "staging"))).toEqual([]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.queue.readDocument("file")).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("file")).toMatchObject({ selected: false, readiness: { status: "incomplete" } });
  pane.close();
  await f.queue.settled();
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
});

it("rechecks a completed body waiting for its batch to commit across revocation and restoration", async () => {
  const f = await open();
  const others = [space(), page("b"), page("c"), page("d")];
  const frames = [...others, page("a")];
  await catalog(f.replica, frames);
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  const restored = Promise.withResolvers<void>();
  adapter.fetch = async (input) => {
    const body = await fetch(input);
    // Occupy two of three workers. Only the worker that has already
    // enqueued a's response for publication can start d.
    if (input.pageId === "b" || input.pageId === "c") await restored.promise;
    if (input.pageId === "d") {
      try {
        await catalog(f.replica, others, "2");
        f.setVersion("2");
        await catalog(f.replica, frames, "3");
      } finally {
        restored.resolve();
      }
    }
    return body;
  };
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect((await f.queue.readDocument("a"))?.version).toBe("2");
  expect(f.calls.bodies.sort()).toEqual(["a", "a", "b", "c", "d"]);
  expect(f.queue.getSnapshot().account.ready).toBe(4);
});

it("does not apply an old range error to a reauthorized attachment", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file"), page("removed")]);
  const manifest = f.wire.manifest;
  const chunk = f.wire.chunk;
  f.wire.manifest = (input) => manifest({ ...input, pageId: "file" });
  f.wire.chunk = async () => {
    f.wire.chunk = chunk;
    await catalog(f.replica, [space(), page("file")], "2");
    throw new Error("old connection");
  };
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  expect(f.calls.chunks).toHaveLength(3);
});

const spacePin = { kind: "space", id: "w" } as const;

it.each(["view", "load", "pin"] as const)("rechecks a PDF before each range after a move with a separate %s", async (intent) => {
  const f = await openFile();
  const frames = (target: string) => [space(), space("other"), { ...page("file", target), pageType: "file" as const }];
  f.network("offline");
  await f.queue.pin(spacePin, true);
  if (intent === "pin") await f.queue.pin(pin("file"), true);
  const pane = f.queue.openReader("file");
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    const response = await chunk(...args);
    if (!args[2]) await catalog(f.replica, frames("other"), "2");
    return response;
  };
  f.network("online");
  if (intent === "load") pane.load();
  await f.queue.settled();
  f.tick(60_000);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual(intent === "view" ? [0] : [0, 1024 ** 2, 2 * 1024 ** 2]);
  expect(!!(await f.queue.readAsset("file", "file"))).toBe(intent !== "view");
  expect(f.queue.getSnapshot().pages.get("file")?.selected ?? false).toBe(intent === "pin");
  expect(await readdir(join(f.replica.accountDirectory, "staging"))).toEqual([]);
  pane.close();
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(0);
  if (intent === "pin") expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "incomplete", reason: "body_unavailable" });
});

it.each([false, true])("rechecks 64 moved documents between change batches with independent pin = %s", async (pinned) => {
  const f = await open();
  const ids = (prefix: string) => Array.from({ length: 64 }, (_, i) => prefix + String(i).padStart(2, "0"));
  const first = ids("a");
  const moved = ids("b");
  const frames = (target: string) => [space(), space("other"), ...first.map((id) => page(id)), ...moved.map((id) => page(id, target)), page("last")];
  await catalog(f.replica, frames("w"));
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  if (pinned) await f.queue.pin(pin("b00"), true);
  const pane = f.queue.openReader("b01");
  await f.queue.settled();
  const changes = f.wire.changes;
  f.wire.changes = async (...args) => {
    const response = await changes(...args);
    if (f.calls.changes.length === 64) await catalog(f.replica, frames("other"), "2");
    return response;
  };
  f.setVersion("2");
  f.tick(300_001);
  await f.queue.settled();
  expect(f.calls.changes.sort()).toEqual([...first, ...(pinned ? ["b00"] : []), "last"]);
  expect((await f.queue.readDocument("last"))?.version).toBe("2");
  expect((await f.queue.readDocument("b01"))?.version).toBe("1");
  expect((await f.queue.readDocument("b00"))?.version).toBe(pinned ? "2" : undefined);
  pane.close();
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(pinned ? 66 : 65);
});

function requestWire(request: (path: string) => Promise<unknown>) {
  return downloadWire({ pinAccount: async () => ({ request }) } as never, {
    issuer: identity.canonicalOrigin,
    instanceId: identity.instanceId,
    userId: identity.accountId,
  });
}

it.each([false, true])("rechecks a moved page between manifest pages with independent pin = %s", async (pinned) => {
  const f = await open();
  const frames = (target: string) => [space(), space("other"), page("doc", target)];
  await catalog(f.replica, frames("w"));
  const cursors: (string | null)[] = [];
  f.wire.manifest = requestWire(async (path) => {
    const cursor = new URL(path, identity.canonicalOrigin).searchParams.get("after");
    cursors.push(cursor);
    if (!cursor) await catalog(f.replica, frames("other"), "2");
    const asset = { id: "a", size: 12, unavailable: true, reason: "object_unavailable", mediaType: "text/plain", filename: "file.txt" };
    const entry = { pageId: "doc", assets: cursor ? [] : [asset], nextAfter: cursor ? null : "a" };
    return { status: 200, data: { incarnation: generation, pages: [entry] } };
  }).manifest;
  f.network("offline");
  await f.queue.pin(spacePin, true);
  if (pinned) await f.queue.pin(pin("doc"), true);
  const pane = f.queue.openReader("doc");
  f.network("online");
  await f.queue.settled();
  f.tick(60_000);
  await f.queue.settled();
  expect(cursors).toEqual(pinned ? [null, "a"] : [null]);
  expect(await f.replica.read("SELECT manifest, manifest_attempts FROM download_pages")).toEqual([{ manifest: Number(pinned), manifest_attempts: 0 }]);
  expect(await f.queue.readDocument("doc")).toBeTruthy();
  pane.close();
});

it("skips the full snapshot fallback when a page moves during a delta request", async () => {
  const f = await open();
  const frames = (target: string) => [space(), space("other"), page("doc", target)];
  await catalog(f.replica, frames("w"));
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  const requests: boolean[] = [];
  f.wire.bodies = requestWire(async (path) => {
    const delta = new URL(path, identity.canonicalOrigin).searchParams.has("stateVector");
    requests.push(delta);
    if (delta) await catalog(f.replica, frames("other"), "2");
    return { status: 200, data: { id: "doc", incarnation: generation, sequence: "2", revision: "a".repeat(64), update: "AAA", stateVector: "AQ" } };
  }).bodies;
  f.setVersion("2");
  f.tick(300_001);
  await f.queue.settled();
  expect(requests).toEqual([true]);
  expect(await f.queue.readDocument("doc")).toBeNull();
});

it("releases a moved attachment's partial stage and keeps pending Document edits locked to their original workspace", async () => {
  const f = await open();
  const frames = (target: string) => [space(), space("other"), page("file", target)];
  await catalog(f.replica, frames("w"));
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "file", operationId: "pending", origin: "local", bytes: Uint8Array.of(0, 0) }));
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    const response = await chunk(...args);
    if (args[2] === 1024 ** 2) await catalog(f.replica, frames("other"), "2");
    return response;
  };
  await f.queue.pin(spacePin, true);
  await f.queue.settled();
  f.tick(300_001);
  await f.queue.settled();
  expect(f.calls.chunks).toEqual([0, 1024 ** 2]);
  expect(await f.replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "pending" }]);
  expect(await f.replica.read("SELECT page_id, workspace_id FROM document_edit_holds")).toEqual([{ page_id: "file", workspace_id: "w" }]);
  // The page can be read where it is now, without the locked edit.
  expect(await f.queue.readDocument("file")).toEqual({ body: Uint8Array.of(0, 0), version: "1", shown: "1" });
  expect(await f.replica.read("SELECT stage FROM download_assets WHERE stage IS NOT NULL")).toEqual([]);
  await finishFilePurges(f.replica);
  expect(await readdir(join(f.replica.accountDirectory, "staging"))).toEqual([]);
});
