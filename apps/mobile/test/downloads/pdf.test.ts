import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { ConnectionClient, RequestOptions } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { keepCreatedFile } from "../../src/downloads/createdFile";
import { freeSpaceFloor, recentWindow, refreshAfter } from "../../src/downloads/model";
import { pdfDownloader, supportsPdf } from "../../src/downloads/pdf";
import { removePage } from "../../src/downloads/purge";
import { downloadWire } from "../../src/downloads/wire";
import { FileInkSync, type AnnotationTransport } from "../../src/ink/sync/annotations";
import { fenceReferencedInk } from "../../src/ink/sync/cache";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { replaceCatalog, withCatalogRead } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, fixture, generation, hash, identity, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const account = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId };
const pin = { kind: "page", id: "slides" } as const;
const frames = [space(), { ...page(pin.id), pageType: "file" as const }];
const pdf = Buffer.from("%PDF-1.7 old");
const changed = Buffer.from("%PDF-1.7 new");
const original = { id: "original", sha256: hash(pdf) };
const replacement = { id: "second", sha256: hash(changed) };
const ink = (n: number, rev = 1) => ({
  id: "00000000-0000-0000-0000-" + String(n).padStart(12, "0"),
  rev,
  attachmentId: original.id,
  fileSha: original.sha256,
  deletedAt: null,
  kind: "ink",
  page: 0,
  color: "blue",
  anchor: { v: 1, pages: [{ page: 0 }], strokes: [{ color: "red", tool: "pen", width: 0.01, points: [[0.1, 0.2]] }] },
});
const snapshot = (head = 1, annotations = [ink(1)]) => ({
  status: "page",
  incarnation: generation,
  head,
  mode: "full",
  file: original,
  annotations,
  deleted: [],
  next: null,
  cursor: "done-" + head,
});
type Respond = (query: URLSearchParams, options: RequestOptions) => unknown;
async function setup(respond: Respond = () => snapshot(), legacy = false, seed?: (root: string) => Promise<void>) {
  const root = makeTestTempDir("nibloft-pdf-");
  cleanup.push(() => removeTestTempDir(root));
  await seed?.(root);
  const f = await fixture(root);
  cleanup.push(f.close);
  const remote = { respond, original, legacy };
  const request = vi.fn(async (path: string, options: RequestOptions) => {
    const route = new URL(path, account.issuer);
    expect(route.pathname).toBe("/api/mobile/v1/annotations");
    expect(options.method ?? "GET").toBe("GET");
    expect(options.body).toBeUndefined();
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.maxResponseBytes).toBeLessThanOrEqual(8 * 1024 ** 2);
    expect(options.beforeSend?.checkAtDispatch).toBeTypeOf("function");
    await options.beforeSend?.();
    options.beforeSend?.checkAtDispatch?.();
    expect(route.searchParams.get("incarnation")).toBe(generation);
    expect(route.searchParams.get("pageId")).toBe(pin.id);
    return { status: 200, notModified: false, data: await remote.respond(route.searchParams, options) };
  });
  const client = {
    getSnapshot: () => ({ profiles: [{ profile: { ...account, descriptor: { operations: remote.legacy ? {} : { annotations: { reconcile: true } } } } }] }),
    pinAccount: async (who: unknown) => {
      expect(who).toEqual(account);
      return { request };
    },
  } as unknown as ConnectionClient;
  const adapter = pdfDownloader(f.replica, client, account);
  function register() {
    f.wire.bodies = downloadWire(client, account, supportsPdf(client, account) ? [adapter] : []).bodies;
    f.queue.wake();
  }
  register();
  f.wire.manifest = async () => [{ id: remote.original.id, hash: remote.original.sha256, size: pdf.length, reason: null }];
  const chunk = vi.fn(async () => ({ bytes: remote.original.sha256 === original.sha256 ? pdf : changed, restart: false }));
  f.wire.chunk = chunk;
  if (!seed) await catalog(f.replica, frames);
  await f.queue.settled();
  return {
    ...f,
    root,
    remote,
    adapter,
    register,
    request,
    chunk,
    start: async () => {
      await f.queue.pin(pin, true);
      await f.queue.settled();
    },
    refresh: async () => {
      f.tick(refreshAfter + 1);
      await f.queue.settled();
    },
    state: () => f.queue.getSnapshot().pages.get(pin.id)?.readiness,
    reads: () => f.replica.read("SELECT * FROM file_ink_reads"),
    annotations: () => f.replica.read("SELECT id, revision FROM file_ink_annotations ORDER BY id"),
    commands: () => f.replica.read("SELECT * FROM file_ink_commands ORDER BY sequence"),
  };
}

