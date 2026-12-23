import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import type { ConnectionClient, RequestOptions } from "../../src/connection/client";
import { noRetry } from "../../src/downloads/model";
import { DownloadFenced } from "../../src/downloads/store";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { downloadWire, type BodyRequest } from "../../src/downloads/wire";
import { invalidateInk } from "../../src/ink/sync/cache";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { SURFACE_LIMITS, type SurfaceItem, type SurfaceManifest, type SurfaceItemsPage } from "../../src/reuse/surface";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { applyChanges, readFrames } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, fixture, generation, identity, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
function directory() {
  const root = makeTestTempDir("nibloft-surface-download-");
  cleanup.push(() => removeTestTempDir(root));
  return root;
}
const id = randomUUID();
const pin = { kind: "page", id } as const;
const frame = { ...page(id), pageType: "whiteboard" } as const;
const account = { issuer: identity.canonicalOrigin, userId: identity.accountId, instanceId: identity.instanceId };
const date = new Date(now).toISOString();
const payload = { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" };
const item = (order: string): SurfaceItem => ({
  order,
  rev: 1,
  id: randomUUID(),
  scopeId: id,
  payload,
  type: "stroke",
  bounds: [0, 0, 1, 1],
  createdAt: date,
  updatedAt: date,
});
const frames = [space(), frame];

async function open(root = directory(), seed = true, kind: "notebook" | "whiteboard" = "whiteboard") {
  const f = await fixture(root);
  cleanup.push(f.close);
  if (seed) await catalog(f.replica, [space(), { ...frame, pageType: kind }]);
  const items = [item("a0"), item("a1")];
  const manifest: SurfaceManifest = {
    pageId: id,
    pageType: "whiteboard",
    schemaVersion: 1,
    epoch: { incarnation: generation, generation: 1 },
    seq: 3,
    lowWater: 0,
    scopes: [
      {
        id,
        kind: "board",
        order: "a0",
        height: null,
        paper: null,
        rev: 1,
        seq: 1,
        itemSeq: 3,
        itemCount: 2,
        createdAt: date,
        updatedAt: date,
        deletedAt: null,
      },
    ],
    limits: SURFACE_LIMITS,
    actions: { edit: true },
    itemTypes: ["stroke"],
  };
  if (kind === "notebook") {
    manifest.pageType = kind;
    manifest.scopes = ["a0", "a1", "a2"].map((order) => ({
      ...manifest.scopes[0]!,
      id: randomUUID(),
      kind: "sheet",
      order,
      height: 1300,
      paper: { kind: "grid", spacing: 22 },
      itemCount: 1,
    }));
    items.splice(0, items.length, ...manifest.scopes.map((scope) => ({ ...item("a0"), scopeId: scope.id })));
  }
  const page = (last: boolean): SurfaceItemsPage => ({
    scopeId: id,
    epoch: manifest.epoch,
    mode: "full",
    deleted: [],
    items: [items[last ? 1 : 0]!],
    ...(last ? { cursor: manifest.seq, next: null } : { cursor: null, next: "next-token" }),
  });
  const sent: string[] = [];
  const hooks = {
    enabled: true,
    before: async (_part: string) => {},
    reply: async (_part: string, value: SurfaceManifest | SurfaceItemsPage): Promise<unknown> => value,
    retry: false,
  };
  const request = vi.fn(async (path: string, opts: RequestOptions) => {
    const part = path.endsWith("/manifest") ? "manifest" : path.endsWith("?next=next-token") ? "last" : "first";
    const dispatch = async () => {
      const guarded = await opts.beforeSend!();
      await hooks.before(part);
      const start = async () => {
        opts.beforeSend!.checkAtDispatch!();
        sent.push(part);
        const sheet = kind === "notebook" && manifest.scopes.find((scope) => path.includes("/scopes/" + scope.id + "/"));
        const value = sheet
          ? { ...page(true), scopeId: sheet.id, items: items.filter((row) => row.scopeId === sheet.id) }
          : part === "manifest"
            ? manifest
            : page(part === "last");
        return hooks.reply(part, structuredClone(value));
      };
      return typeof guarded === "function" ? guarded(start) : start();
    };
    let data = await dispatch();
    if (hooks.retry && part === "last") data = await dispatch();
    return { status: 200, notModified: false, data, etag: "etag" };
  });
  const client = {
    pinAccount: async () => ({ request }),
    getSnapshot: () => ({ profiles: [{ profile: { ...account, descriptor: { operations: { surfaces: { read: hooks.enabled } } } } }] }),
  } as unknown as ConnectionClient;
  f.wire.bodies = downloadWire(client, account, surfaceDownloaders(f.replica, client, account)).bodies;
  const adapter = f.wire.bodies.get(kind)!;
  const read = async () => {
    const reader = new SurfaceInkSync(f.replica, id, { manifest: vi.fn(), items: vi.fn(), ops: vi.fn() });
    await reader.load();
    return reader.getSnapshot();
  };
  const select = async (on = true) => {
    await f.queue.pin(pin, on);
    await f.queue.settled();
  };
  return { ...f, manifest, items, page, hooks, request, sent, read, adapter, select };
}

it("upgrades the 302 missing-adapter pin via 303, waits for connectivity and releases only the unchanged owned copy", async () => {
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
    await catalog(old, frames);
    await old.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES('space','w')");
      yield* tx.run(
        { table: "download_pages" },
        `INSERT INTO download_pages(page_id,kind,generation,manifest,checked_at,attempts,retry_at,reason)
      VALUES(?,'whiteboard',?,1,?,1,?,'body_unavailable')`,
        [id, generation, now, noRetry],
      );
    });
  } finally {
    await old.close();
  }
  const f = await open(root, false);
  f.network("offline");
  await f.queue.settled();
  expect(f.sent).toEqual([]);
  expect(await f.replica.read("SELECT missing_adapter FROM download_pages")).toEqual([{ missing_adapter: 1 }]);
  f.network("online");
  await f.queue.settled();
  expect(f.sent).toEqual(["manifest", "first", "last", "manifest"]);
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  expect((await f.read()).items.map((row) => row.id)).toEqual(f.items.map((i) => i.id));
  await f.close();
  const cold = await open(root, false);
  cold.network("offline");
  await cold.queue.pin({ kind: "space", id: "w" }, false);
  await cold.queue.settled();
  expect(await cold.read()).toMatchObject({ items: [], scopes: [], manifest: null });
  expect(await cold.replica.read("SELECT * FROM surface_ink_cursors")).toEqual([]);
  const pane = cold.queue.openReader(id);
  await cold.queue.recordOpen(id);
  cold.network("online");
  cold.tick(86400000);
  await cold.queue.settled();
  pane.close();
  expect(cold.sent).toEqual([]);
});

