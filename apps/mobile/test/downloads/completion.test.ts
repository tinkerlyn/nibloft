import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { ConnectionError } from "../../src/connection/errors";
import { DocumentDrafts } from "../../src/document/drafts";
import { downloadHierarchy, spaceSummaries } from "../../src/downloads/hierarchy";
import { refreshAfter, type DownloadView } from "../../src/downloads/model";
import { DownloadFailure } from "../../src/downloads/wire";
import { readRecoveredText, recoveryUpdate } from "../../src/document/edit/access";
import { appendDocumentUpdate } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, content, fixture, generation, hash, identity, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function directory() {
  const root = makeTestTempDir("nibloft-completion-");
  cleanup.push(() => removeTestTempDir(root));
  return root;
}
async function open(root = directory()) {
  const f = await fixture(root);
  cleanup.push(f.close);
  return f;
}
const pin = (id: string) => ({ kind: "page" as const, id });
const workspace = { kind: "space" as const, id: "w" };
const noCalls = { bodies: [], changes: [], manifests: [], chunks: [] };

it.each(["body", "refresh"] as const)("locks pending Document edits as soon as the download %s refuses access", async (mode) => {
  const f = await open();
  const doc = { ...page("doc"), pageType: "document" };
  await catalog(f.replica, [space(), doc]);
  if (mode === "refresh") {
    await f.queue.pin(pin(doc.id), true);
    await f.queue.settled();
  }
  const bytes = recoveryUpdate("Queued Document bytes");
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: doc.id, operationId: "pending", bytes, origin: "local" }));
  let refused = 0;
  f.wire.bodies.get("document")!.fetch = async () => {
    refused++;
    throw new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
  };
  if (mode === "body") {
    await f.queue.pin(pin(doc.id), true);
  } else {
    f.wire.changes = async () => ({ changed: [], unavailable: [doc.id] });
    f.tick(refreshAfter);
  }
  await f.queue.settled();
  expect(await f.replica.read("SELECT page_id, workspace_id FROM document_edit_holds")).toEqual([{ page_id: doc.id, workspace_id: doc.workspaceId }]);
  expect(await f.replica.read("SELECT body FROM download_pages WHERE page_id = ? AND body IS NOT NULL", [doc.id])).toEqual([]);
  expect(await f.queue.readDocument(doc.id)).toBeNull();
  // Asked for once more, in case the page can still be read, and then only as any failed download.
  expect(refused).toBeLessThanOrEqual(2);
  const recovery = new AccountRecovery(f.manager, f.account, { load: async () => null, save: async () => undefined, remove: async () => undefined });
  const share = vi.fn(async () => true);
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  await expect(new DocumentDrafts(f.replica, () => true, () => "unused").discard(doc.id)).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.replica.read("SELECT bytes, acknowledged FROM document_updates WHERE operation_id = 'pending'"))
    .toEqual([{ bytes, acknowledged: 0 }]);
});

it.each(["stale", "transient", "proxy"] as const)("does not hold a Document after a %s download refusal", async (kind) => {
  const f = await open();
  const doc = { ...page("doc"), pageType: "document", editVersion: 1 };
  await catalog(f.replica, [space(), doc]);
  const bytes = recoveryUpdate("An edit with a current grant");
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: doc.id, operationId: "pending", bytes, origin: "local" }));
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const body = f.wire.bodies.get("document")!;
  const fetch = body.fetch;
  body.fetch = async () => {
    body.fetch = fetch;
    started.resolve();
    await reply.promise;
    throw new ConnectionError("api_error", {
      status: kind === "transient" ? 503 : 404,
      serverCode: kind === "stale" ? "not_found" : undefined,
    });
  };
  await f.queue.pin(pin(doc.id), true);
  await started.promise;
  try {
    if (kind === "stale") await catalog(f.replica, [space(), { ...doc, editVersion: 2 }], "2");
  } finally {
    reply.resolve();
  }
  await f.queue.settled();
  expect(await f.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
  expect(await f.replica.read("SELECT bytes FROM document_updates WHERE operation_id = 'pending'")).toEqual([{ bytes }]);
});