it("opens a pinned PDF with its annotations and exact original offline for the first time after restart", async () => {
  const f = await setup();
  await f.start();
  expect(f.state()?.status).toBe("ready");
  await f.close();

  const cold = await fixture(f.root);
  cleanup.push(cold.close);
  cold.network("offline");
  await cold.queue.settled();
  const transport = { read: vi.fn(), write: vi.fn(), incarnation: vi.fn() };
  const engine = new FileInkSync(cold.replica, pin.id, transport);
  await engine.load();
  expect(engine.getSnapshot()).toMatchObject({ file: original, items: [{ id: ink(1).id }], pending: 0 });
  expect(await readFile((await cold.queue.readAsset(pin.id, original.id, original.sha256))!)).toEqual(pdf);
  expect(transport.read).not.toHaveBeenCalled();
  expect(transport.write).not.toHaveBeenCalled();
  expect(cold.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
});

it("adopts an original-only pin after a discovery upgrade with an empty snapshot and charges just one verified original", async () => {
  const f = await setup(() => snapshot(0, []), true);
  await f.start();
  expect(f.request).not.toHaveBeenCalled();
  const path = await f.queue.readAsset(pin.id, original.id);
  expect(path).toBeTruthy();
  expect(f.state()?.status).toBe("incomplete");
  f.remote.legacy = false;
  f.register();
  await f.queue.settled();
  expect(f.state()?.status).toBe("ready");
  expect(await f.reads()).toMatchObject([{ cursor: "done-0", file_id: original.id, file_sha256: original.sha256, incarnation: generation }]);
  expect(await f.annotations()).toEqual([]);
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBe(path);
  expect(f.chunk).toHaveBeenCalledTimes(1);
  const [{ bytes }] = await f.replica.read<{ bytes: number }>("SELECT bytes FROM download_pages");
  expect(bytes).toBeGreaterThan(64);
  expect(f.queue.getSnapshot().account.used).toBe(bytes + pdf.length);
});

it("publishes only the last checkpoint, replaces changed rows and removes deleted ones without authoring edits", async () => {
  const f = await setup(async (query) => {
    if (query.has("since")) {
      expect(query.get("since")).toBe("done-2");
      expect(query.has("next")).toBe(false);
      return { ...snapshot(2, []), mode: "delta" };
    }
    if (!query.has("next")) return { ...snapshot(2), cursor: null, next: "more" };
    expect(query.get("next")).toBe("more");
    expect(await f.reads()).toEqual([]);
    expect(await f.annotations()).toEqual([]);
    return snapshot(2, [ink(2)]);
  });
  await f.start();
  expect(f.request).toHaveBeenCalledTimes(3);
  expect(f.request.mock.calls[0]![1].beforeSend).toBe(f.request.mock.calls[1]![1].beforeSend);
  expect(f.request.mock.calls[0]![1].signal).toBe(f.request.mock.calls[1]![1].signal);
  expect(await f.annotations()).toEqual([
    { id: ink(1).id, revision: 1 },
    { id: ink(2).id, revision: 1 },
  ]);
  f.remote.respond = () => snapshot(4, [ink(2, 2)]);
  await f.refresh();
  expect(await f.annotations()).toEqual([{ id: ink(2).id, revision: 2 }]);
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
  expect(await f.commands()).toEqual([]);
  expect(f.chunk).toHaveBeenCalledTimes(1);
  f.remote.respond = () => snapshot(3, []);
  await f.refresh();
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
  expect(f.state()?.status).toBe("incomplete");
});

it.each(["file", "hash", "head", "generation", "reset", "cursor", "cycle", "delta", "duplicate", "anchor", "503"] as const)(
  "rejects an interrupted or inconsistent continuation (%s)",
  async (failure) => {
    const f = await setup((query) => {
      if (!query.has("next")) return { ...snapshot(2), cursor: null, next: "more" };
      const last = snapshot(2, [ink(2)]);
      switch (failure) {
        case "file":
          return { ...last, file: replacement };
        case "hash":
          return { ...last, file: { ...original, sha256: replacement.sha256 } };
        case "head":
          return { ...last, head: 3 };
        case "generation":
          return { ...last, incarnation: "a".repeat(32) };
        case "reset":
          return { status: "reset", incarnation: generation, reason: "file_changed" };
        case "cursor":
          return { ...last, cursor: null };
        case "cycle":
          return { ...last, cursor: null, next: "more" };
        case "delta":
          return { ...last, mode: "delta" };
        case "duplicate":
          return snapshot(2);
        case "anchor":
          return { ...last, annotations: [{ ...ink(2), anchor: {} }] };
        case "503":
          throw new ConnectionError("server_error", { status: 503, retryAfterMs: 5000 });
      }
    });
    await f.start();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(await f.reads()).toEqual([]);
    expect(await f.annotations()).toEqual([]);
    expect(f.state()?.status).toBe("incomplete");
    expect(f.chunk).not.toHaveBeenCalled();
    if (failure === "503") {
      f.remote.respond = () => snapshot();
      f.tick(4999);
      await f.queue.settled();
      expect(f.request).toHaveBeenCalledTimes(2);
      f.tick(1);
      await f.queue.settled();
      expect(f.state()?.status).toBe("ready");
    }
  },
);

it.each(["unpin", "offline", "regrant", "signout"] as const)("fences a late first page and its retry on %s", async (action) => {
  const f = await setup(async (_query, options) => {
    if (action === "unpin") await f.queue.pin(pin, false);
    if (action === "offline") f.network("offline");
    if (action === "signout") f.session(false);
    if (action === "regrant") {
      await catalog(f.replica, [space()], "2");
      f.remote.respond = () => snapshot(3, []);
      await catalog(f.replica, frames, "3");
    }
    expect(() => options.beforeSend!.checkAtDispatch!()).toThrow();
    return { ...snapshot(2), cursor: null, next: "more" };
  });
  await f.start();
  expect(await f.annotations()).toEqual([]);
  expect(f.request).toHaveBeenCalledTimes(action === "regrant" ? 2 : 1);
  if (action === "regrant") expect(await f.reads()).toMatchObject([{ cursor: "done-3" }]);
  else expect(await f.reads()).toEqual([]);
});

it.each(["id", "hash"] as const)("withholds a manifest with the wrong %s and recovers after reading the new file", async (field) => {
  const f = await setup();
  await f.start();
  f.remote.original = field === "id" ? replacement : { ...replacement, id: original.id };
  await f.refresh();
  expect(f.state()?.status).toBe("incomplete");
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  expect(f.chunk).toHaveBeenCalledTimes(1);
  f.remote.respond = () => ({ ...snapshot(0, []), file: f.remote.original });
  f.tick(1001);
  await f.queue.settled();
  expect(f.state()?.status).toBe("ready");
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeNull();
  expect(await readFile((await f.queue.readAsset(pin.id, f.remote.original.id, replacement.sha256))!)).toEqual(changed);
});

it("keeps a newer foreground reconciliation when an older full response finishes late", async () => {
  const f = await setup();
  await f.start();
  const foreground = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => snapshot(4, [ink(1, 4)]),
  } as unknown as AnnotationTransport);
  await foreground.load();
  f.remote.respond = async () => {
    await foreground.pull();
    return snapshot(2, [ink(1, 2)]);
  };
  await f.refresh();
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
  expect(await f.annotations()).toEqual([{ id: ink(1).id, revision: 4 }]);
  expect(f.state()?.status).toBe("incomplete");
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
});

