import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { accountKey } from "../../src/connection/types";
import { foregroundTimerAlerts } from "../../src/plugins/timer/core/alerts";
import { defaults, initialState, MINUTE, skip, start, stop } from "../../src/plugins/timer/core/clock";
import { TimerController, trackedTimer } from "../../src/plugins/timer/core/controller";
import { refreshAccountTimer } from "../../src/plugins/timer/core/remote";
import { appendDocumentUpdate, putSearchEntry } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { discardTimerTail, readTimer } from "../../src/plugins/timer/core/store";
import { frameKey, readCatalogState } from "../../src/sync/catalog";
import { pendingSyncWork, planBatch } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture({ legacyTimer = false } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const sqlite = instance.app.db.$client;
  const calls = [];
  const timerCalls = [];
  const orderedCalls = [];
  let rejectTimerBody = false;
  let dropReply;
  let keepNextTimerReplay = false;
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
      const timerCommand = /\/personal\/timer\/(start|stop)$/.test(request.url);
      const response =
        timerCommand && rejectTimerBody ? await local.transport({ ...request, body: JSON.stringify({ invalid: true }) }) : await local.transport(request);
      if (legacyTimer && response.status === 200 && request.url.endsWith("/api/mobile/discovery")) {
        const descriptor = JSON.parse(response.body);
        delete descriptor.operations.personal.timerSync;
        return { ...response, body: JSON.stringify(descriptor) };
      }
      if (timerCommand || request.url.endsWith(mobileApiPrefix + "/commands")) {
        const observed = { request: request.body, response: response.body };
        (timerCommand ? timerCalls : calls).push(observed);
        orderedCalls.push(observed);
        if (keepNextTimerReplay && timerCommand) keepNextTimerReplay = false;
        else if (dropReply) {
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
  cleanup.push(() => removeTestTempDir(root));
  const replicaIdentity = (identity) => ({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
  let offset = 0;
  let time = Date.now();
  function turn(ms = 60_000) {
    time += ms;
  }
  async function signIn(cookie, server = instance, connection = client) {
    const pinned = server === instance && connection === client ? profile : await connection.connectServer(server.issuer);
    const { handle, authorizeUrl } = await connection.beginAuthorization(pinned, { redirectUri: "https://nibloft.com/ipad/callback" });
    return connection.completeAuthorization(handle, await server.approve(authorizeUrl, cookie));
  }
  async function open(identity, existing, connection = client, directory = root) {
    const manager = existing ?? new ReplicaManager(nodeSql, nodeFiles(directory));
    if (!existing) manager.registerUnsentWork(pendingSyncWork);
    const replica = await manager.open(replicaIdentity(identity));
    cleanup.push(() => replica.close());
    const transport = connectionTransport(connection, identity);
    const engine = SyncEngine.open(replica, {
      transport: { ...transport, changes: (input, session) => transport.changes({ ...input, limit: 1 }, session) },
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
      now: () => time + offset,
      jitter: () => 0.5,
    });
    return { replica, engine, transport, manager };
  }
  async function secondDevice() {
    let secondCatalog = { profiles: [], accounts: [] };
    const credentials = new Map();
    const connection = new ConnectionClient({
      ...deps,
      vault: {
        loadCatalog: async () => structuredClone(secondCatalog),
        saveCatalog: async (value) => {
          secondCatalog = structuredClone(value);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(credentials.get(key) ?? null),
        write: async (key, value) => {
          credentials.set(key, structuredClone(value));
        },
        remove: async (key) => {
          credentials.delete(key);
        },
      },
    });
    const identity = await signIn(instance.cookie, instance, connection);
    return { ...(await open(identity, undefined, connection, join(root, "second-device"))), connection, identity };
  }
  return {
    browser,
    secondDevice,
    client,
    setCatalogUnavailable: (value) => {
      catalogUnavailable = value;
    },
    restartClient: () => new ConnectionClient(deps),
    calls,
    timerCalls,
    orderedCalls,
    rejectTimerBody: () => {
      rejectTimerBody = true;
    },
    keepNextTimerReplay: () => {
      keepNextTimerReplay = true;
    },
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
  const fresh = await session.transport.snapshot(undefined, undefined, session.transport.sidebarProjection?.() ? 2 : undefined);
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

it("keeps the database edit through a lost reply and catalog pull, then shows concurrent browser values", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Offline numbers" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await f.browser.post(db + "/properties", { name: "Amount", type: "number" }));
  const { property: double } = ok(
    await f.browser.post(db + "/properties", {
      name: "Double",
      type: "formula",
      config: { expression: 'prop("Amount") * 2' },
    }),
  );
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Original", values: { [amount.id]: 2 } }));
  const { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });

  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  const selected = { databaseId: database.id };
  await model.follow(selected);
  expect(await model.refresh(selected)).toBe("current");
  const view = model.openView(selected);
  cleanup.push(async () => view.close());
  const read = async () => (await view.read(0, 10)).rows[0].row.values;
  expect((await read())[amount.id]).toBe(2);

  const first = await model.setCells(selected, row.id, { [amount.id]: 8 });
  expect((await read())[double.id]).toEqual({ kind: "number", value: 16 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.turn(1_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]).toEqual(f.calls[0]);
  expect(JSON.parse(f.calls[0].request).commands[0].id).toBe(first);
  expect(await engine.readLocalFields(row.id)).toEqual({ ["p:" + amount.id]: 8 });
  expect((await read())[amount.id]).toBe(8);
  expect(ok(await f.browser.get(db)).database.rows[0].values[amount.id]).toBe(8);
  await model.refresh(selected);
  expect(await engine.readLocalFields(row.id)).toEqual({});
  expect(await read()).toEqual(ok(await f.browser.get(db)).database.rows[0].values);

  const second = await f.secondDevice();
  expect(await second.engine.sync()).toEqual({ phase: "idle" });
  const otherModel = new DatabaseModel(second.replica, {
    accountId: second.identity.userId,
    sync: second.engine,
    transport: databaseTransport(second.connection, second.identity),
  });
  await otherModel.follow(selected);
  await otherModel.refresh(selected);
  const title = database.properties.find((p) => p.type === "title");
  await model.setCells(selected, row.id, { [amount.id]: 11 });
  await otherModel.setCells(selected, row.id, { [title.id]: "Edited on the second iPad" });
  expect((await read())[amount.id]).toBe(11);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [amount.id]: 14 } }));
  expect(await second.engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.readWriteFailures(selected)).toMatchObject([{ reason: "conflicted", propertyNames: { ["p:" + amount.id]: "Amount" } }]);
  expect((await read())[amount.id]).toBe(14);
  await model.refresh(selected);
  expect(await read()).toEqual(ok(await f.browser.get(db)).database.rows[0].values);
  expect((await read())[title.id]).toBe("Edited on the second iPad");
  await otherModel.refresh(selected);
  const otherView = otherModel.openView(selected);
  expect((await otherView.read()).rows[0].row.values).toEqual(await read());
  otherView.close();

  await model.setCells(selected, row.id, { [amount.id]: 22 });
  ok(await f.browser.patch("/api/pages/" + row.id, { locked: true }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.readWriteFailures(selected)).toMatchObject([{ reason: "conflicted" }, { reason: "locked" }]);
  expect((await read())[amount.id]).toBe(14);

  const created = randomUUID();
  await model.createRow(selected, { id: created, title: "Offline row", after: null, values: { [amount.id]: 5 } });
  expect((await view.read(0, 1)).rows[0].row).toMatchObject({ id: created, values: { [double.id]: { kind: "number", value: 10 } } });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.refresh(selected);
  const browserRows = ok(await f.browser.get(db)).database.rows;
  expect(browserRows[0].id).toBe(created);
  expect((await view.read(0, 2)).rows.map(({ row }) => row.values)).toEqual(browserRows.map(({ values }) => values));
}, 20_000);

const timerRoute = "/api/plugins/timer/state";

async function openTimer(f, identity, services = {}, existing) {
  const account = await f.open(identity, existing);
  const controller = new TimerController(account.replica, account.engine, {
    alerts: foregroundTimerAlerts(),
    phaseEnded: () => undefined,
    ...services,
  });
  cleanup.push(() => controller.dispose());
  await controller.setForeground(true);
  return { ...account, controller, refresh: () => refreshAccountTimer(controller, f.client, identity) };
}

it("shares an iPad start and a browser stop across an offline reconnect", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const { engine, controller, refresh } = await openTimer(f, identity);
  expect((await engine.sync()).phase).toBe("idle");
  await refresh();
  expect(controller.getSnapshot().enabled).toBe(true);
  const observed = controller.getSnapshot().server;
  await controller.command("toggle");
  expect(controller.getSnapshot().state.status).toBe("running");
  await engine.sync();
  const { state: webState } = (await f.browser.get(timerRoute)).json();
  expect(webState).toMatchObject({ rev: 1, status: "running" });
  expect(controller.getSnapshot().state.runningSince).toBe(webState.runningSince);
  await controller.acceptRemote(observed, observed);
  expect(controller.getSnapshot().state).toMatchObject({ rev: 1, status: "running" });
  f.instance.setOffline(true);
  const response = await f.browser.put(timerRoute, { baseRev: 1, state: stop(webState, Date.now()) });
  expect(response.statusCode).toBe(200);
  expect(controller.getSnapshot().state.status).toBe("running");
  f.instance.setOffline(false);
  await refresh();
  expect(controller.getSnapshot()).toMatchObject({ notice: "updated", state: { rev: 2, status: "idle" } });
});

it("recovers a locally applied start after termination and sends byte-for-byte retries for start and stop", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  let device = await openTimer(f, identity);
  await device.engine.sync();
  await device.refresh();
  await device.controller.command("toggle");
  device.controller.dispose();
  await device.replica.close();
  expect(f.timerCalls).toHaveLength(0);

  device = await openTimer(f, identity, {}, device.manager);
  expect(device.controller.getSnapshot()).toMatchObject({ state: { rev: 1, status: "running" }, pending: [expect.any(String)] });
  await device.controller.command("stop");
  expect(device.controller.getSnapshot()).toMatchObject({ state: { rev: 2, status: "idle" }, pending: [expect.any(String), expect.any(String)] });
  f.dropReply();
  expect((await device.engine.sync()).phase).toBe("retry");
  f.turn();
  f.dropReply();
  // Let the start replay through, then drop the stop's response.
  f.keepNextTimerReplay();
  expect((await device.engine.sync()).phase).toBe("retry");
  f.turn();
  expect((await device.engine.sync()).phase).toBe("idle");
  await device.controller.refresh();
  const requests = f.timerCalls.map(({ request }) => JSON.parse(request));
  expect(requests.map(({ command }) => [command.type, command.payload.input.baseRev])).toEqual([
    ["timer.start", 0],
    ["timer.start", 0],
    ["timer.stop", 1],
    ["timer.stop", 1],
  ]);
  expect(requests[0]).toEqual(requests[1]);
  expect(requests[2]).toEqual(requests[3]);
  expect(requests.every(({ command }) => command.id === command.payload.id)).toBe(true);
  expect((await f.browser.get(timerRoute)).json().state).toMatchObject({ rev: 2, status: "idle" });
  expect(device.controller.getSnapshot().pending).toEqual([]);
}, 25_000);

it("adopts a conflict, drops the stale dependent write and preserves a completed focus phase", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  let now = Date.now();
  const delivered = [];
  const { engine, controller, refresh } = await openTimer(f, identity, { now: () => now, phaseEnded: (alert) => delivered.push(alert) });
  await engine.sync();
  await refresh();
  await controller.command({ duration: "focus", minutes: 1 });
  await controller.command("toggle");
  const remote = start({ ...initialState(), mode: "stopwatch" }, now + 1);
  expect((await f.browser.put(timerRoute, { baseRev: 0, state: remote })).statusCode).toBe(200);
  now += MINUTE;
  await controller.refresh();
  expect(controller.getSnapshot().state.phase).toBe("short");
  await controller.command("stop"); // The requested stop depends on the still-pending start.
  expect(delivered.map(({ kind }) => kind)).toEqual(["focus"]);
  await engine.sync();
  await controller.refresh();
  expect(f.timerCalls).toHaveLength(1);
  expect(controller.getSnapshot()).toMatchObject({
    state: { rev: 1, status: "running", mode: "stopwatch" },
    pending: [],
    notice: "conflict",
    completions: [{ id: delivered[0].id, kind: "focus", focusMs: MINUTE }],
  });
  expect(delivered).toHaveLength(1);
  expect(await engine.readNotSentCount()).toBe(0);
}, 20_000);