it.each(["unpin", "move", "revoke", "online", "feature", "retry"] as const)("rechecks the same authorization at continuation dispatch (%s)", async (reason) => {
  const f = await open();
  f.hooks.retry = reason === "retry";
  f.hooks.before = async (part) => {
    if (part !== "last" || (reason === "retry" && !f.sent.includes("last"))) return;
    if (reason === "move") await catalog(f.replica, [space(), space("other"), { ...frame, workspaceId: "other" }], "2");
    else if (reason === "revoke") await catalog(f.replica, [space()], "2");
    else if (reason === "online") f.network("offline");
    else if (reason === "feature") f.hooks.enabled = false;
    else await f.queue.pin(pin, false);
  };
  await f.queue.pin(reason === "move" ? { kind: "space", id: "w" } : pin, true);
  await f.queue.settled();
  expect(f.sent).toEqual(reason === "retry" ? ["manifest", "first", "last"] : ["manifest", "first"]);
  const opts = f.request.mock.calls.map(([, o]) => o);
  expect(opts).toHaveLength(3);
  for (const o of opts) {
    expect(o.beforeSend).toBe(opts[0]!.beforeSend);
    expect(o.signal).toBeInstanceOf(AbortSignal);
    expect(o.signal).toBe(opts[0]!.signal);
    expect(o.maxResponseBytes).toBe(SURFACE_LIMITS.readPageBytes);
    expect(o.method ?? "GET").toBe("GET");
  }
  expect((await f.read()).manifest).toBeNull();
  expect(f.queue.getStatuses().get(id)).not.toBe("ready");
});