it("rejects a foreground revision older than the already loaded download", async () => {
  const f = await setup(() => snapshot(4, [ink(1, 4)]));
  await f.start();
  const engine = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => snapshot(2, [ink(1, 2)]),
  } as unknown as AnnotationTransport);
  await engine.load();
  await expect(engine.pull()).rejects.toThrow("PDF annotation revision regressed");
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
  expect(await f.annotations()).toEqual([{ id: ink(1).id, revision: 4 }]);
});

it("refuses a gesture before the first read establishes an original", async () => {
  const f = await setup();
  const engine = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => {
      await engine.commit([{ items: [{ id: ink(2).id, color: "red", anchor: { v: 1, pages: [{ page: 1 }], strokes: [] } }] }]);
      return snapshot();
    },
  } as unknown as AnnotationTransport);
  await expect(engine.pull()).rejects.toThrow("Open the file before editing.");
  expect(await f.reads()).toEqual([]);
  expect(await f.commands()).toEqual([]);
});

it("updates confirmed ink under a queued gesture and preserves the published cursor for the next pull", async () => {
  const f = await setup();
  await f.start();
  const read = vi.fn(async () => ({ ...snapshot(2, []), mode: "delta" }));
  const engine = new FileInkSync(f.replica, pin.id, { incarnation: async () => generation, read } as unknown as AnnotationTransport);
  await engine.load();
  const base = engine.view()[0]!;
  await engine.commit([{ replace: base.id, base, items: [{ ...base, color: "red" }] }]);
  const before = await f.commands();
  const changed = vi.fn();
  const detach = engine.subscribe(changed);
  f.remote.respond = () => snapshot(2, [ink(1), ink(2)]);
  await f.refresh();
  await engine.load();
  expect(changed).toHaveBeenCalledOnce();
  expect(engine.getSnapshot()).toMatchObject({ pending: 1, items: [{ id: base.id, color: "red" }, { id: ink(2).id }] });
  expect(read).not.toHaveBeenCalled();
  await engine.pull();
  expect(read).toHaveBeenCalledWith(pin.id, generation, { since: "done-2" }, undefined);
  expect(await f.commands()).toEqual(before);
  expect(engine.getSnapshot().pending).toBe(1);
  detach();
});

it("discards a delayed hydration after a subsequent pin refresh and clears the cached projection on removal", async () => {
  const f = await setup();
  await f.start();
  const engine = new FileInkSync(f.replica, pin.id, {} as AnnotationTransport);
  const changed = vi.fn();
  const detach = engine.subscribe(changed);
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = f.replica.readSnapshot.bind(f.replica);
  const spy = vi.spyOn(f.replica, "readSnapshot").mockImplementationOnce(async (work) => {
    const result = await read(work);
    captured.resolve();
    await release.promise;
    return result;
  });
  const opening = engine.load();
  try {
    await captured.promise;
    f.remote.respond = () => snapshot(2, [ink(2)]);
    await f.refresh();
  } finally {
    release.resolve();
    spy.mockRestore();
  }
  await opening;
  expect(changed).toHaveBeenCalledOnce();
  expect(engine.view().map(({ id }) => id)).toEqual([ink(2).id]);
  await f.queue.pin(pin, false);
  await f.queue.settled();
  await engine.load();
  expect(engine.getSnapshot()).toEqual({ file: null, items: [], pending: 0, failed: 0 });
  detach();
});