it("stops a running Timer when discovery withdraws it and keeps the entry disabled until it returns", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const alerts = { scheduleTimerAlert: vi.fn(async () => {}), cancelTimerAlert: vi.fn(async () => {}), completeTimerAlert: vi.fn(async () => true) };
  const { engine, controller, refresh } = await openTimer(f, identity, { alerts });
  await engine.sync();
  await refresh();
  await controller.command("toggle");
  await engine.sync();
  await controller.refresh();
  const scheduled = alerts.scheduleTimerAlert.mock.calls[0][0];
  await controller.command("skip");
  expect(controller.getSnapshot().pending).toHaveLength(1);
  expect((await f.browser.patch("/api/admin/plugins/timer", { enabled: false })).statusCode).toBe(200);
  await refresh();
  expect(controller.getSnapshot()).toMatchObject({ enabled: false, state: { status: "idle" }, pending: [], notice: "disabled" });
  expect(alerts.cancelTimerAlert).toHaveBeenCalledWith(scheduled.id);
  expect(alerts.cancelTimerAlert).toHaveBeenCalledTimes(2);
  await controller.command("toggle");
  await engine.sync();
  expect(f.timerCalls).toHaveLength(1);
  expect((await f.browser.patch("/api/admin/plugins/timer", { enabled: true })).statusCode).toBe(200);
  await refresh();
  expect(controller.getSnapshot()).toMatchObject({ enabled: true, state: { status: "idle" } });
  await engine.sync();
  const { state } = (await f.browser.get(timerRoute)).json();
  expect(state).toMatchObject({ status: "idle", rev: 2 });
});

