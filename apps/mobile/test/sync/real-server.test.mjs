import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { appendDocumentUpdate, putSearchEntry } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { frameKey } from "../../src/sync/catalog";
import { pendingSyncWork } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const sqlite = instance.app.db.$client;
  const calls = [];
  let dropReply;
  let catalogUnavailable = false;
  let catalog = { profiles: [], accounts: [] };
  let revocations = [];
  const tokens = new Map();
  const deps = {
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        if (catalogUnavailable) throw new Error("Injected catalog save failure");
        catalog = structuredClone(value);
      },
      loadRevocations: async () => structuredClone(revocations),
      saveRevocations: async (value) => {
        revocations = structuredClone(value);
      },
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => {
        tokens.set(key, structuredClone(value));
      },
      remove: async (key) => {
        tokens.delete(key);
      },
    },
    transport: async (request) => {
      const response = await local.transport(request);
      if (request.url.endsWith(mobileApiPrefix + "/commands")) {
        calls.push({ request: request.body, response: response.body });
        if (dropReply) {
          const drop = dropReply;
          dropReply = undefined;
          drop();
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "sync-integration" }),
  };
  const client = new ConnectionClient(deps);
  const profile = await client.connectServer(instance.issuer);
  const root = await mkdtemp(join(tmpdir(), "nibloft-real-sync-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const replicaIdentity = (identity) => ({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
  let offset = 0;
  let time = Date.now();
  function turn(ms = 60_000) {
    time += ms;
  }
  async function signIn(cookie, server = instance) {
    const pinned = server === instance ? profile : await client.connectServer(server.issuer);
    const { handle, authorizeUrl } = await client.beginAuthorization(pinned, { redirectUri: "https://nibloft.com/ipad/callback" });
    return client.completeAuthorization(handle, await server.approve(authorizeUrl, cookie));
  }
  async function open(identity, existing) {
    const manager = existing ?? new ReplicaManager(nodeSql, nodeFiles(root));
    if (!existing) manager.registerUnsentWork(pendingSyncWork);
    const replica = await manager.open(replicaIdentity(identity));
    cleanup.push(() => replica.close());
    const transport = connectionTransport(client, identity);
    const engine = SyncEngine.open(replica, {
      transport: { ...transport, changes: (input, session) => transport.changes({ ...input, limit: 1 }, session) },
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
      now: () => time + offset,
      jitter: () => 0.5,
    });
    return { replica, engine, transport, manager };
  }
  return {
    browser,
    client,
    setCatalogUnavailable: (value) => {
      catalogUnavailable = value;
    },
    restartClient: () => new ConnectionClient(deps),
    calls,
    sqlite,
    open,
    signIn,
    replicaIdentity,
    tokens,
    turn,
    dropReply: (beforeDrop = () => {}) => {
      dropReply = beforeDrop;
    },
    setClock: (ms) => {
      offset = ms - time;
    },
    resetClock: () => {
      offset = 0;
      time = Date.now();
    },
    rotate: () => {
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
    instance,
    otherInstance: local.instances[1],
  };
}

function recoveryFor(f, identity, { replica, manager, engine }) {
  let intent = null;
  const recovery = new AccountRecovery(manager, f.replicaIdentity(identity), {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  f.client.configureAccountRecovery(async (account, reason) => {
    expect(account).toEqual(identity);
    engine.freeze();
    await recovery.begin(reason, replica);
  });
  return recovery;
}

function create(workspaceId, title, other = {}) {
  return {
    type: "page.create",
    payload: { id: randomUUID(), workspaceId, title, parentId: null, linkInParent: false, ...other },
    base: {},
    dependsOn: [],
  };
}

async function rename(engine, pageId, title, observation) {
  const seen = observation ?? (await engine.revisions(pageId));
  return engine.enqueue({ type: "page.rename", payload: { id: pageId, title }, base: { title: seen.target.fields.title.revision }, dependsOn: [] }, {}, seen);
}

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

it("replays a lost reply once, follows create dependencies and isolates a partial server refusal", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspace = await f.browser.personalWorkspace();
  const locked = await f.browser.createPage(workspace, "Locked later");
  let { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const bad = await rename(engine, locked, "Refused title");
  const blockedId = await engine.enqueue({ ...create(workspace, "Blocked"), dependsOn: [bad] });
  const moved = create(workspace, "Moving");
  const destination = create(workspace, "Destination");
  const movedId = await engine.enqueue(moved);
  const destinationId = await engine.enqueue(destination);
  const renamedId = await engine.enqueue({
    type: "page.rename",
    payload: { id: moved.payload.id, title: "Renamed offline" },
    base: { title: { commandId: movedId } },
    dependsOn: [movedId],
  });
  const moveId = await engine.enqueue({
    type: "page.move",
    payload: { id: moved.payload.id, parentId: destination.payload.id },
    base: { location: { commandId: movedId } },
    dependsOn: [movedId, destinationId, renamedId],
  });
  expect((await engine.readPageTree()).spaces.flatMap(({ roots }) => roots).find(({ page }) => page.id === destination.payload.id)?.children).toMatchObject([
    { page: { title: "Renamed offline", id: moved.payload.id } },
  ]);
  ok(await f.browser.patch("/api/pages/" + locked, { locked: true }));
  await replica.close();
  ({ engine, replica } = await f.open(identity));
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await replica.close();
  ({ engine, replica } = await f.open(identity));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]).toEqual(f.calls[0]);
  expect(f.sqlite.prepare("SELECT title, parent_id FROM pages WHERE id = ?").get(moved.payload.id)).toEqual({
    title: "Renamed offline",
    parent_id: destination.payload.id,
  });
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
    [bad, "locked"],
    [blockedId, "dependency_failed"],
  ]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE state = 'applied'")).toEqual([]);
  expect((await replica.read("SELECT id FROM sync_command_proofs")).map(({ id }) => id).sort()).toEqual([movedId, destinationId, renamedId, moveId].sort());
}, 40_000);

it("preserves clock-skewed intent, applies a field conflict and checks access before replay on the real server", async () => {
  const f = await fixture();
  const member = await inviteUser(f.instance.app, f.browser, { name: "Reader", email: "reader@example.test", password: "fixture-password" });
  const user = await f.signIn(member.cookie);
  const admin = await f.signIn();
  const source = await f.browser.personalWorkspace();
  const shared = await f.browser.createPage(source, "Shared");
  const conflict = await f.browser.createPage(source, "Old name");
  ok(await f.browser.put("/api/pages/" + shared + "/shares", { userId: user.userId, role: "editor" }));
  const a = await f.open(admin);
  const b = await f.open(user);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(await b.engine.sync()).toEqual({ phase: "idle" });
  const seen = await a.engine.revisions(conflict);
  const workspace = await member.personalWorkspace();
  f.setClock(Date.now() - 60_000);
  const conflictId = await rename(a.engine, conflict, "Offline name", seen);
  ok(await f.browser.patch("/api/pages/" + conflict, { title: "Server name" }));
  f.setClock(Date.now() + 6 * 60_000);
  const skew = create(workspace, "Clock skew");
  const skewId = await b.engine.enqueue(skew);
  const refused = await rename(b.engine, shared, "Retain authored edit");
  await b.replica.write(function* (tx) {
    yield* putSearchEntry(tx, shared, "title", "Private shared text");
    yield* appendDocumentUpdate(tx, { pageId: shared, operationId: "remote", bytes: Uint8Array.of(1), origin: "remote" });
  });
  const removed = await f.browser.delete("/api/pages/" + shared + "/shares/" + user.userId);
  expect(removed.statusCode).toBeLessThan(300);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(await a.engine.readNotSent()).toMatchObject([
    {
      command: { id: conflictId },
      reason: "conflicted",
      outcome: {
        current: { fields: { title: { value: "Server name" } } },
      },
    },
  ]);
  expect(await b.engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  expect(await b.engine.readNotSent()).toMatchObject([
    { command: { id: skewId }, reason: "clock_skew" },
    { command: { id: refused }, reason: "access_changed" },
  ]);
  expect(await b.replica.read("SELECT * FROM replica_search_entries")).toEqual([]);
  expect(await b.replica.read("SELECT * FROM document_updates")).toEqual([]);
  expect(f.calls.find(({ request }) => request.includes(refused))).toBeUndefined();
  expect(f.calls.find(({ request }) => request.includes(skewId))?.response).toContain("clock_skew");
  // A corrected clock puts the refused attempt outside the allowed future window.
  f.resetClock();
  await b.replica.close();
  const reopened = await f.open(user);
  expect(await reopened.replica.read("SELECT state, reason FROM sync_outbox WHERE id = ?", [skewId])).toEqual([{ state: "sent", reason: "clock_skew" }]);
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(skew.payload.id)).toEqual({ title: "Clock skew" });
  expect(JSON.parse(f.calls.at(-1).request).commands[0].id).not.toBe(skewId);
  expect(await a.replica.read("SELECT id FROM sync_outbox")).toEqual([{ id: conflictId }]);
}, 40_000);

it("rotates the real restore generation and converges after seeded interleavings of edits, lost replies and restarts", async () => {
  const f = await fixture();
  const user = await f.signIn();
  const workspace = await f.browser.personalWorkspace();
  const other = await f.browser.createPage(workspace, "Second client");
  let session = await f.open(user);
  await session.engine.sync();
  const old = (await session.transport.snapshot()).watermark.incarnation;
  let seed = 0x181;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % 3;
  };
  const tracked = [];
  for (let round = 0; round < 4; round++) {
    for (let edit = 0; edit < 3; edit++) {
      const cmd = create(workspace, "Offline " + round + "." + edit);
      tracked.push({ target: cmd.payload.id, id: await session.engine.enqueue(cmd) });
      if (random() === 0) ok(await f.browser.patch("/api/pages/" + other, { title: "Remote " + round + "." + edit }));
    }
    if (round === 1) f.rotate();
    if (round === 0 || random() === 1) f.dropReply();
    await session.engine.sync();
    if (round === 0 || random() === 2) {
      await session.replica.close();
      session = await f.open(user);
    }
    await session.engine.sync();
  }
  await session.replica.close();
  session = await f.open(user);
  expect(await session.engine.sync()).toEqual({ phase: "idle" });
  const fresh = await session.transport.snapshot();
  expect(fresh.watermark.incarnation).not.toBe(old);
  const rows = await session.replica.read("SELECT key, frame FROM sync_frames ORDER BY key");
  expect(Object.fromEntries(rows.map(({ key, frame }) => [key, JSON.parse(frame)]))).toEqual(
    Object.fromEntries(fresh.entries.map((entry) => [frameKey(entry), entry])),
  );
  const rejected = new Set((await session.engine.readNotSent()).map(({ command }) => command.id));
  for (const { id, target } of tracked) {
    const count = f.sqlite.prepare("SELECT count(*) AS count FROM pages WHERE id = ?").get(target).count;
    expect(count === 1 || rejected.has(id)).toBe(true);
    expect(count).toBeLessThanOrEqual(1);
  }
  expect(tracked.length).toBe(12);
}, 40_000);