it.each(["unknown", "replacement", "same", "revision"] as const)("preserves queued and failed commands and file proof (%s)", async (mode) => {
  const f = await setup();
  if (mode !== "unknown") await f.start();
  await f.replica.write(function* (tx) {
    for (const state of ["queued", "failed"])
      yield* tx.run(
        { table: "file_ink_commands" },
        "INSERT INTO file_ink_commands(id,page_id,annotation_id,type,state,error,created_at) VALUES (?,?,?,'delete',?,'proof',42)",
        [state, pin.id, ink(1).id, state],
      );
  });
  const before = await f.commands();
  const proof = await f.reads();
  if (mode === "replacement") f.remote.original = replacement;
  f.remote.respond = () => ({ ...snapshot(2, mode === "replacement" ? [] : [ink(1, mode === "revision" ? 2 : 1)]), file: f.remote.original });
  if (mode === "unknown") await f.start();
  else await f.refresh();
  expect(await f.commands()).toEqual(before);
  if (mode === "same") {
    expect(f.state()?.status).toBe("ready");
    expect(await f.reads()).toMatchObject([{ cursor: "done-2" }]);
  } else {
    expect(f.state()?.status).toBe("incomplete");
    expect(await f.reads()).toEqual(proof);
  }
  if (mode === "replacement") expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.commands()).toEqual(before);
  if (mode !== "unknown") expect(await f.replica.originalPath(original.sha256)).toBeTruthy();
});

it.each(["floor", "budget", "rollback"] as const)("rolls back confirmed data and metadata together under %s", async (failure) => {
  const f = await setup();
  if (failure === "floor") f.disk(freeSpaceFloor + 5);
  if (failure === "budget") await f.queue.settings({ budget: 5 });
  if (failure === "rollback") {
    const fetch = f.adapter.fetch;
    f.adapter.fetch = async (input) => {
      const result = await fetch(input);
      const publish = result.stage!.publish;
      result.stage!.publish = function* (tx) {
        yield* publish(tx);
        throw new Error("failed after complete projection");
      };
      return result;
    };
  }
  await f.start();
  expect(await f.reads()).toEqual([]);
  expect(await f.annotations()).toEqual([]);
  expect(await f.replica.read("SELECT version,bytes FROM download_pages")).toEqual([{ version: null, bytes: 0 }]);
  expect(f.state()).toEqual({ status: "incomplete", reason: failure === "rollback" ? "network" : failure === "budget" ? "budget" : "free_space" });
  expect(f.chunk).not.toHaveBeenCalled();
});

it("keeps visits passive and removes temporary confirmed data at last close", async () => {
  const f = await setup();
  const pane = f.queue.openReader(pin.id);
  await f.queue.recordOpen(pin.id);
  await f.refresh();
  expect(f.request).not.toHaveBeenCalled();
  pane.load();
  await f.queue.settled();
  expect(f.state()?.status).toBe("ready");
  await f.refresh();
  expect(f.request).toHaveBeenCalledTimes(1);
  pane.close();
  await f.queue.settled();
  expect(await f.reads()).toEqual([]);
  expect(await f.annotations()).toEqual([]);
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
});