it("deduplicates completion through rescheduling, suspend, relaunch and adoption of the same running phase", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  let now = Date.now();
  const phaseEnded = vi.fn();
  const alerts = { scheduleTimerAlert: vi.fn(async () => {}), cancelTimerAlert: vi.fn(async () => {}), completeTimerAlert: vi.fn(async () => true) };
  const services = { alerts, now: () => now, phaseEnded };
  let device = await openTimer(f, identity, services);
  await device.engine.sync();
  await device.refresh();
  await device.controller.command({ duration: "countdown", minutes: 1 });
  await device.controller.command({ mode: "countdown" });
  await device.controller.command("toggle");
  const original = device.controller.getSnapshot().state;
  const first = alerts.scheduleTimerAlert.mock.calls[0][0];
  await device.controller.refresh();
  expect(alerts.scheduleTimerAlert).toHaveBeenCalledTimes(1);

  now += 1_000;
  await device.controller.command("toggle");
  expect(alerts.cancelTimerAlert).toHaveBeenCalledExactlyOnceWith(first.id);
  now += 1_000;
  await device.controller.command("toggle");
  const resumed = alerts.scheduleTimerAlert.mock.calls[1][0];
  expect(resumed).toMatchObject({ id: first.id, fireAt: first.fireAt + 1_000 });
  await device.controller.setForeground(false);
  now += MINUTE;
  await device.controller.refresh();
  expect(phaseEnded).not.toHaveBeenCalled();
  device.controller.dispose();
  await device.replica.close();

  device = await openTimer(f, identity, services, device.manager);
  expect(device.controller.getSnapshot().state.status).toBe("idle");
  expect(alerts.completeTimerAlert).toHaveBeenCalledExactlyOnceWith(resumed);
  expect(phaseEnded).toHaveBeenCalledExactlyOnceWith(resumed);
  expect(alerts.scheduleTimerAlert).toHaveBeenCalledTimes(2);
  // A concurrent browser write uses the same phase clock. Its conflict must not replay completion.
  expect((await f.browser.put(timerRoute, { baseRev: 0, state: original })).statusCode).toBe(200);
  await device.engine.sync();
  await device.controller.refresh();
  expect(device.controller.getSnapshot().notice).toBe("conflict");
  expect(alerts.scheduleTimerAlert).toHaveBeenCalledTimes(2);
  expect(alerts.completeTimerAlert).toHaveBeenCalledTimes(1);
  expect(phaseEnded).toHaveBeenCalledTimes(1);
});