it("keeps a rename blocked by a clock-skewed create and applies it when that create retries", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { engine, replica } = await f.open(identity);
  await engine.sync();
  const cmd = create(await f.browser.personalWorkspace(), "Draft");
  f.setClock(Date.now() + 5 * 60_000 + 60_000);
  const parent = await engine.enqueue(cmd);
  f.resetClock();
  const child = await engine.enqueue({
    type: "page.rename",
    payload: { id: cmd.payload.id, title: "Final title" },
    base: { title: { commandId: parent } },
    dependsOn: [parent],
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  expect(JSON.parse(f.calls[0].response).outcomes).toMatchObject([
    { id: parent, outcome: "refused", reason: "clock_skew" },
    { id: child, outcome: "blocked", reason: "dependency_failed", dependencyId: parent },
  ]);
  expect(await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence")).toEqual([
    { id: parent, state: "sent" },
    { id: child, state: "sent" },
  ]);
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 65_000);
  try {
    f.setClock(Date.now());
    expect(await engine.sync()).toEqual({ phase: "idle" });
  } finally {
    clock.mockRestore();
  }
  expect(f.calls[1].request).toBe(f.calls[0].request);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(cmd.payload.id)).toEqual({ title: "Final title" });
  expect(await engine.readNotSent()).toEqual([]);
}, 40_000);