it("releases the downloaded projection on revoke, and expiry prevents another transfer on regrant", async () => {
  const f = await setup();
  await f.start();
  await catalog(f.replica, [space()], "2");
  await f.queue.settled();
  expect(await f.reads()).toEqual([]);
  expect(await f.annotations()).toEqual([]);
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  f.tick(recentWindow + 1);
  await f.queue.settled();
  await catalog(f.replica, frames, "3");
  await f.queue.settled();
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("fences a delayed staged PDF when a source denies a still-catalogued favorite, then loads under fresh evidence", async () => {
  const f = await setup();
  const database = { ...page("source"), kind: "database" as const };
  const row = { ...frames[1]!, ...page(pin.id), kind: "row" as const, parentId: database.id, pageType: "file" as const };
  const favorite = { type: "favorite" as const, pageId: row.id, order: 0 };
  const shared = [space(), database, row, favorite];
  await catalog(f.replica, shared, "2");
  const requested = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ReturnType<typeof snapshot>>();
  f.remote.respond = () => {
    requested.resolve();
    return reply.promise;
  };
  const loading = f.start();
  try {
    await requested.promise;
    await f.replica.write((tx) => fenceReferencedInk(tx, database.id));
    const cold = new FileInkSync(f.replica, row.id, {} as AnnotationTransport);
    await cold.load();
    expect(cold.getSnapshot().file).toBeNull();
  } finally {
    reply.resolve(snapshot());
    await loading;
  }
  expect(f.request).toHaveBeenCalledOnce();
  expect(f.chunk).not.toHaveBeenCalled();
  expect(await f.reads()).toEqual([]);
  expect(await f.queue.readAsset(row.id, original.id, original.sha256)).toBeNull();

  f.remote.respond = () => snapshot(2, [ink(2)]);
  await withCatalogRead(f.replica, (read) =>
    replaceCatalog(
      f.replica,
      "session",
      { incarnation: generation, seq: "3", frameCount: shared.length + 1, proof: "x".repeat(43) },
      [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, ...shared],
      now,
      false,
      read,
    ),
  );
  await f.queue.settled();
  expect(f.state()).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
  expect(await f.annotations()).toEqual([{ id: ink(2).id, revision: 1 }]);
  expect(await f.queue.readAsset(row.id, original.id, original.sha256)).toBeTruthy();
});

it("retains a verified picker copy passively, preserves its receipt and leaves an independent owner on removal", async () => {
  const f = await setup();
  const staged = await f.replica.createStaging();
  await f.replica.appendStaging(staged, pdf);
  const file = { hash: original.sha256, size: pdf.length };
  await f.replica.publishBlob(staged, { ...file, owner: "outside-downloads" });
  await f.replica.write(function* (tx) {
    yield* keepCreatedFile(tx, generation, pin.id, original.id, file, 1);
    yield* tx.run({ table: "file_page_outbox" }, "INSERT INTO file_page_outbox(id,generation,intent,receipt,sent_at,attempts) VALUES ('create',?,?,?,42,3)", [
      generation,
      JSON.stringify({ file }),
      JSON.stringify({ pageId: pin.id, attachmentId: original.id }),
    ]);
  });
  const receipt = () => f.replica.read("SELECT * FROM file_page_outbox");
  const before = await receipt();
  await f.refresh();
  const path = await f.queue.readAsset(pin.id, original.id, original.sha256);
  expect(path).toBeTruthy();
  expect(f.request).not.toHaveBeenCalled();
  await f.start();
  expect(f.state()?.status).toBe("ready");
  expect(f.chunk).not.toHaveBeenCalled();
  f.remote.respond = () => ({ ...snapshot(2, []), file: replacement });
  f.remote.original = replacement;
  await f.refresh();
  expect(f.state()?.status).toBe("incomplete");
  expect(await receipt()).toEqual(before);
  expect(await f.reads()).toMatchObject([{ file_id: original.id }]);
  await f.replica.write((tx) => tx.run({ table: "file_page_outbox" }, "DELETE FROM file_page_outbox"));
  await f.queue.removeDownloads(pin);
  await f.queue.settled();
  expect(await f.reads()).toEqual([]);
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  expect(await f.replica.originalPath(original.sha256)).toBe(path);
});

it("never publishes an old range after the foreground switches identity during the transfer", async () => {
  const f = await setup();
  const oldChunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    const bytes = await oldChunk(...args);
    f.wire.chunk = oldChunk;
    await f.replica.write((tx) =>
      tx.run({ table: "file_ink_reads", key: pin.id }, "UPDATE file_ink_reads SET file_id=?, file_sha256=?, cursor='foreground' WHERE page_id=?", [
        replacement.id,
        replacement.sha256,
        pin.id,
      ]),
    );
    f.remote.respond = () => {
      throw new ConnectionError("offline");
    };
    return bytes;
  };
  await f.start();
  expect(f.state()?.status).toBe("incomplete");
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  expect(await f.reads()).toMatchObject([{ cursor: "foreground", file_id: replacement.id }]);
  expect(await f.replica.read("SELECT asset_id FROM download_assets WHERE verified = 1")).toEqual([]);
});

it("withholds the previous original when a replacement continuation fails and observes Retry-After", async () => {
  const f = await setup();
  await f.start();
  f.remote.respond = (query) => {
    if (query.has("next")) throw new ConnectionError("server_error", { status: 503, retryAfterMs: 5000 });
    return { ...snapshot(2, [{ ...ink(2), attachmentId: replacement.id, fileSha: replacement.sha256 }]), file: replacement, cursor: null, next: "more" };
  };
  await f.refresh();
  expect(await f.reads()).toMatchObject([{ file_id: original.id, cursor: "done-1" }]);
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  expect(f.state()?.status).toBe("incomplete");
  f.tick(4999);
  await f.queue.settled();
  expect(f.request).toHaveBeenCalledTimes(3);
});

it("starts neither request while offline and resumes the pin when the server returns", async () => {
  const f = await setup();
  f.network("offline");
  await f.start();
  expect(f.request).not.toHaveBeenCalled();
  expect(f.chunk).not.toHaveBeenCalled();
  f.network("online");
  await f.queue.settled();
  expect(f.state()?.status).toBe("ready");
});

it("keeps a separately authorized attachment available without treating it as the current PDF", async () => {
  const f = await setup();
  await f.start();
  f.remote.respond = () => ({ ...snapshot(0, []), file: replacement });
  f.remote.original = replacement;
  f.wire.manifest = async () => [original, replacement].map(({ id, sha256 }) => ({ id, hash: sha256, size: pdf.length, reason: null }));
  await f.refresh();
  expect(f.state()?.status).toBe("ready");
  expect(await f.queue.readAsset(pin.id, original.id)).toBeTruthy();
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeNull();
  expect(await f.queue.readAsset(pin.id, replacement.id, replacement.sha256)).toBeTruthy();
});

it("bounds a sequence of unique continuations without publishing a prefix", async () => {
  let index = 0;
  const f = await setup(() => ({ ...snapshot(1000, [ink(++index)]), cursor: null, next: "page-" + index }));
  await f.start();
  expect(index).toBe(128);
  expect(f.state()).toEqual({ status: "incomplete", reason: "integrity" });
  expect(await f.reads()).toEqual([]);
  expect(await f.annotations()).toEqual([]);
});

it.each(["space", "page"] as const)("upgrades a historical %s pin and adopts its existing verified original on restart", async (kind) => {
  const f = await setup(
    () => snapshot(),
    false,
    async (root) => {
      const prefix = replicaMigrations.slice(
        0,
        replicaMigrations.findIndex(({ id }) => id === 302),
      );
      const old = await new ReplicaManager(nodeSql, nodeFiles(root), prefix).open(identity);
      try {
        await catalog(old, frames);
        const stage = await old.createStaging();
        await old.appendStaging(stage, pdf);
        await old.publishBlob(stage, { hash: original.sha256, size: pdf.length, owner: "download:" + pin.id });
        await old.write(function* (tx) {
          yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES (?,?)", [kind, kind === "space" ? "w" : pin.id]);
          yield* tx.run(
            { table: "download_pages" },
            "INSERT INTO download_pages(page_id,kind,generation,version,body,manifest,checked_at) VALUES (?,'file',?,'file',x'',1,0)",
            [pin.id, generation],
          );
          yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id,asset_id,hash,size,verified) VALUES (?,?,?,?,1)", [
            pin.id,
            original.id,
            original.sha256,
            pdf.length,
          ]);
        });
      } finally {
        await old.close();
      }
    },
  );
  expect(f.state()?.status).toBe("ready");
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.chunk).not.toHaveBeenCalled();
  expect(await f.reads()).toMatchObject([{ file_id: original.id, cursor: "done-1" }]);
  expect(await f.annotations()).toHaveLength(1);
  expect(await readFile((await f.queue.readAsset(pin.id, original.id, original.sha256))!)).toEqual(pdf);
});