it("P1 settles a disabled Timer refusal and still sends a later page rename", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Before");
  const { engine, controller, refresh, replica } = await openTimer(f, identity);
  await engine.sync();
  await refresh();
  await controller.command("toggle");
  await rename(engine, page, "After");
  ok(await f.browser.patch("/api/admin/plugins/timer", { enabled: false }));
  expect((await engine.sync()).phase).toBe("idle");
  await controller.refresh();
  expect(JSON.parse(f.timerCalls[0].response).outcomes[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(controller.getSnapshot().notice).toBe("permissionRefused");
  expect(await engine.readNotSentCount()).toBe(0);
  expect(await replica.read(pendingSyncWork.query)).toEqual([]);
  expect(ok(await f.browser.get("/api/pages/" + page)).page.title).toBe("After");
  await refresh();
  expect(controller.getSnapshot()).toMatchObject({ enabled: false, notice: "disabled" });
}, 25_000);

it("P2 advances a web break locally without writing a phase change", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const now = Date.now();
  const phaseEnded = vi.fn();
  const { engine, controller, refresh } = await openTimer(f, identity, { now: () => now, phaseEnded });
  await engine.sync();
  const web = start(initialState({ focus: 1, short: 1, long: 1, rounds: 4, countdown: 1 }), now - 2 * MINUTE - 5000);
  const { state: saved } = ok(await f.browser.put(timerRoute, { baseRev: 0, state: web }));
  await refresh();
  await controller.refresh();
  expect(controller.getSnapshot()).toMatchObject({
    state: { status: "paused", phase: "focus", round: 2 },
    completions: [{ kind: "focus" }, { kind: "short" }],
  });
  expect(phaseEnded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "short" }));
  await engine.sync();
  expect(ok(await f.browser.get(timerRoute)).state).toEqual(saved);
  expect(f.timerCalls).toEqual([]);
}, 25_000);