it.each(["head", "epoch", "scope", "count", "cursor", "duplicate", "loop", "tombstone", "malformed", "interrupted"] as const)(
  "rejects an unstable or incomplete read (%s) before publication",
  async (reason) => {
    const f = await open();
    f.hooks.reply = async (part, value) => {
      if (reason === "head" && part === "manifest" && f.sent.length > 1) return { ...value, seq: 4 };
      if (part !== "last") return value;
      switch (reason) {
        case "epoch":
          return { ...value, epoch: { ...f.manifest.epoch, generation: 2 } };
        case "scope":
          return { ...value, scopeId: randomUUID() };
        case "count":
          return { ...value, items: [] };
        case "cursor":
          return { ...value, cursor: 4 };
        case "duplicate":
          return { ...value, items: [f.items[0]] };
        case "loop":
          return { ...value, next: "next-token", cursor: null };
        case "tombstone":
          return { ...value, deleted: [{ id: f.items[0]!.id, rev: 2 }] };
        case "malformed":
          return { ...value, items: [{ ...f.items[1], payload: { data: "AAAA" } }] };
        case "interrupted":
          throw new Error("offline");
        default:
          return value;
      }
    };
    await f.select();
    expect(f.queue.getStatuses().get(id)).toBe("incomplete");
    expect(await f.replica.read("SELECT version,bytes FROM download_pages")).toEqual([{ version: null, bytes: 0 }]);
    expect(await f.read()).toMatchObject({ items: [], manifest: null });
  },
);

it("keeps a note, shape or text a newer version writes (an unknown shape kind, fields it doesn't have) instead of refusing the board", async () => {
  const f = await open();
  // A newer browser's shape kind, and a text without fields today's rules require: the iPad keeps both as they are
  // (it shows them as placeholders and never changes them), as the live pull does. A stroke is still checked whole.
  f.items[0] = { ...f.items[0]!, type: "shape", payload: { shape: "star", rect: [0, 0, 10, 10], stroke: { color: "red", width: 3 }, points: 5 } };
  f.items[1] = { ...f.items[1]!, type: "text", payload: { text: "Newer", anchor: [1, 2] } };
  await f.select();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  const kept = (await f.read()).items.map(({ id: itemId, type, payload: body }) => ({ id: itemId, type, payload: body }));
  expect(kept.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
    f.items.map(({ id: itemId, type, payload: body }) => ({ id: itemId, type, payload: body })).sort((a, b) => a.id.localeCompare(b.id)),
  );
});

it("accepts identical foreground reconciliation during Load without sending edits or failing the pane", async () => {
  const f = await open();
  const failed = vi.fn();
  const pane = f.queue.openReader(id, failed);
  const ops = vi.fn();
  f.hooks.reply = async (part, value) => {
    if (part === "last") {
      const foreground = new SurfaceInkSync(f.replica, id, {
        manifest: async () => ({ notModified: false, manifest: f.manifest, etag: "etag" }),
        items: async (_id, _scope, q) => f.page(!!q.next),
        ops,
      });
      await foreground.load();
      await foreground.pull();
    }
    return value;
  };
  pane.load();
  await f.queue.settled();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  expect(failed).not.toHaveBeenCalled();
  expect(ops).not.toHaveBeenCalled();
  pane.close();
});