it("dates the final verified asset, survives cold offline and drops metadata on eviction", async () => {
  const root = directory();
  const f = await fixture(root);
  try {
    await catalog(f.replica, [space(), page("file")]);
    const chunk = f.wire.chunk;
    f.wire.chunk = async (...args) => {
      if (args[2]) f.network("offline");
      return chunk(...args);
    };
    await f.queue.pin(pin("file"), true);
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("file")?.copy).toMatchObject({
      updatedAt: null,
      used: 2 + 1024 ** 2,
      readiness: { status: "queued", paused: "offline" },
    });
    expect(await f.replica.read("SELECT checked_at, completed_at FROM download_pages")).toEqual([{ checked_at: now, completed_at: null }]);
    f.tick(60_000);
    f.wire.chunk = chunk;
    f.network("online");
    await f.queue.settled();
    expect(await f.replica.read("SELECT checked_at, completed_at FROM download_pages")).toEqual([{ checked_at: now, completed_at: now + 60_000 }]);
    f.tick(refreshAfter);
    await f.queue.settled();
    expect(f.calls.changes).toEqual(["file"]);
    await f.queue.recordOpen("file");
    await f.queue.retry("file");
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("file")?.copy.updatedAt).toBe(now + 60_000);
  } finally {
    await f.close();
  }
  const offline = await open(root);
  offline.network("offline");
  offline.tick(2 * refreshAfter);
  await offline.queue.settled();
  expect(offline.queue.getSnapshot().pages.get("file")?.copy).toMatchObject({
    updatedAt: now + 60_000,
    used: 2 + content.length,
    readiness: { status: "ready" },
  });
  await offline.queue.removeDownloads(pin("file"));
  await offline.queue.settled();
  expect(offline.queue.getSnapshot().pages.has("file")).toBe(false);
  await offline.queue.pin(pin("file"), true);
  await offline.queue.settled();
  expect(offline.queue.getSnapshot().pages.get("file")?.copy).toMatchObject({ updatedAt: null, used: 0 });
  expect(offline.calls).toEqual(noCalls);
});

it("keeps the previous success through stale, failed body, failed replacement manifest and offline retry", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.queue.pin(pin("doc"), true);
  await f.queue.settled();
  const copy = () => f.queue.getSnapshot().pages.get("doc")!.copy;
  expect(copy()).toMatchObject({ updatedAt: now, outdated: false, readiness: { status: "ready" } });
  const doc = f.wire.bodies.get("document")!;
  const fetch = doc.fetch;
  const manifest = f.wire.manifest;
  const fail = async () => {
    throw new DownloadFailure("network");
  };
  doc.fetch = fail;
  f.setVersion("2");
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(copy()).toMatchObject({ updatedAt: now, outdated: true, readiness: { status: "incomplete", reason: "network" } });
  doc.fetch = fetch;
  f.wire.manifest = fail;
  await f.queue.retry("doc");
  await f.queue.settled();
  expect(await f.queue.readDocument("doc")).toBeTruthy();
  expect(copy()).toMatchObject({ updatedAt: now, outdated: true, readiness: { status: "incomplete", reason: "network" } });
  f.network("offline");
  f.tick(60_000);
  await f.queue.retry("doc");
  await f.queue.settled();
  expect(copy()).toMatchObject({ updatedAt: now, outdated: true });
  f.wire.manifest = manifest;
  f.network("online");
  await f.queue.settled();
  expect(copy()).toMatchObject({ updatedAt: now + refreshAfter + 60_000, outdated: false, readiness: { status: "ready" } });
});

it("discards a response started before revocation and certifies only the new copy after regrant", async () => {
  const f = await open();
  const frames = [space(), page("doc")];
  await catalog(f.replica, frames);
  await f.queue.pin(pin("doc"), true);
  await f.queue.settled();
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  const manifest = f.wire.manifest;
  const oldStarted = Promise.withResolvers<void>();
  const oldRelease = Promise.withResolvers<void>();
  const freshStarted = Promise.withResolvers<void>();
  const freshRelease = Promise.withResolvers<void>();
  adapter.fetch = async (input) => {
    const result = await fetch(input);
    if (result.version === "2") {
      oldStarted.resolve();
      await oldRelease.promise;
    }
    return result;
  };
  f.wire.manifest = async (input) => {
    freshStarted.resolve();
    await freshRelease.promise;
    return manifest(input);
  };
  try {
    f.setVersion("2");
    f.tick(refreshAfter);
    await oldStarted.promise;
    await catalog(f.replica, [space()], "2");
    await catalog(f.replica, frames, "3");
    expect(await f.queue.readDocument("doc")).toBeNull();
    expect(f.queue.getSnapshot().pages.get("doc")?.copy).toMatchObject({ updatedAt: null, used: 0 });

    f.setVersion("3");
    oldRelease.resolve();
    await freshStarted.promise;
    expect(await f.replica.read("SELECT version, completed_at FROM download_pages")).toEqual([{ version: "3", completed_at: null }]);
    expect(f.queue.getSnapshot().pages.get("doc")?.copy.readiness.status).not.toBe("ready");
  } finally {
    oldRelease.resolve();
    freshRelease.resolve();
    await f.queue.settled();
  }
  expect(await f.replica.read("SELECT version, completed_at FROM download_pages")).toEqual([{ version: "3", completed_at: now + refreshAfter }]);
  expect(f.calls.bodies).toEqual(["doc", "doc", "doc"]);
  expect(f.queue.getSnapshot().pages.get("doc")?.copy.readiness.status).toBe("ready");
});