it.each(["identical", "different"])("checks the foreground projection before finishing a single Load (%s)", async (mode) => {
  const f = await setup();
  const foreground = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => snapshot(1, [{ ...ink(1), color: mode === "identical" ? "blue" : "green" }]),
  } as unknown as AnnotationTransport);
  const failed = vi.fn();
  const pane = f.queue.openReader(pin.id, failed);
  f.remote.respond = async () => {
    await foreground.sync();
    return snapshot();
  };
  pane.load();
  await f.queue.settled();
  expect(f.request).toHaveBeenCalledTimes(1);
  if (mode === "identical") {
    expect(failed).not.toHaveBeenCalled();
    expect(f.state()?.status).toBe("ready");
    expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeTruthy();
    expect(f.chunk).toHaveBeenCalledTimes(1);
  } else {
    expect(failed).toHaveBeenCalledWith("integrity");
    expect(f.chunk).not.toHaveBeenCalled();
    expect(await f.replica.read("SELECT value->>'color' AS color FROM file_ink_annotations")).toEqual([{ color: "green" }]);
  }
  pane.close();
});

it.each(["id", "hash"])("withholds a legacy original after foreground replacement of its %s", async (field) => {
  const f = await setup(() => snapshot(), true);
  await f.start();
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeTruthy();
  const file = field === "id" ? { ...original, id: replacement.id } : { ...original, sha256: replacement.sha256 };
  const foreground = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => ({ ...snapshot(0, []), file }),
  } as unknown as AnnotationTransport);
  await foreground.sync();
  await f.queue.settled();
  expect(f.state()?.status).toBe("incomplete");
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeNull();
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
});

it("only accepts a lower head for a different attachment with identical bytes through an undisplayed queue replacement", async () => {
  const f = await setup(() => snapshot(7));
  await f.start();
  const file = { ...original, id: replacement.id };
  f.remote.original = file;
  f.remote.respond = () => ({ ...snapshot(0, []), file });
  const foreground = new FileInkSync(f.replica, pin.id, { incarnation: async () => generation, read: f.remote.respond } as unknown as AnnotationTransport);
  await expect(foreground.sync()).rejects.toThrow("Reopen this page");
  expect(await f.reads()).toEqual([]);
  await f.refresh();
  expect(f.state()?.status).toBe("ready");
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeNull();
  expect(await f.queue.readAsset(pin.id, file.id, file.sha256)).toBeTruthy();
  expect(await f.reads()).toMatchObject([{ file_id: file.id, cursor: "done-0" }]);
});

