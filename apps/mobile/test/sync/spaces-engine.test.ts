import { createHash, randomBytes } from "node:crypto";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { MobileCatalogEntry, MobileCatalogWatermark } from "../../src/reuse/contracts";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const generation = "a".repeat(32);
const sidebar: MobileCatalogEntry = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null };
const personal = { type: "space", id: "personal", name: "Me", kind: "shared", icon: null, role: "owner", order: 0 } as const;
const team = { type: "space", id: "team", name: "Team", kind: "shared", icon: null, role: "viewer", order: 1 } as const;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-space-catalog-"));
  cleanups.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  let now = 1_000_000;
  let session = "session-a";
  const frames: MobileCatalogEntry[] = [sidebar, personal, team];
  const calls: string[] = [];
  const inputs: unknown[] = [];
  let changesFault: (() => never) | undefined;
  let holdSession: Promise<void> | undefined;
  let beforeWire: (() => Promise<unknown>) | undefined;
  let replyShape: (
    value: Awaited<ReturnType<NonNullable<SyncTransport["sidebarCommands"]>>>,
  ) => Awaited<ReturnType<NonNullable<SyncTransport["sidebarCommands"]>>> = (value) => value;
  const watermark = (): MobileCatalogWatermark => ({ incarnation: generation, seq: "1", frameCount: frames.length, proof: "a".repeat(43) });
  const sent: unknown[] = [];
  const transport: SyncTransport = {
    async session() {
      calls.push("session");
      await holdSession;
      return session;
    },
    async snapshot() {
      calls.push("snapshot");
      return { entries: frames, watermark: watermark(), nextCursor: null };
    },
    async changes(input) {
      calls.push("changes");
      inputs.push(structuredClone(input));
      changesFault?.();
      return { cursor: { stream: "catalog", generation, position: "p" }, more: false, watermark: watermark(), fingerprintVersion: 1, changes: [] };
    },
    async revisions(id) {
      return { incarnation: generation, id, revision: "r", fields: {} };
    },
    async commands({ commands }) {
      calls.push("commands");
      return {
        incarnation: generation,
        outcomes: commands.map((c) => ({ id: c.id, outcome: "applied" as const, target: { id: "spaces", fields: {}, revision: "r" } })),
      };
    },
    async sidebarCommands(input, _session, guard) {
      calls.push("sidebarCommands");
      await beforeWire?.();
      await guard.beforeSend?.();
      sent.push(input);
      return replyShape({
        incarnation: generation,
        outcomes: input.commands.map((c) => ({ id: c.id, outcome: "applied" as const, target: { id: "spaces", fields: {}, revision: "r" } })),
      });
    },
  };
  const replica = await manager.open(testIdentity);
  cleanups.push(() => replica.close());
  const engine = SyncEngine.open(replica, {
    transport,
    randomBytes,
    now: () => now,
    digest: async (value) => createHash("sha256").update(value).digest(),
    jitter: () => 0.5,
  });
  return {
    replica,
    engine,
    calls,
    inputs,
    sent,
    advance: (ms: number) => (now += ms),
    setSession: (s: string) => (session = s),
    faultChanges: (fn?: () => never) => (changesFault = fn),
    holdSession: (promise: Promise<void>) => (holdSession = promise),
    beforeWire: (fn: () => Promise<unknown>) => (beforeWire = fn),
    changeReply: (fn: typeof replyShape) => (replyShape = fn),
  };
}

it("does not refresh or rewrite catalog while durable account recovery is pending", async () => {
  const f = await fixture();
  await f.engine.sync();
  await f.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'choice')"));
  f.calls.length = 0;
  expect(await f.engine.sync()).toEqual({ phase: "paused", reason: "account_recovery" });
  expect(f.calls).toEqual([]);
  // The sheet path: no transport operation should start either.
  const before = await f.replica.read("SELECT watermark FROM sync_catalog");
  f.advance(10);
  await f.engine.refreshSpaceCatalog().catch(() => undefined);
  // The replica is also written behind the fence (readAt moves).
  expect(await f.replica.read("SELECT watermark FROM sync_catalog")).toEqual(before);
  expect(f.calls).toEqual([]);
});