it.each(["ack", "revision", "payload", "head"] as const)(
  "does not regress or evict newer foreground state after a simultaneous refresh (%s)",
  async (reason) => {
    const f = await open();
    await f.select();
    const extra = randomUUID();
    f.hooks.reply = async (part, value) => {
      if (part === "last")
        await f.replica.write(function* (tx) {
          if (reason === "ack")
            yield* tx.run({ table: "surface_ink_items" }, `INSERT INTO surface_ink_items VALUES(?,?,?,'stroke','a2',1,?)`, [
              id,
              extra,
              id,
              JSON.stringify(payload),
            ]);
          if (reason === "revision") yield* tx.run({ table: "surface_ink_items" }, "UPDATE surface_ink_items SET rev=2");
          if (reason === "payload") yield* tx.run({ table: "surface_ink_items" }, "UPDATE surface_ink_items SET payload=json_set(payload,'$.remote',1)");
          if (reason === "head") yield* tx.run({ table: "surface_ink_heads" }, "UPDATE surface_ink_heads SET manifest=json_set(manifest,'$.seq',4)");
        });
      return value;
    };
    f.tick(300001);
    await f.queue.settled();
    const current = await f.read();
    if (reason === "ack") expect(current.items.map((i) => i.id)).toContain(extra);
    if (reason === "revision") expect(current.items[0]!.rev).toBe(2);
    if (reason === "payload") expect(current.items[0]!.payload.remote).toBe(1);
    if (reason === "head") expect(current.manifest?.seq).toBe(4);
    expect(f.queue.getStatuses().get(id)).toBe("incomplete");
    // The next stale reply can now start *after* the foreground commit.
    f.hooks.reply = async (_part, value) => value;
    f.tick(300001);
    await f.queue.settled();
    expect(await f.read()).toEqual(current);
    await f.select(false);
    expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
    expect(await f.read()).toEqual(current);
  },
);

it.each(["failed", "queued", "unbound"] as const)("keeps %s work byte-identical across pin refresh and epoch replacement", async (state) => {
  const f = await open();
  if (state !== "unbound") await f.select();
  const op = { op: "create", item: item("a3") };
  await f.replica.write((tx) =>
    tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops(op_id,page_id,mutations,frozen,state,created_at) VALUES(?,?,?,?,?,?)", [
      randomUUID(),
      id,
      JSON.stringify([op]),
      state === "unbound" ? null : JSON.stringify({ ...f.manifest.epoch, baseSeq: 3 }),
      state === "failed" ? "failed" : "queued",
      now,
    ]),
  );
  const journal = () => f.replica.read("SELECT * FROM surface_ink_ops");
  const original = await journal();
  // Opening an orphan through the foreground engine can trigger recovery.
  // Inspect its SQL rows directly so only the downloader runs in this case.
  const projection = () => (state === "unbound" ? f.replica.read("SELECT * FROM surface_ink_heads") : f.read());
  const before = await projection();
  if (state !== "unbound") {
    f.tick(300001);
    await f.queue.settled();
    expect(f.queue.getStatuses().get(id)).toBe("ready");
    expect(await journal()).toEqual(original);
  }
  f.manifest.epoch.generation++;
  if (state === "unbound") await f.select();
  else f.tick(300001);
  await f.queue.settled();
  expect(f.queue.getStatuses().get(id)).toBe("incomplete");
  expect(await journal()).toEqual(original);
  expect(await projection()).toEqual(before);
  await f.select(false);
  expect(await journal()).toEqual(original);
  expect(await projection()).toEqual(before);
});