it("keeps a revoked Document edit locked when a catalog relists its unpinned copy after restart", async () => {
  const root = directory();
  const f = await fixture(root);
  const frames = [space(), page("doc")];
  const pending = recoveryUpdate("Typed offline");
  try {
    await catalog(f.replica, frames);
    await f.queue.pin(pin("doc"), true);
    await f.queue.settled();
    await f.replica.write((tx) =>
      appendDocumentUpdate(tx, { pageId: "doc", operationId: "offline-edit", origin: "local", bytes: pending }),
    );
    await f.queue.pin(pin("doc"), false);
    await f.queue.settled();
    expect(await f.queue.readDocument("doc")).toMatchObject({ version: "1" });
    await catalog(f.replica, [space()], "2");
  } finally {
    await f.close();
  }
  const restarted = await open(root);
  restarted.network("offline");
  await catalog(restarted.replica, frames, "3");
  await restarted.queue.settled();
  expect(await restarted.queue.readDocument("doc")).toBeNull();
  expect(restarted.queue.getSnapshot().pages.has("doc")).toBe(false);
  expect(await restarted.replica.read("SELECT page_id, workspace_id FROM document_edit_holds")).toEqual([{ page_id: "doc", workspace_id: "w" }]);
  expect(await restarted.replica.read("SELECT operation_id, bytes FROM document_updates")).toEqual([{ operation_id: "offline-edit", bytes: pending }]);
  expect(await restarted.replica.read("SELECT operation_id FROM sync_detached_updates")).toEqual([]);
  expect(await restarted.replica.readSnapshot((tx) => readRecoveredText(tx, "doc"))).toBeUndefined();
  restarted.network("online");
  await restarted.queue.settled();
  expect(restarted.calls).toEqual(noCalls);
});

it("never backfills visits or manifest checks, or rewrites authored operations on upgrade from 303", async () => {
  const root = directory();
  const prefix = replicaMigrations.slice(
    0,
    replicaMigrations.findIndex(({ id }) => id === 304),
  );
  const old = await new ReplicaManager(nodeSql, nodeFiles(root), prefix).open(identity);
  try {
    await catalog(old, [space(), page("doc")]);
    await old.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page','doc')");
      yield* tx.run({ table: "download_visits" }, "INSERT INTO download_visits(page_id,opened_at) VALUES ('doc',?)", [now]);
      yield* tx.run(
        { table: "download_pages" },
        "INSERT INTO download_pages(page_id,kind,generation,version,body,bytes,manifest,checked_at) VALUES ('doc','document',?,'1',x'0000',2,1,?)",
        [generation, now - 1],
      );
      yield* appendDocumentUpdate(tx, { pageId: "doc", operationId: "unsent", origin: "local", bytes: Uint8Array.of(1, 2, 3) });
    });
  } finally {
    await old.close();
  }
  const f = await open(root);
  f.network("offline");
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("doc")).toMatchObject({ protectedWork: true, copy: { updatedAt: null, readiness: { status: "ready" } } });
  await f.queue.pin(pin("doc"), false);
  await f.queue.settled();
  expect(await f.replica.read("SELECT operation_id, hex(bytes) AS body, acknowledged FROM document_updates")).toEqual([
    { operation_id: "unsent", body: "010203", acknowledged: 0 },
  ]);
  expect(await f.replica.read("SELECT hex(body) AS body, completed_at FROM download_pages")).toEqual([{ body: "0000", completed_at: null }]);
  expect(f.calls).toEqual(noCalls);
});