it("P3 guards tracked sessions through stop, skip and the toggle used by keyboard and VoiceOver", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const { engine, controller, refresh } = await openTimer(f, identity);
  await engine.sync();
  const { state: saved } = ok(
    await f.browser.put(timerRoute, {
      baseRev: 0,
      state: { ...start(initialState(), Date.now() - 10 * MINUTE), trackerId: "test-tracker" },
    }),
  );
  await refresh();
  expect(trackedTimer(controller.getSnapshot())).toBe(true);
  for (const action of ["stop", "skip", "toggle"]) await controller.command(action);
  await engine.sync();
  expect(ok(await f.browser.get(timerRoute)).state).toEqual(saved);
  expect(f.timerCalls).toEqual([]);
}, 25_000);

it("P4 adopts a simultaneous manual phase change, clears review and sends the later page rename", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Before");
  const now = Date.now();
  const { engine, controller, refresh } = await openTimer(f, identity, { now: () => now });
  await engine.sync();
  const { state: saved } = ok(await f.browser.put(timerRoute, { baseRev: 0, state: start(initialState(), now - 2000) }));
  await refresh();
  await controller.command("skip");
  await rename(engine, page, "After");
  const { state: winner } = ok(await f.browser.put(timerRoute, { baseRev: saved.rev, state: { ...skip(saved, now, defaults), writeId: "browser-winner" } }));
  await engine.sync();
  await controller.refresh();
  expect(controller.getSnapshot()).toMatchObject({ notice: "conflict", state: winner, pending: [] });
  expect(await engine.readNotSentCount()).toBe(0);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get("/api/pages/" + page)).page.title).toBe("After");
}, 25_000);

it("P5 skips past alert scheduling even when a server read completes in the background", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const now = Date.now();
  const alerts = { scheduleTimerAlert: vi.fn(async () => {}), cancelTimerAlert: vi.fn(async () => {}), completeTimerAlert: vi.fn(async () => true) };
  const { engine, controller, refresh } = await openTimer(f, identity, { alerts, now: () => now });
  await engine.sync();
  await controller.setForeground(false);
  ok(
    await f.browser.put(timerRoute, {
      baseRev: 0,
      state: start({ ...initialState(), mode: "countdown", durations: { ...defaults.durations, countdown: 1 } }, now - 2 * MINUTE),
    }),
  );
  await refresh();
  expect(alerts.scheduleTimerAlert).not.toHaveBeenCalled();
  await controller.setForeground(true);
  expect(alerts.completeTimerAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "countdown" }));
  expect(f.timerCalls).toEqual([]);
}, 25_000);

it("isolates a Timer start between two page renames and acknowledges all three", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const space = await f.browser.personalWorkspace();
  const before = await f.browser.createPage(space, "First original");
  const after = await f.browser.createPage(space, "Second original");
  const { engine, controller, refresh } = await openTimer(f, identity);
  await engine.sync();
  await refresh();
  const first = await rename(engine, before, "First renamed");
  await controller.command("toggle");
  const timer = controller.getSnapshot().pending[0];
  const last = await rename(engine, after, "Second renamed");
  await engine.sync();
  const result = f.orderedCalls.map(({ request, response }) => {
    const input = JSON.parse(request);
    const outcomes = JSON.parse(response).outcomes;
    return {
      commands: (input.commands ?? [input.command]).map((command) => [command.id, command.type]),
      outcomes: outcomes.map((outcome) => [outcome.id, outcome.outcome]),
    };
  });
  expect(result).toEqual([
    { commands: [[first, "page.rename"]], outcomes: [[first, "applied"]] },
    { commands: [[timer, "timer.start"]], outcomes: [[timer, "applied"]] },
    { commands: [[last, "page.rename"]], outcomes: [[last, "applied"]] },
  ]);
  expect(ok(await f.browser.get("/api/pages/" + before)).page.title).toBe("First renamed");
  expect(ok(await f.browser.get("/api/pages/" + after)).page.title).toBe("Second renamed");
  expect(controller.getSnapshot().pending).toEqual([]);
}, 20_000);

it("Drops a Timer selected for dispatch if the replica removes it before marking it sent", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const { engine, controller, refresh, replica } = await openTimer(f, identity);
  await engine.sync();
  await refresh();
  await controller.command("toggle");
  const write = replica.write.bind(replica);
  const { session, watermark } = await replica.readSnapshot(readCatalogState);
  const pending = controller.getSnapshot().pending;
  const spy = vi.spyOn(replica, "write").mockImplementationOnce(async (work) => {
    await write((tx) => discardTimerTail(tx, pending));
    return write(work);
  });
  try {
    expect(
      await planBatch(
        replica,
        { session, generation: watermark.incarnation },
        async () => false,
        new Set(),
        { randomBytes },
        async () => undefined,
      ),
    ).toEqual([]);
  } finally {
    spy.mockRestore();
  }
}, 25_000);