it("uses the saved catalog during the snapshot-only Retry-After window", async () => {
  const f = await fixture();
  await f.engine.sync();
  f.faultChanges(() => {
    throw new ConnectionError("api_error", { serverCode: "catalog_snapshot_only", retryAfterMs: 300_000 });
  });
  const state = await f.engine.sync();
  expect(state).toMatchObject({ phase: "retry", reason: "snapshot_only" });
  f.calls.length = 0;
  // Both entry points share the server’s retry window.
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  expect(f.calls).toEqual([]);
  await expect(f.engine.refreshSpaceCatalog()).resolves.toMatchObject({ refreshDeferred: true, readAt: 1_000_000 });
  await expect(f.engine.refreshSpaceCatalog()).resolves.toMatchObject({ refreshDeferred: true });
  expect(f.calls).toEqual([]);
  f.advance(300_000);
  f.faultChanges();
  await expect(f.engine.refreshSpaceCatalog()).resolves.toMatchObject({ readAt: 1_300_000 });
  expect(f.calls).toEqual(["session", "changes"]);
});

it("stores readAt locally without including it in the server watermark, including older replicas", async () => {
  const f = await fixture();
  await f.engine.sync();
  expect((await f.engine.readSpaceCatalog())?.readAt).toBe(1_000_000);
  // Old replica: strip readAt from stored JSON.
  await f.replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET watermark = json_remove(watermark, '$.readAt')"));
  expect((await f.engine.readSpaceCatalog())?.readAt).toBeUndefined();
  // Force the watermark (not cursor) path by changing session.
  f.setSession("session-b");
  f.advance(5);
  await f.engine.refreshSpaceCatalog();
  const last = f.inputs.at(-1) as { watermark?: Record<string, unknown> };
  expect(last.watermark).toBeDefined();
  expect(Object.keys(last.watermark!)).not.toContain("readAt");
  expect((await f.engine.readSpaceCatalog())?.readAt).toBe(1_000_005);
  expect((await f.engine.readSpaceCatalog())?.session).toBe("session-b");
});

it("does not dispatch space order on a frozen engine even without a caller guard", async () => {
  const f = await fixture();
  await f.engine.sync();
  const catalog = (await f.engine.readSpaceCatalog())!;
  f.engine.freeze();
  await f.engine.sendSpaceOrder(["team", "personal"], catalog, new AbortController().signal, async () => {}).catch(() => undefined);
  expect(f.sent).toHaveLength(0);
});

it("joins overlapping refreshes and leaves ordinary sync idle", async () => {
  const f = await fixture();
  await f.engine.sync();
  f.calls.length = 0;
  const a = f.engine.refreshSpaceCatalog();
  const b = f.engine.sync();
  const c = f.engine.refreshSpaceCatalog();
  await Promise.all([a, b, c]);
  expect(f.calls).toEqual(["session", "changes", "session", "changes"]);
  expect(f.engine.getSnapshot()).toEqual({ phase: "idle" });
});

it("leaves ordinary sync status idle during a sheet refresh", async () => {
  const f = await fixture();
  const phases: string[] = [];
  f.engine.subscribeStatus(() => phases.push(f.engine.getSnapshot().phase));
  await f.engine.refreshSpaceCatalog();
  expect(phases).toEqual([]);
  expect((await f.engine.readSpaceCatalog())?.spaces.map((s) => s.id)).toEqual(["personal", "team"]);
});

function recoveryRow(f: Awaited<ReturnType<typeof fixture>>) {
  return f.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'choice')"));
}

it("does not display cached spaces during durable recovery", async () => {
  const f = await fixture();
  await f.engine.sync();
  expect(await f.engine.readSpaceCatalog()).toBeDefined();
  await recoveryRow(f);
  expect(await f.engine.readSpaceCatalog()).toBeUndefined();
});

it("discards a catalog read if the engine froze while the database was replying", async () => {
  const f = await fixture();
  await f.engine.sync();
  const read = f.replica.readSnapshot.bind(f.replica);
  vi.spyOn(f.replica, "readSnapshot").mockImplementationOnce(async (work) => {
    const result = await read(work);
    f.engine.freeze();
    return result;
  });
  expect(await f.engine.readSpaceCatalog()).toBeUndefined();
});

it.each(["frozen", "restored"] as const)("does not start a sheet refresh for a %s replica", async (condition) => {
  const f = await fixture();
  await f.engine.sync();
  f.calls.length = 0;
  if (condition === "frozen") f.engine.freeze();
  else vi.spyOn(f.replica, "restoredFromBackup", "get").mockReturnValue(true);
  await expect(f.engine.refreshSpaceCatalog()).rejects.toMatchObject({ code: "cancelled" });
  expect(f.calls).toEqual([]);
});