it.each(["restore", "new sign-in"])(
  "adopts an already-created page after %s and rebuilds its dependent request",
  async (boundary) => {
    const f = await fixture();
    const identity = await f.signIn();
    const { engine } = await f.open(identity);
    await engine.sync();
    const cmd = create(await f.browser.personalWorkspace(), "Draft");
    const parent = await engine.enqueue(cmd);
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    const child = await engine.enqueue({
      type: "page.rename",
      payload: { id: cmd.payload.id, title: "Final title" },
      base: { title: { commandId: parent } },
      dependsOn: [parent],
    });
    if (boundary === "restore") f.rotate();
    else await f.signIn();
    f.turn(2_000);
    expect(await engine.signedIn()).toEqual({ phase: "idle" });
    expect(JSON.parse(f.calls[1].response).outcomes).toMatchObject([
      { id: parent, outcome: "refused", reason: "already_created" },
      { id: child, outcome: "blocked", reason: "dependency_failed" },
    ]);
    const [rebuilt] = JSON.parse(f.calls[2].request).commands;
    expect(rebuilt.id).not.toBe(child);
    expect(rebuilt.dependsOn).toEqual([]);
    expect(typeof rebuilt.base.title).toBe("string");
    expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(cmd.payload.id)).toEqual({ title: "Final title" });
    expect(await engine.readNotSent()).toEqual([]);
  },
  40_000,
);