it.each(["content", "lineage"])(
  "settles a Timer %s failure atomically without held work",
  async (failure) => {
    const f = await fixture({ legacyTimer: true });
    const identity = await f.signIn(f.instance.cookie);
    const { engine, controller, refresh, replica } = await openTimer(f, identity);
    await engine.sync();
    await refresh();
    await controller.command("toggle");
    if (failure === "content") f.rejectTimerBody();
    else f.rotate();
    await engine.sync();
    await controller.refresh();
    expect(controller.getSnapshot()).toMatchObject({ notice: "saveError", state: { status: "idle" }, pending: [] });
    expect(await engine.readNotSentCount()).toBe(0);
    expect(await replica.read(pendingSyncWork.query)).toEqual([]);
  },
  25_000,
);

it("refuses generic resubmit of a legacy held Timer command", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const { engine, controller, refresh, replica } = await openTimer(f, identity);
  await engine.sync();
  await refresh();
  await controller.command("toggle");
  const [id] = controller.getSnapshot().pending;
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'validation' WHERE id = ?", [id]);
  });
  await expect(engine.resubmitNotSent(id)).rejects.toThrow("Refresh the action definition");
  expect(f.timerCalls).toEqual([]);
}, 25_000);

it("scrubs the Timer projection and completions while recovery holds unrelated unsent work", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  const page = await f.browser.createPage(await f.browser.personalWorkspace(), "Before");
  const now = Date.now();
  const device = await openTimer(f, identity, { now: () => now });
  const { engine, refresh, replica } = device;
  await engine.sync();
  ok(await f.browser.put(timerRoute, { baseRev: 0, state: start(initialState({ ...defaults.durations, focus: 1 }), now - 2 * MINUTE) }));
  await refresh();
  expect(await replica.readSnapshot(readTimer)).toMatchObject({ enabled: true, server: { rev: 1 }, completions: [{ kind: "focus" }] });
  await rename(engine, page, "Unsent");
  const recovery = recoveryFor(f, identity, device);
  await f.client.signOut(identity);
  expect(await recovery.finish()).toBe(false);
  expect(await replica.read("SELECT value FROM timer_snapshot")).toEqual([]);
  expect((await recovery.getIntent()).scrubbed).toBe(true);
}, 20_000);

it("sends pause as a server-accepted idle state and resumes the retained clock", async () => {
  const f = await fixture({ legacyTimer: true });
  const identity = await f.signIn(f.instance.cookie);
  let now = Date.now();
  const { engine, controller, refresh } = await openTimer(f, identity, { now: () => now });
  await engine.sync();
  await refresh();
  await controller.command("toggle");
  await engine.sync();
  now += 5421;
  await controller.command("toggle");
  await engine.sync();
  await refresh();
  expect(ok(await f.browser.get(timerRoute)).state).toMatchObject({ status: "idle", rev: 2 });
  expect(controller.getSnapshot().state).toMatchObject({ status: "paused", phaseElapsed: 5421, rev: 2 });
  now += MINUTE;
  await controller.command("toggle");
  await engine.sync();
  expect(ok(await f.browser.get(timerRoute)).state).toMatchObject({ status: "running", phaseElapsed: 5421, runningSince: now, rev: 3 });
  expect(f.timerCalls.map(({ response }) => JSON.parse(response).outcomes[0].outcome)).toEqual(["applied", "applied", "applied"]);
}, 25_000);