it.each(["mounted", "detached"])("does not rebind a %s reader's late gesture to a staged replacement", async (mode) => {
  const f = await setup();
  await f.start();
  const pane = f.queue.openReader(pin.id);
  const engine = new FileInkSync(f.replica, pin.id, {} as AnnotationTransport);
  await engine.load();
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeTruthy();
  if (mode === "detached") pane.close();
  f.remote.original = replacement;
  f.remote.respond = () => ({ ...snapshot(0, []), file: replacement });
  await f.refresh();
  await engine.commit([{ items: [{ ...engine.view()[0]!, id: ink(2).id }] }]);
  expect(await f.commands()).toMatchObject([{ annotation_id: ink(2).id, state: "queued" }]);
  expect(await f.reads()).toMatchObject([{ file_id: original.id, file_sha256: original.sha256 }]);
  expect(f.state()?.status).toBe("incomplete");
  expect(await f.queue.readAsset(pin.id, original.id)).toBeNull();
  expect(await f.replica.originalPath(original.sha256)).toBeTruthy();
  pane.close();
});

it("refuses a foreground adoption or new gesture after an unretained checkpoint was evicted", async () => {
  const f = await setup();
  const pane = f.queue.openReader(pin.id);
  pane.load();
  await f.queue.settled();
  const write = vi.fn();
  const transport = {
    incarnation: async () => generation,
    read: async () => ({ ...snapshot(0, []), file: replacement }),
    write,
  } as unknown as AnnotationTransport;
  const engine = new FileInkSync(f.replica, pin.id, transport);
  await engine.load();
  const item = { ...engine.view()[0]!, id: ink(2).id };
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeTruthy();
  pane.close();
  await f.queue.settled();
  expect(await f.reads()).toEqual([]);
  await expect(new FileInkSync(f.replica, pin.id, transport).sync()).rejects.toThrow("PDF identity changed");
  await expect(engine.commit([{ items: [item] }])).rejects.toThrow("Open the file before editing.");
  expect(write).not.toHaveBeenCalled();
  expect(await f.reads()).toEqual([]);
  expect(await f.commands()).toEqual([]);
});

it("rolls back removal of a matching snapshot and later reclaims it in full", async () => {
  const f = await setup(() => snapshot(2, [ink(2), ink(1)]));
  await f.start();
  const reads = await f.reads();
  const annotations = await f.annotations();
  await expect(
    f.replica.write(function* (tx) {
      yield* removePage(tx, pin.id);
      expect(yield* tx.all("SELECT * FROM file_ink_reads")).toEqual([]);
      expect(yield* tx.all("SELECT * FROM file_ink_annotations")).toEqual([]);
      throw new Error("rollback removal");
    }),
  ).rejects.toThrow("rollback removal");
  expect(await f.reads()).toEqual(reads);
  expect(await f.annotations()).toEqual(annotations);
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeTruthy();
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.reads()).toEqual([]);
  expect(await f.annotations()).toEqual([]);
});

it("keeps an acknowledged PDF edit when the download still owns the same cursor", async () => {
  const f = await setup();
  await f.start();
  const read = vi.fn<AnnotationTransport["read"]>(async () => ({
    status: "page",
    incarnation: generation,
    file: original,
    mode: "delta",
    annotations: [],
    deleted: [],
    cursor: "done-1",
    next: null,
  }));
  const write = vi.fn<AnnotationTransport["write"]>(async (_page, _incarnation, _file, commands, beforeSend) => {
    const dispatch = await beforeSend();
    return dispatch(async () => commands.map(({ id, annotationId }) => ({ id, annotationId, outcome: "applied", revision: 2, deleted: false })));
  });
  const engine = new FileInkSync(f.replica, pin.id, { incarnation: async () => generation, read, write });
  await engine.load();
  const base = engine.view()[0]!;
  await engine.commit([{ replace: base.id, base, items: [{ ...base, color: "red" }] }]);
  await engine.sync();
  expect(read).toHaveBeenCalledExactlyOnceWith(pin.id, generation, { since: "done-1" }, undefined);
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0]![3]).toMatchObject([{ annotationId: base.id, type: "change", baseRev: 1 }]);
  expect(await f.commands()).toEqual([]);

  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  expect(await f.reads()).toMatchObject([{ cursor: "done-1" }]);
  expect(await f.annotations()).toEqual([{ id: base.id, revision: 2 }]);
  await engine.load();
  expect(engine.view()).toEqual([{ ...base, color: "red" }]);
  expect(f.request).toHaveBeenCalledOnce();
});