it.each(["sign_out", "session_revoked"])(
  "retires credentials and persists failed recovery for %s",
  async (reason) => {
    const f = await fixture();
    const identity = await f.signIn();
    f.client.configureAccountRecovery(async () => {
      throw new Error("Injected recovery volume full");
    });
    if (reason === "sign_out") {
      await expect(f.client.signOut(identity)).resolves.toBeUndefined();
    } else {
      const token = f.tokens.get(accountKey(identity)).refreshToken;
      ok(await f.browser.post("/api/oauth/revoke", new URLSearchParams({ token }).toString(), { "content-type": "application/x-www-form-urlencoded" }));
      await expect(f.client.forAccount(identity).request(mobileApiPrefix + "/sessions/current")).rejects.toMatchObject({ code: "session_revoked" });
    }
    expect(f.tokens.has(accountKey(identity))).toBe(false);
    const restarted = f.restartClient();
    await restarted.initialize();
    expect(restarted.getSnapshot().accounts).toMatchObject([{ state: reason === "sign_out" ? "signed_out" : "needs_sign_in", recoveryPending: reason }]);
    await restarted.acknowledgeAccountRecovery(identity, reason);
    expect(restarted.getSnapshot().accounts[0].recoveryPending).toBeUndefined();
  },
  30_000,
);