it.each(["pull-first", "send-first"])(
  "keeps a queued database edit through an unrelated grant change (%s)",
  async (order) => {
    const f = await fixture();
    const { browser } = f;
    const editor = await inviteUser(f.instance.app, browser, { name: "Editor", email: "editor@example.test", password: "editor-password" });
    const userId = ok(await editor.get("/api/auth/me")).user.id;
    const workspaceId = ok(await browser.post("/api/workspaces", { name: "Source" })).workspace.id;
    const other = ok(await browser.post("/api/workspaces", { name: "Related" })).workspace.id;
    ok(await browser.put("/api/workspaces/" + workspaceId + "/members", { userId, role: "editor" }));
    const db = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Work" })).database;
    const related = ok(await browser.post("/api/databases", { workspaceId: other, parentId: null, title: "Other" })).database;
    const route = "/api/databases/" + db.id;
    const amount = ok(await browser.post(route + "/properties", { name: "Amount", type: "number" })).property;
    ok(await browser.post(route + "/properties", { name: "Related", type: "relation", config: { databaseId: related.id } }));
    const row = ok(await browser.post(route + "/rows", { values: { [amount.id]: 1 } })).row;
    const identity = await f.signIn(editor.cookie);
    const { engine, replica } = await f.open(identity);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const model = new DatabaseModel(replica, { accountId: userId, sync: engine, transport: databaseTransport(f.client, identity) });
    const selected = { databaseId: db.id };
    await model.follow(selected);
    expect(await model.refresh(selected)).toBe("current");
    await model.setCells(selected, row.id, { [amount.id]: 7 });
    const base = [{ base_values: JSON.stringify({ ["p:" + amount.id]: 1 }) }];
    expect(await replica.read("SELECT base_values FROM sync_outbox")).toEqual(base);

    ok(await browser.put("/api/workspaces/" + other + "/members", { userId, role: "viewer" }));
    if (order === "pull-first") {
      expect(await model.refresh(selected)).toBe("current");
      expect(await replica.read("SELECT base_values FROM sync_outbox")).toEqual(base);
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selected)).toBe("current");
    expect(await model.readWriteFailures(selected)).toEqual([]);
    expect(ok(await browser.get(route)).database.rows[0].values[amount.id]).toBe(7);
  },
  30_000,
);

it.each(["guest editor", "guest viewer", "member", "viewer"])(
  "keeps write permissions consistent for a %s",
  async (role) => {
    const f = await fixture();
    const { browser } = f;
    const workspaceId = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
    const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Shared rows" }));
    const route = "/api/databases/" + database.id;
    const amount = ok(await browser.post(route + "/properties", { name: "Amount", type: "number" })).property;
    const row = ok(await browser.post(route + "/rows", { values: { [amount.id]: 1 } })).row;
    ok(await browser.post(route + "/rows", { title: "Not shared" }));
    let reader;
    const member = role === "member" || role === "viewer";
    const readOnly = role === "viewer" || role === "guest viewer";
    if (member) {
      reader = await inviteUser(f.instance.app, browser, { name: "Member", email: "member@example.test", password: "member-password" });
      const userId = ok(await reader.get("/api/auth/me")).user.id;
      ok(await browser.put("/api/workspaces/" + workspaceId + "/members", { userId, role: readOnly ? "viewer" : "editor" }));
    } else {
      const roleName = role.split(" ")[1];
      const email = roleName + "@guest.test";
      const grant = ok(await browser.post("/api/pages/" + row.id + "/guests", { email, role: roleName }));
      reader = new Client(f.instance.app);
      ok(await reader.post("/api/invitations/" + grant.url.split("/invite/")[1] + "/accept", { name: "Guest", email, password: "guest-password" }));
    }
    const identity = await f.signIn(reader.cookie);
    const { engine, replica } = await f.open(identity);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
    const databaseSelection = { databaseId: database.id };
    const selected = member ? databaseSelection : { ...databaseSelection, rowId: row.id };
    await model.follow(selected);
    expect(await model.refresh(selected)).toBe("current");
    const view = model.openView(selected);
    cleanup.push(async () => view.close());
    expect((await view.read()).info.canEditCells).toBe(!readOnly);
    if (readOnly) {
      await expect(model.setCells(selected, row.id, { [amount.id]: 5 })).rejects.toThrow("does not permit edits");
      expect((await reader.patch(route + "/rows/" + row.id, { values: { [amount.id]: 6 } })).statusCode).toBeGreaterThanOrEqual(400);
    } else {
      await model.setCells(selected, row.id, { [amount.id]: 5 });
      if (role === "guest editor") {
        const expected = await replica.read("SELECT base_values FROM sync_outbox");
        await model.follow(databaseSelection);
        expect(await model.refresh(databaseSelection)).toBe("unavailable");
        expect(await replica.read("SELECT base_values FROM sync_outbox")).toEqual(expected);
        expect((await view.readRow(row.id)).row.values[amount.id]).toBe(5);
      }
      expect(await engine.sync()).toEqual({ phase: "idle" });
      expect(await model.readWriteFailures(selected)).toEqual([]);
      expect(ok(await browser.get(route + "/rows/" + row.id)).row.values[amount.id]).toBe(5);
    }
  },
  30_000,
);