it("replaces a clean epoch only after the last editor closes and refuses to roll it back", async () => {
  const f = await open();
  await f.select();
  const pane = f.queue.openReader(id);
  f.manifest.epoch.generation++;
  f.items[0] = item("a0");
  f.tick(300001);
  await f.queue.settled();
  expect((await f.read()).manifest?.epoch.generation).toBe(1);
  pane.close();
  f.tick(300001);
  await f.queue.settled();
  const replacement = await f.read();
  expect(replacement.manifest?.epoch.generation).toBe(2);
  expect(replacement.items[0]!.id).toBe(f.items[0]!.id);
  f.manifest.epoch.generation--;
  f.tick(300001);
  await f.queue.settled();
  expect(await f.read()).toEqual(replacement);
});

it.each(["notebook", "whiteboard"] as const)("opens a pinned %s offline for the first time after restart", async (kind) => {
  const root = directory();
  const f = await open(root, true, kind);
  await f.select();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  await f.close();

  const cold = await open(root, false, kind);
  cold.network("offline");
  await cold.queue.settled();
  const state = await cold.read();
  expect(state.manifest?.pageType).toBe(kind);
  expect(state.scopes.map((scope) => scope.id)).toEqual(f.manifest.scopes.map((scope) => scope.id));
  expect(state.items.map((row) => row.id).sort()).toEqual(f.items.map((row) => row.id).sort());
  expect(state.pending).toBe(0);
  expect(cold.sent).toEqual([]);
});

it("reserves the whole UTF-8 feature projection and rolls interrupted replacement back with metadata", async () => {
  const f = await open();
  f.items[0]!.payload = { ...payload, label: "軌跡" };
  await f.queue.settings({ budget: 1 });
  await f.select();
  const size = f.queue.getSnapshot().pinnedBytes;
  const headBytes = Buffer.byteLength(id + JSON.stringify(f.manifest) + "etag");
  const cursorBytes = Buffer.byteLength(id + id + generation) + 16;
  const rows = f.items.map((row) => Buffer.byteLength(id + row.id + row.scopeId + row.order + row.type + JSON.stringify(row.payload)) + 8);
  expect(size).toBe(1 + headBytes + cursorBytes + rows[0]! + rows[1]!);
  expect((await f.read()).manifest).toBeNull();
  await f.queue.settings({ budget: size });
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.used).toBe(size);
  const before = await f.read();
  expect(before.items).toHaveLength(2);
  const metadata = () => f.replica.read("SELECT version,hex(body) AS owner,bytes FROM download_pages");
  const old = await metadata();
  f.manifest.seq++;
  f.items[0] = item("a0");
  const interrupted = vi.fn();
  const fetch = f.adapter.fetch;
  f.adapter.fetch = async (input: BodyRequest) => {
    const body = await fetch(input);
    const stage = body.stage!;
    body.stage = {
      bytes: stage.bytes,
      *publish(tx) {
        yield* stage.publish(tx);
        interrupted();
        throw new Error("interrupted");
      },
    };
    return body;
  };
  f.tick(300001);
  await f.queue.settled();
  expect(f.queue.getStatuses().get(id)).toBe("incomplete");
  expect(await f.read()).toEqual(before);
  expect(interrupted).toHaveBeenCalledOnce();
  expect(await metadata()).toEqual(old);
});

it("rolls back confirmed rows when the surface capability disappears just before COMMIT", async () => {
  const f = await open();
  const fetch = f.adapter.fetch;
  const wrote = vi.fn();
  f.adapter.fetch = async (input) => {
    const body = await fetch(input);
    const stage = body.stage!;
    body.stage = {
      bytes: stage.bytes,
      *publish(tx) {
        yield* stage.publish(tx);
        wrote();
        f.hooks.enabled = false;
      },
    };
    return body;
  };
  await f.select();
  expect(wrote).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT version,bytes FROM download_pages")).toEqual([{ version: null, bytes: 0 }]);
  expect(await f.read()).toMatchObject({ items: [], manifest: null });
});