it.each(["unsent", "applied with lost reply"])(
  "resumes a real expired session without duplicating an edit that was %s",
  async (delivery) => {
    const f = await fixture();
    const identity = await f.signIn();
    const opened = await f.open(identity);
    const { engine, replica } = opened;
    const target = await f.browser.createPage(await f.browser.personalWorkspace(), "Original");
    const recovery = recoveryFor(f, identity, opened);
    await engine.sync();
    const first = await rename(engine, target, "Written offline");
    const lost = delivery === "applied with lost reply";
    const expire = () => f.sqlite.prepare("UPDATE mobile_device_sessions SET expires_at = 0").run();
    if (lost) {
      f.dropReply(expire);
      expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
      f.turn(1000);
    } else {
      expire();
    }
    expect(await engine.sync()).toMatchObject({ phase: "paused", reason: "session_expired" });
    expect((await recovery.getIntent()).phase).toBe("reauth");
    expect((await engine.readPageTree()).spaces).toEqual([]);
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id: first }]);
    const again = await f.signIn();
    expect(await recovery.resumeAfterSignIn(f.replicaIdentity(again), engine)).toBe(true);
    expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(target)).toEqual({ title: "Written offline" });
    expect(f.calls).toHaveLength(1);
    const [submitted] = JSON.parse(f.calls[0].request).commands;
    expect(submitted.id === first).toBe(lost);
    expect(await engine.readNotSent()).toEqual([]);
    expect(await recovery.getIntent()).toBeNull();
  },
  30_000,
);

it("keeps an expired account locked through unrelated sign-ins and replays its edit once after matching sign-in", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const opened = await f.open(identity);
  const { engine, replica, manager } = opened;
  const recovery = recoveryFor(f, identity, opened);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Original");
  await engine.sync();
  const id = await rename(engine, page, "Written offline");
  f.sqlite.prepare("UPDATE mobile_device_sessions SET expires_at = 0").run();
  expect(await engine.sync()).toMatchObject({ phase: "paused", reason: "session_expired" });
  const locked = await recovery.getIntent();
  expect(locked).toMatchObject({ phase: "reauth" });
  const frames = await replica.read("SELECT * FROM sync_frames ORDER BY key");
  const outbox = await replica.read("SELECT * FROM sync_outbox WHERE id = ?", [id]);
  expect(frames.length).toBeGreaterThan(0);
  expect(outbox).toHaveLength(1);
  const resume = vi.spyOn(engine, "resumeExpiredSession");
  const member = await inviteUser(f.instance.app, f.browser, { name: "Other", email: "other@example.test", password: "fixture-password" });
  for (const [server, cookie] of [
    [f.instance, member.cookie],
    [f.otherInstance, undefined],
  ]) {
    const other = await f.signIn(cookie, server);
    expect(other.issuer).toBe(server.issuer);
    expect(other.userId).not.toBe(identity.userId);
    const { engine: otherEngine } = await f.open(other, manager);
    expect(await recovery.resumeAfterSignIn(f.replicaIdentity(other), engine)).toBe(false);
    expect(resume).not.toHaveBeenCalled();
    expect(await otherEngine.sync()).toEqual({ phase: "idle" });
    expect((await otherEngine.readPageTree()).spaces.flatMap(({ roots }) => roots).some((root) => root.page.id === page)).toBe(false);
    expect(await recovery.getIntent()).toEqual(locked);
    expect(await replica.read("SELECT * FROM sync_frames ORDER BY key")).toEqual(frames);
    expect(await replica.read("SELECT * FROM sync_outbox WHERE id = ?", [id])).toEqual(outbox);
    expect((await engine.readPageTree()).spaces).toEqual([]);
    expect(await f.calls).toEqual([]);
  }
  const again = await f.signIn();
  expect(again).toEqual(identity);
  expect(await recovery.resumeAfterSignIn(f.replicaIdentity(again), engine)).toBe(true);
  expect(await recovery.getIntent()).toBeNull();
  expect(f.calls).toHaveLength(1);
  expect(JSON.parse(f.calls[0].response).outcomes).toMatchObject([{ outcome: "applied" }]);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(page)).toEqual({ title: "Written offline" });
}, 30_000);