it("D03 restarts with a cell edit and an inserted row made offline, then reconciles both exactly once", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Offline list" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await f.browser.post(db + "/properties", { name: "Amount", type: "number" }));
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Original", values: { [amount.id]: 1 } }));
  const selection = { databaseId: database.id };
  const makeModel = ({ replica, engine }) =>
    new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  let account = await f.open(identity);
  await account.engine.sync();
  let model = makeModel(account);
  await model.follow(selection);
  await model.refresh(selection);

  f.instance.setOffline(true);
  const edit = await model.setCells(selection, row.id, { [amount.id]: 7 });
  const inserted = randomUUID();
  const create = await model.createRow(selection, { id: inserted, title: "After original", after: row.id });
  await account.replica.close();
  account = await f.open(identity);
  model = makeModel(account);
  const view = model.openView(selection);
  cleanup.push(async () => view.close());
  expect((await view.read(0, 2)).rows.map(({ row }) => row.id)).toEqual([row.id, inserted]);
  expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(7);

  f.instance.setOffline(false);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await model.refresh(selection);
  await account.engine.sync();
  const browserRows = ok(await f.browser.get(db)).database.rows;
  expect(browserRows.map(({ id }) => id)).toEqual([row.id, inserted]);
  expect(browserRows[0].values[amount.id]).toBe(7);
  const commands = f.calls.flatMap(({ request }) => JSON.parse(request).commands.map(({ id }) => id));
  expect(commands.filter((id) => id === edit)).toHaveLength(1);
  expect(commands.filter((id) => id === create)).toHaveLength(1);
  expect(await model.readWriteFailures(selection)).toEqual([]);
}, 120_000);

it.each(["browser-first", "ipad-first", "delete-property"])(
  "D03 reconciles an edit against %s",
  async (order) => {
    const f = await fixture();
    const identity = await f.signIn();
    const workspaceId = await f.browser.personalWorkspace();
    const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Offline edit" }));
    const db = "/api/databases/" + database.id;
    const { property: amount } = ok(await f.browser.post(db + "/properties", { name: "Amount", type: "number" }));
    const { row } = ok(await f.browser.post(db + "/rows", { title: "Original", values: { [amount.id]: 1 } }));
    const { engine, replica } = await f.open(identity);
    await engine.sync();
    const selection = { databaseId: database.id };
    const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
    await model.follow(selection);
    await model.refresh(selection);
    const view = model.openView(selection);
    cleanup.push(async () => view.close());
    const edit = await model.setCells(selection, row.id, { [amount.id]: 7 });
    const browserEdit = () => f.browser.patch(db + "/rows/" + row.id, { values: { [amount.id]: 8 } });
    if (order === "browser-first") ok(await browserEdit());
    if (order === "delete-property") ok(await f.browser.delete(db + "/properties/" + amount.id));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (order === "ipad-first") {
      expect(ok(await f.browser.get(db)).database.rows[0].values[amount.id]).toBe(7);
      ok(await browserEdit());
    }
    await model.refresh(selection);
    const failures = await model.readWriteFailures(selection);
    const projected = (await view.readRowWindow(row.id)).rows[0].row;
    const browser = ok(await f.browser.get(db)).database.rows[0];
    expect(projected.values[amount.id]).toBe(browser.values[amount.id]);
    if (order === "ipad-first") expect(failures).toEqual([]);
    else expect(failures).toMatchObject([{ command: { id: edit } }]);
    if (order === "delete-property") expect(projected.values).not.toHaveProperty(amount.id);
    else expect(projected.values[amount.id]).toBe(8);
  },
  120_000,
);

it("D03 writes and creates rows in a locked database and reports a locked-row refusal", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Locked database" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await f.browser.post(db + "/properties", { name: "Amount", type: "number" }));
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Lock separately", values: { [amount.id]: 1 } }));
  ok(await f.browser.patch("/api/pages/" + database.id, { locked: true }));
  const { engine, replica } = await f.open(identity);
  await engine.sync();
  const selection = { databaseId: database.id };
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  await model.follow(selection);
  await model.refresh(selection);
  const view = model.openView(selection);
  cleanup.push(async () => view.close());
  expect((await view.read(0, 0)).info).toMatchObject({ schema: { database: { locked: true } }, canEditCells: true, canCreate: true });
  const added = randomUUID();
  await model.createRow(selection, { id: added, title: "Added under lock" });
  await model.setCells(selection, row.id, { [amount.id]: 8 });
  await engine.sync();
  await model.refresh(selection);
  expect(ok(await f.browser.get(db)).database.rows).toMatchObject([
    { id: row.id, values: { [amount.id]: 8 } },
    { id: added, title: "Added under lock" },
  ]);

  ok(await f.browser.patch("/api/pages/" + row.id, { locked: true }));
  const command = await model.setCells(selection, row.id, { [amount.id]: 9 });
  await engine.sync();
  expect(await model.readWriteFailures(selection)).toMatchObject([
    { command: { id: command }, reason: "locked", propertyNames: { ["p:" + amount.id]: "Amount" } },
  ]);
  expect(ok(await f.browser.get(db)).database.rows[0].values[amount.id]).toBe(8);
}, 120_000);