it("rolls back a replacement if the old reader mounts after stage publication but before COMMIT", async () => {
  const f = await setup();
  await f.start();
  let pane: ReturnType<typeof f.queue.openReader> | undefined;
  f.remote.original = replacement;
  f.remote.respond = () => ({ ...snapshot(0, []), file: replacement });
  const fetch = f.adapter.fetch;
  f.adapter.fetch = async (input) => {
    const result = await fetch(input);
    const publish = result.stage!.publish;
    result.stage!.publish = function* (tx) {
      yield* publish(tx);
      pane = f.queue.openReader(pin.id);
    };
    return result;
  };
  await f.refresh();
  expect(pane).toBeDefined();
  expect(f.state()?.status).toBe("incomplete");
  expect(await f.reads()).toMatchObject([{ file_id: original.id, cursor: "done-1" }]);
  expect(await f.annotations()).toHaveLength(1);
  expect(await f.queue.readAsset(pin.id, original.id, original.sha256)).toBeNull();
  expect(await f.replica.originalPath(original.sha256)).toBeTruthy();
  pane?.close();
});

it("applies paged deltas including a tombstone-only continuation before publishing a stable head", async () => {
  const f = await setup(async (query) => {
    expect(await f.reads()).toEqual([]);
    expect(await f.annotations()).toEqual([]);
    if (query.has("since")) {
      expect(query.has("next")).toBe(false);
      if (query.get("since") === "done-4") return { ...snapshot(4, []), mode: "delta" };
      expect(query.get("since")).toBe("done-2");
      return { ...snapshot(4, [ink(1, 2)]), mode: "delta", cursor: null, next: "more-changes" };
    }
    if (query.get("next") === "more-changes") return { ...snapshot(4, []), mode: "delta", deleted: [{ id: ink(2).id, revision: 2 }] };
    if (query.has("next")) return snapshot(2, [ink(2)]);
    return { ...snapshot(2), cursor: null, next: "more" };
  });
  await f.start();
  expect(f.request).toHaveBeenCalledTimes(5);
  for (const [, options] of f.request.mock.calls) {
    expect(options.beforeSend).toBe(f.request.mock.calls[0]![1].beforeSend);
    expect(options.signal).toBe(f.request.mock.calls[0]![1].signal);
  }
  expect(f.state()?.status).toBe("ready");
  expect(await f.annotations()).toEqual([{ id: ink(1).id, revision: 2 }]);
  expect(await f.reads()).toMatchObject([{ cursor: "done-4" }]);
  expect(await f.commands()).toEqual([]);
});

it.each(["moving", "reset", "regression", "repeated", "duplicate", "wrong file", "same head", "cancel", "capacity"] as const)(
  "does not publish an unproven catch-up (%s)",
  async (mode) => {
    let head = 2;
    const f = await setup(async (query, options) => {
      if (query.has("next")) return snapshot(2, [ink(2)]);
      if (!query.has("since")) return { ...snapshot(2), cursor: null, next: "more" };
      const delta = { ...snapshot(++head, []), mode: "delta" };
      switch (mode) {
        case "moving":
          return { ...delta, annotations: [ink(head)] };
        case "reset":
          return { status: "reset", incarnation: generation, reason: "cursor_pruned" };
        case "regression":
          return { ...delta, head: 1 };
        case "repeated":
          return { ...delta, cursor: "done-2" };
        case "duplicate":
          return { ...delta, annotations: [ink(1, 2)], deleted: [{ id: ink(1).id, revision: 3 }] };
        case "wrong file":
          return { ...delta, file: replacement };
        case "same head":
          return { ...delta, head: 2, annotations: [ink(1, 2)] };
        case "cancel":
          await f.queue.pin(pin, false);
          expect(() => options.beforeSend!.checkAtDispatch!()).toThrow();
          return delta;
        case "capacity":
          f.disk(freeSpaceFloor);
          return { ...delta, head: 2, cursor: "done-2" };
      }
    });
    await f.start();
    expect(f.request).toHaveBeenCalledTimes(mode === "moving" ? 6 : 3);
    if (mode !== "cancel") expect(f.state()?.status).toBe("incomplete");
    if (mode === "capacity") expect(f.state()).toMatchObject({ reason: "free_space" });
    expect(await f.annotations()).toEqual([]);
    expect(await f.reads()).toEqual([]);
    expect(f.chunk).not.toHaveBeenCalled();
  },
);

it("shares the 32 MiB row limit across the full read and catch-up", async () => {
  const native = { format: "pencilkit", data: "A".repeat(2_000_000) };
  const large = (n: number) => ({ ...ink(n), anchor: { ...ink(n).anchor, native } });
  let index = 0;
  const f = await setup((query) => {
    if (query.has("since")) return { ...snapshot(17, [large(17)]), mode: "delta" };
    const part = snapshot(16, [large(++index)]);
    return index === 16 ? part : { ...part, cursor: null, next: "next-" + index };
  });
  await f.start();
  expect(f.request).toHaveBeenCalledTimes(17);
  expect(f.state()).toEqual({ status: "incomplete", reason: "integrity" });
  expect(await f.annotations()).toEqual([]);
  expect(await f.reads()).toEqual([]);
  expect(f.chunk).not.toHaveBeenCalled();
});