it("saves the snapshot-only retry window learned from the sheet itself", async () => {
  const f = await fixture();
  await f.engine.sync();
  f.faultChanges(() => {
    throw new ConnectionError("api_error", { serverCode: "catalog_snapshot_only", retryAfterMs: 300_000 });
  });
  await f.engine.refreshSpaceCatalog();
  expect(f.engine.getSnapshot()).toEqual({ phase: "retry", reason: "snapshot_only", retryAt: 1_300_000 });
  f.calls.length = 0;
  await expect(f.engine.refreshSpaceCatalog()).resolves.toMatchObject({ refreshDeferred: true });
  expect(f.calls).toEqual([]);
});

it.each(["session", "reset"] as const)("rejects an invalid %s in the snapshot returned after a refresh", async (condition) => {
  const f = await fixture();
  await f.engine.sync();
  const catalog = (await f.engine.readSpaceCatalog())!;
  const changed = condition === "session" ? { ...catalog, session: "changed" } : { ...catalog, reset: "access_changed" };
  vi.spyOn(f.engine, "readSpaceCatalog").mockResolvedValueOnce(changed);
  await expect(f.engine.refreshSpaceCatalog()).rejects.toMatchObject({ code: "cancelled" });
});

it.each(["missing", "legacy", "reset"] as const)("does not expose an unverified %s cache during retry", async (condition) => {
  const f = await fixture();
  await f.engine.sync();
  f.faultChanges(() => {
    throw new ConnectionError("api_error", { serverCode: "catalog_snapshot_only", retryAfterMs: 300_000 });
  });
  await f.engine.sync();
  const catalog = (await f.engine.readSpaceCatalog())!;
  const cache = { missing: undefined, legacy: { ...catalog, readAt: undefined }, reset: { ...catalog, reset: "access_changed" } }[condition];
  vi.spyOn(f.engine, "readSpaceCatalog").mockResolvedValueOnce(cache);
  f.calls.length = 0;
  await expect(f.engine.refreshSpaceCatalog()).rejects.toMatchObject({ code: "cancelled" });
  expect(f.calls).toEqual([]);
});

it.each(["sync-first", "sheet-first"] as const)("serializes the refresh and ordinary sync when %s", async (order) => {
  const f = await fixture();
  await f.engine.sync();
  f.calls.length = 0;
  const gate = Promise.withResolvers<void>();
  f.holdSession(gate.promise);
  const first = order === "sync-first" ? f.engine.sync() : f.engine.refreshSpaceCatalog();
  await vi.waitFor(() => expect(f.calls).toEqual(["session"]), { timeout: 15_000 });
  const second = order === "sync-first" ? f.engine.refreshSpaceCatalog() : f.engine.sync();
  try {
    expect(f.engine.getSnapshot().phase).toBe(order === "sync-first" ? "checking" : "idle");
  } finally {
    gate.resolve();
    await Promise.all([first, second]);
  }
  expect(f.calls).toEqual(["session", "changes", "session", "changes"]);
});

it.each(["before request", "at the wire guard"])("stops a direct order send when recovery starts %s", async (when) => {
  const f = await fixture();
  await f.engine.sync();
  const catalog = (await f.engine.readSpaceCatalog())!;
  const before = vi.fn(async () => {});
  if (when === "before request") await recoveryRow(f);
  else f.beforeWire(() => recoveryRow(f));
  await expect(f.engine.sendSpaceOrder(["team", "personal"], catalog, new AbortController().signal, before)).rejects.toMatchObject({ code: "cancelled" });
  expect(f.sent).toEqual([]);
  expect(before).not.toHaveBeenCalled();
  if (when === "before request") expect(f.calls).not.toContain("sidebarCommands");
});

it.each(["generation", "length", "id"] as const)("rejects a receipt with the wrong %s", async (condition) => {
  const f = await fixture();
  await f.engine.sync();
  const catalog = (await f.engine.readSpaceCatalog())!;
  f.changeReply((actual) => {
    const item = actual.outcomes[0]!;
    if (condition === "generation") return { ...actual, incarnation: "b".repeat(32) };
    if (condition === "length") return { ...actual, outcomes: [item, item] };
    return { ...actual, outcomes: [{ ...item, id: "different" }] };
  });
  await expect(f.engine.sendSpaceOrder(["team", "personal"], catalog, new AbortController().signal, async () => {})).rejects.toMatchObject({
    code: "malformed",
  });
});