it("offers export or discard when the person explicitly signs out of an expired account", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const opened = await f.open(identity);
  const { engine, replica } = opened;
  const recovery = recoveryFor(f, identity, opened);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Original");
  await engine.sync();
  const id = await rename(engine, page, "Written offline");
  f.sqlite.prepare("UPDATE mobile_device_sessions SET expires_at = 0").run();
  expect(await engine.sync()).toMatchObject({ phase: "paused", reason: "session_expired" });

  await f.client.signOut(identity);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ reason: "sign_out", phase: "choice", scrubbed: true });
  expect(await replica.read("SELECT * FROM sync_frames")).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
  expect(
    await recovery.export(async (text) => {
      expect(text).toContain("Written offline");
      return false;
    }, String),
  ).toBe(false);
  await expect(recovery.discard()).rejects.toThrow("Confirm discarding unsent work first.");
  expect(f.calls).toEqual([]);
}, 30_000);

it("keeps this iPad's unsent edit available to export until sign-out recovery is decided", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const opened = await f.open(identity);
  const { engine, replica } = opened;
  const recovery = recoveryFor(f, identity, opened);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Original");
  await engine.sync();
  const id = await rename(engine, page, "End this iPad draft");
  const session = await f.client.forAccount(identity).request(`${mobileApiPrefix}/sessions/current`);

  await f.client.endCurrentSession(identity, session.data.session.id);
  expect(f.client.getSnapshot().accounts[0].state).toBe("signed_out");
  expect(f.tokens.has(accountKey(identity))).toBe(false);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ reason: "sign_out", phase: "choice" });
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);

  await expect(recovery.discard()).rejects.toThrow("Confirm discarding unsent work first.");
  await recovery.decideLater();
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice", deferred: true });
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
  await recovery.decideLater(false);
  const share = vi.fn(async () => false);
  expect(await recovery.export(share, String)).toBe(false);
  const payload = JSON.parse(share.mock.calls[0][0].split("\n\n")[1]);
  expect(payload.commands).toMatchObject([{ command: { id, type: "page.rename", payload: { id: page, title: "End this iPad draft" } } }]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);

  await recovery.confirmation(true);
  expect(await recovery.discard()).toBe(true);
  expect(await recovery.getIntent()).toBeNull();
  await expect(replica.read("SELECT id FROM sync_outbox")).rejects.toThrow();
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(page)).toEqual({ title: "Original" });
}, 30_000);

it("uses fresh IDs for a clock-skew refusal and its blocked child, then replays those bytes after a lost reply", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { engine } = await f.open(identity);
  await engine.sync();
  const cmd = create(await f.browser.personalWorkspace(), "Draft");
  f.setClock(Date.now() + 24 * 60 * 60_000);
  const parent = await engine.enqueue(cmd);
  f.resetClock();
  const child = await engine.enqueue({
    type: "page.rename",
    payload: { id: cmd.payload.id, title: "Final title" },
    base: { title: { commandId: parent } },
    dependsOn: [parent],
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  expect(await engine.readNotSent()).toMatchObject([{ reason: "clock_skew", command: { id: parent } }]);
  f.turn(31_000);
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const commands = JSON.parse(f.calls[1].request).commands;
  expect(commands[0].id).not.toBe(parent);
  expect(commands[1].id).not.toBe(child);
  expect(commands[1]).toMatchObject({ base: { title: { commandId: commands[0].id } }, dependsOn: [commands[0].id] });
  f.turn(1000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[2].request).toBe(f.calls[1].request);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(cmd.payload.id)).toEqual({ title: "Final title" });
}, 30_000);

it("rebinds a clock-skew-refused dependent to its rebuilt prerequisite after a restore", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { engine } = await f.open(identity);
  await engine.sync();
  const cmd = create(await f.browser.personalWorkspace(), "Draft");
  f.setClock(Date.now() + 24 * 60 * 60_000);
  const parent = await engine.enqueue(cmd);
  const child = await engine.enqueue({
    type: "page.rename",
    payload: { id: cmd.payload.id, title: "Final title" },
    base: { title: { commandId: parent } },
    dependsOn: [parent],
  });
  f.resetClock();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  expect(JSON.parse(f.calls[0].response).outcomes).toMatchObject([
    { id: parent, outcome: "refused", reason: "clock_skew" },
    { id: child, outcome: "refused", reason: "clock_skew" },
  ]);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(cmd.payload.id)).toBeUndefined();

  f.rotate();
  f.turn(31_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(2);
  const { commands } = JSON.parse(f.calls[1].request);
  expect(commands).toHaveLength(2);
  const [newParent, newChild] = commands;
  expect(newParent.id).not.toBe(parent);
  expect(newChild.id).not.toBe(child);
  expect(newChild).toMatchObject({
    base: { title: { commandId: newParent.id } },
    dependsOn: [newParent.id],
  });
  expect(JSON.parse(f.calls[1].response).outcomes).toMatchObject([
    { id: newParent.id, outcome: "applied" },
    { id: newChild.id, outcome: "applied" },
  ]);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(cmd.payload.id)).toEqual({ title: "Final title" });
  expect(await engine.readNotSent()).toEqual([]);
}, 30_000);