it("never certifies a legacy revision without a stored body", async () => {
  const f = await open();
  f.network("offline");
  await catalog(f.replica, [space(), page("doc")]);
  await f.replica.write((tx) =>
    tx.run(
      { table: "download_pages" },
      "INSERT INTO download_pages(page_id,kind,generation,version,bytes,manifest,cached) VALUES ('doc','document',?,'1',2,1,1)",
      [generation],
    ),
  );
  await f.queue.pin(pin("doc"), true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("doc")?.copy).toMatchObject({
    updatedAt: null,
    readiness: { status: "incomplete", reason: "body_unavailable" },
  });
  expect(f.calls).toEqual(noCalls);
});

it("dates a dependency only when its graph completes and propagates stale even through a failure", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("quote"), page("source")]);
  const manifest = f.wire.manifest;
  f.wire.manifest = async (input) => {
    if (input.pageId === "source") throw new DownloadFailure("integrity");
    return manifest(input);
  };
  await f.queue.pin(pin("quote"), true);
  await f.queue.settled();
  const copy = () => f.queue.getSnapshot().pages.get("quote")!.copy;
  expect(copy()).toMatchObject({ updatedAt: null, readiness: { status: "incomplete", reason: "integrity" } });
  f.wire.manifest = manifest;
  f.tick(100);
  await f.queue.retry("source");
  await f.queue.settled();
  expect(copy()).toMatchObject({ updatedAt: now + 100, readiness: { status: "ready" } });
  f.wire.changes = async () => ({ changed: [{ id: "source", sequence: "2" }], unavailable: [] });
  f.wire.bodies.get("document")!.fetch = async () => {
    throw new DownloadFailure("network");
  };
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(copy()).toMatchObject({ outdated: true, readiness: { status: "incomplete", reason: "network" } });
});

it("sums only authorized copies once, including staged feature cost but excluding projected, hidden and moving rows", async () => {
  const f = await open();
  const first = page("first");
  const board = { ...page("board"), pageType: "whiteboard" };
  const doc = f.wire.bodies.get("document")!;
  f.wire.bodies = new Map(f.wire.bodies).set("whiteboard", {
    ...doc,
    kind: "whiteboard",
    async fetch(input) {
      return {
        ...(await doc.fetch(input)),
        stage: {
          bytes: 11,
          *publish(tx) {
            yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads(page_id,manifest) VALUES ('board','{}')");
          },
        },
      };
    },
  });
  const bytes = Uint8Array.of(1, 2, 3);
  f.wire.manifest = async ({ pageId }) => [pageId, pageId + "-alias"].map((id) => ({ id, hash: hash(bytes), size: bytes.length, reason: null }));
  f.wire.chunk = async () => ({ bytes, restart: false });
  await catalog(f.replica, [space(), space("elsewhere"), first, board]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  const view = f.queue.getSnapshot();
  const tree = { spaces: [space(), space("elsewhere")].map((space) => ({ space, roots: [] })), sidebar: undefined, shared: [], recents: [], favorites: [] };
  const summaries = (unlisted: (typeof first)[], snapshot: DownloadView = view, guest = false) =>
    spaceSummaries(snapshot, downloadHierarchy({ tree: { ...tree, unlisted }, rows: [] }, snapshot, guest, (key) => key).nodes);
  const all = summaries([first, board]);
  expect(all.get("w")).toEqual({ total: 2, ready: 2, used: 18, outdated: false, uncertain: false, updatedAt: now });
  expect(all.get("elsewhere")).toMatchObject({ total: 0, ready: 0, used: 0, updatedAt: null });
  expect(summaries([first, board], view, true).size).toBe(0);
  expect(summaries([first, board, page("new")]).get("w")).toMatchObject({ total: 2, ready: 2, uncertain: true });
  expect(summaries([first]).get("w")).toMatchObject({ total: 1, ready: 1, used: 5, uncertain: true });
  const moved = summaries([first, { ...board, workspaceId: "elsewhere" }]);
  expect(moved.get("w")).toMatchObject({ total: 1, used: 5, uncertain: true });
  expect(moved.get("elsewhere")).toMatchObject({ total: 0, used: 0, updatedAt: null, uncertain: true });
  const projected = { ...view, catalog: new Map(view.catalog).set(board.id, { ...board, retentionOnly: 1 }) };
  expect(summaries([first], projected).get("w")).toMatchObject({ total: 1, used: 5, uncertain: false });
});