it("fences an old response even if a revoked catalog grant returns before publication", async () => {
  const f = await open();
  f.hooks.reply = async (part, value) => {
    if (part === "manifest" && f.sent.length > 1) {
      await catalog(f.replica, [space()], "2");
      await catalog(f.replica, frames, "3");
      f.network("offline");
    }
    return value;
  };
  await f.select();
  expect(await f.read()).toMatchObject({ items: [], manifest: null });
  expect(await f.replica.read("SELECT version FROM download_pages WHERE version IS NOT NULL")).toEqual([]);
});

it("refuses a response for another server incarnation", async () => {
  const f = await open();
  f.manifest.epoch.incarnation = "a".repeat(32);
  await f.select();
  expect(f.sent).toEqual(["manifest"]);
  expect(f.queue.getStatuses().get(id)).toBe("incomplete");
  expect(await f.read()).toMatchObject({ items: [], manifest: null });
});

it("continues at the same token after a bounded server rate window", async () => {
  const f = await open();
  f.hooks.reply = async (part, value) => {
    if (part === "last" && f.sent.length === 3) throw new ConnectionError("throttled", { retryAfterMs: 5 });
    return value;
  };
  await f.select();
  expect(f.sent).toEqual(["manifest", "first", "last", "last", "manifest"]);
  expect(f.queue.getStatuses().get(id)).toBe("ready");
});

it("cancels the rate window on unpin without dispatching a retry", async () => {
  const f = await open();
  const waiting = Promise.withResolvers<void>();
  f.hooks.reply = async (part, value) => {
    if (part === "last") {
      waiting.resolve();
      throw new ConnectionError("throttled", { retryAfterMs: 60000 });
    }
    return value;
  };
  await f.queue.pin(pin, true);
  await waiting.promise;
  await f.select(false);
  expect(f.sent).toEqual(["manifest", "first", "last"]);
  expect(await f.read()).toMatchObject({ items: [], manifest: null });
});

it.each([false, true])("requires a current source projection through dispatch of a pinned row (source tracked %s)", async (tracked) => {
  const f = await open(directory(), false);
  await catalog(f.replica, [space(), { ...page("db"), kind: "database" }]);
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "database_selections" },
      "INSERT INTO database_selections(key,database_id,session,generation,position,state) VALUES(?, 'db', 'session', ?, 'position', ?)",
      [JSON.stringify(["db", null, null, null]), generation, JSON.stringify({ watermark: { incarnation: generation }, staleDependencies: [] })],
    );
    yield* tx.run(
      { table: "database_frames" },
      `INSERT INTO database_frames(selection,key,kind,subject,source,body,bytes)
       VALUES(?, 'schema', 'schema', 'db', 'db', '{"properties":[]}', 17), (?, 'row', 'row', ?, 'db', ?, 45)`,
      [JSON.stringify(["db", null, null, null]), JSON.stringify(["db", null, null, null]), id, JSON.stringify({ row: { id, pageType: "whiteboard", title: "Row" } })],
    );
    if (tracked) yield* tx.run({ table: "ink_sources" }, "INSERT INTO ink_sources VALUES (?, 'db')", [id]);
  });
  f.hooks.before = async (part) => {
    if (part !== "last") return;
    await f.replica.write((tx) => tx.run({ table: "database_selections" }, "UPDATE database_selections SET fence=fence+1"));
    f.network("offline");
  };
  await f.select();
  expect(f.sent).toEqual(["manifest", "first"]);
  expect((await f.read()).manifest).toBeNull();

  f.hooks.before = async () => {};
  f.network("online");
  await f.queue.settled();
  expect(await f.replica.read("SELECT * FROM ink_sources")).toEqual([{ page_id: id, database_id: "db" }]);
  expect((await f.read()).manifest).toMatchObject({ pageId: id });

  expect(f.queue.getStatuses().get(id)).toBe("ready");
  const count = f.sent.length;
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "ink_sources" }, "UPDATE ink_sources SET database_id='elsewhere'");
    invalidateInk(tx, id);
  });
  await f.queue.settled();
  expect(f.sent).toHaveLength(count);
  expect(f.queue.getStatuses().get(id)).toBe("incomplete");
  expect(await f.replica.read("SELECT page_id FROM surface_ink_heads")).toEqual([{ page_id: id }]);
});