it("retires the credential when saving the ended-account catalog fails", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  f.client.configureAccountRecovery(async () => {});
  f.setCatalogUnavailable(true);
  await expect(f.client.signOut(identity)).resolves.toBeUndefined();
  expect(f.tokens.has(accountKey(identity))).toBe(false);
  expect(f.client.getSnapshot().accounts[0].state).toBe("signed_out");
}, 30_000);

it("locks an active catalog entry with no credential during relaunch", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  f.tokens.delete(accountKey(identity));
  const restarted = f.restartClient();
  restarted.configureAccountRecovery(async () => {});
  await restarted.initialize();
  expect(restarted.getSnapshot().accounts).toMatchObject([{ state: "needs_sign_in", recoveryPending: "needs_sign_in" }]);
}, 30_000);

it("journals recovery before credential invalidation and purges the ended account namespace", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { engine, replica, manager } = await f.open(identity);
  await engine.sync();
  let intent = null;
  const recovery = new AccountRecovery(manager, f.replicaIdentity(identity), {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  const pinned = await f.client.pinAccount(identity);
  const reason = [];
  f.client.configureAccountRecovery(async (account, why) => {
    expect(account).toEqual(identity);
    expect(f.tokens.has(accountKey(identity))).toBe(true);
    reason.push(why);
    await recovery.begin(why, replica);
  });
  const token = f.tokens.get(accountKey(identity)).refreshToken;
  ok(await f.browser.post("/api/oauth/revoke", new URLSearchParams({ token }).toString(), { "content-type": "application/x-www-form-urlencoded" }));
  expect(await engine.sync()).toMatchObject({ phase: "paused", reason: "session_revoked" });
  expect(reason).toEqual(["session_revoked"]);
  expect(intent).toMatchObject({ phase: "purge" });
  expect(f.tokens.has(accountKey(identity))).toBe(false);
  await expect(pinned.request(mobileApiPrefix + "/sessions/current")).rejects.toMatchObject({ code: "cancelled" });
  expect(await recovery.finish()).toBe(true);
  await expect(replica.read("SELECT * FROM sync_frames")).rejects.toThrow();
  expect(intent).toBeNull();
}, 30_000);

it("accepts only known reset reasons and keeps five matching recovery catalogues", () => {
  expect(apiError(409, { error: "catalog_changes_retry", reason: "baseline_required" }).details.reason).toBe("baseline_required");
  expect(apiError(409, { error: "catalog_changes_retry", reason: "batch_unknown" }).details.reason).toBeUndefined();
  expect(apiError(409, { error: "catalog_changes_retry", reason: "generation_changed" }).details.reason).toBeUndefined();
  expect(apiError(409, { error: "catalog_snapshot_only", reason: "projection_budget", retryAfter: 25 }).details.retryAfterMs).toBe(25_000);
  expect(Object.keys(recoveryMessages)).toEqual(["en", "fr", "de", "es", "it"]);
  for (const catalogue of Object.values(recoveryMessages)) {
    expect(Object.keys(catalogue)).toEqual(Object.keys(recoveryMessages.en));
    expect(Object.values(catalogue).every((value) => value.trim().length > 0)).toBe(true);
  }
});