it.each(["notebook", "whiteboard"] as const)("invalidates a pin on an interrupted %s foreground pull and repairs it once", async (kind) => {
  const root = directory();
  const f = await open(root, true, kind);
  await f.select();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  const { manifest, items } = f;
  const scope = manifest.scopes[0]!;
  manifest.seq++;
  if (kind === "notebook") {
    const sheet = { ...scope, id: randomUUID(), order: "a3", itemSeq: manifest.seq };
    manifest.scopes.push(sheet);
    items.push({ ...item("a0"), scopeId: sheet.id });
  } else {
    scope.itemSeq = manifest.seq;
    items[0] = item("a0");
  }
  const transport = {
    manifest: async () => ({ notModified: false as const, manifest, etag: "etag" }),
    items: async () => {
      f.network("offline");
      throw new Error("interrupted");
    },
    ops: vi.fn(),
  };
  const engine = new SurfaceInkSync(f.replica, id, transport);
  await engine.load();
  await expect(engine.pull()).rejects.toThrow("interrupted");
  await f.queue.settled();
  expect(await f.replica.read("SELECT hex(body) AS owner FROM download_pages")).toEqual([{ owner: "00" }]);
  expect(f.queue.getStatuses().get(id)).toBe("stale");
  await f.close();

  const cold = await open(root, false, kind);
  cold.network("offline");
  await cold.queue.settled();
  const reader = new SurfaceInkSync(cold.replica, id, transport);
  await reader.load();
  const last = reader.getSnapshot().manifest!.scopes.at(-1)!;
  if (kind === "notebook") {
    expect(last.itemCount).toBe(1);
    expect(reader.getSnapshot().items.filter((row) => row.scopeId === last.id)).toHaveLength(0);
    expect(reader.getSnapshot().scopes).toHaveLength(3);
  }
  expect(cold.queue.getStatuses().get(id)).toBe("stale");
  Object.assign(cold.manifest, manifest);
  cold.items.splice(0, cold.items.length, ...items);
  cold.network("online");
  await cold.queue.settled();
  expect(cold.sent.filter((s) => s === "manifest")).toHaveLength(2);
  expect(cold.queue.getStatuses().get(id)).toBe("ready");
  expect((await cold.read()).items.map((row) => row.id).sort()).toEqual(items.map((row) => row.id).sort());
  await reader.load();
  expect(reader.getSnapshot()).toEqual(await cold.read());
  const sent = cold.sent.length;
  await reader.pull();
  cold.tick(60000);
  await cold.queue.settled();
  expect(cold.sent).toHaveLength(sent);
  expect(cold.queue.getStatuses().get(id)).toBe("ready");
});

it.each(["clean", "draw"] as const)("retains three open sheets across unpin until the last pane closes (%s)", async (mode) => {
  const root = directory();
  const f = await open(root, true, "notebook");
  const engine = new SurfaceInkSync(f.replica, id, {
    manifest: async () => ({ notModified: false, manifest: f.manifest, etag: "etag" }),
    items: async (_id, scopeId) => ({ ...f.page(true), scopeId, items: f.items.filter((row) => row.scopeId === scopeId) }),
    ops: vi.fn(),
  });
  const a = f.queue.openReader(id);
  const b = f.queue.openReader(id);
  await engine.load();
  await engine.pull();
  await f.select();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  f.network("offline");
  a.close();
  await f.select(false);
  expect((await f.read()).scopes).toHaveLength(3);
  const stroke = { id: randomUUID(), payload };
  if (mode === "draw") await engine.commit(f.manifest.scopes[1]!.id, [{ items: [stroke] }]);
  b.close();
  await f.queue.settled();
  await f.close();
  const cold = await open(root, false, "notebook");
  cold.network("offline");
  await cold.queue.settled();
  const state = await cold.read();
  expect([state.scopes.length, state.items.length, state.pending]).toEqual(mode === "draw" ? [3, 4, 1] : [0, 0, 0]);
  if (mode === "draw") expect(state.items.map((row) => row.id).sort()).toEqual([...f.items.map((row) => row.id), stroke.id].sort());
  cold.network("online");
  cold.tick(600000);
  await cold.queue.settled();
  expect(cold.sent).toEqual([]);
});

it("fences an old foreground item page when a full board commits first", async () => {
  const f = await open();
  await f.select();
  const old = structuredClone(f.manifest);
  old.seq++;
  old.scopes[0]!.itemSeq = old.seq;
  const waiting = Promise.withResolvers<void>();
  const response = Promise.withResolvers<SurfaceItemsPage>();
  const engine = new SurfaceInkSync(f.replica, id, {
    manifest: async () => ({ notModified: false, manifest: old, etag: null }),
    items: () => {
      waiting.resolve();
      return response.promise;
    },
    ops: vi.fn(),
  });
  const pane = f.queue.openReader(id);
  const unsubscribe = engine.subscribe(() => {});
  const stale = structuredClone(f.page(true));
  f.manifest.seq = old.seq + 1;
  f.manifest.scopes[0]!.itemSeq = f.manifest.seq;
  f.items[1] = item("a1");
  const pull = engine.pull();
  await waiting.promise;
  await f.queue.settled();
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  await engine.load();
  expect(engine.getSnapshot().manifest?.seq).toBe(f.manifest.seq);
  response.resolve({ ...stale, cursor: old.seq, next: null });
  await expect(pull).rejects.toBeInstanceOf(DownloadFenced);
  expect(engine.getSnapshot()).toEqual(await f.read());
  expect(engine.getSnapshot().items.map((i) => i.id)).toEqual(f.items.map((i) => i.id));
  expect(f.sent).toHaveLength(8);
  unsubscribe();
  pane.close();
});

it("marks same-head foreground changes stale without selecting a transfer for a passive pane", async () => {
  const f = await open();
  await f.select();
  const pane = f.queue.openReader(id);
  await f.select(false);
  await f.replica.write((tx) => tx.run({ table: "surface_ink_items" }, "UPDATE surface_ink_items SET payload=json_set(payload,'$.remote',1)"));
  f.tick(600000);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get(id)).toMatchObject({ selected: false, readiness: { status: "stale" } });
  pane.close();
  await f.queue.settled();
  expect(f.sent).toHaveLength(4);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  expect((await f.read()).items[0]!.payload.remote).toBe(1);
});

it.each(["session", "watermark"] as const)("rechecks a %s change during a shared one-shot surface download", async (change) => {
  const f = await open();
  const owner = f.queue.openReader(id);
  const joining = f.queue.openReader(id);
  f.hooks.reply = async (part, value) => {
    if (part === "first") {
      owner.close();
      const frames = await f.replica.readSnapshot(readFrames);
      await applyChanges(
        f.replica,
        change === "session" ? "replacement" : "session",
        frames,
        {
          changes: [],
          watermark: { incarnation: generation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) },
          cursor: { stream: "catalog", generation, position: "done" },
        },
        now,
      );
    }
    return value;
  };
  owner.load();
  await f.queue.settled();
  if (change === "session") {
    expect(f.sent).toEqual(["manifest", "first"]);
    expect((await f.read()).manifest).toBeNull();
    f.hooks.reply = async (_, value) => value;
    joining.load();
    await f.queue.settled();
  }
  expect(f.sent.slice(change === "session" ? 2 : 0)).toEqual(["manifest", "first", "last", "manifest"]);
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  joining.close();
  await f.queue.settled();
  expect((await f.read()).manifest).toBeNull();
});
