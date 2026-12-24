import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { builtins } from "../../src/gallery/builtins.generated";
import { GALLERY_BLUEPRINT_VERSION } from "../../src/reuse/contracts";
import { localDay } from "../../src/reuse/database";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { readReferenceDocument } from "../../src/library/document";
import { downloadWire } from "../../src/downloads/wire";
import { SidebarEdits } from "../../src/sidebar/edits";
import { DocumentDrafts } from "../../src/document/drafts";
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
import { pendingSyncWork, planBatch, uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture({ legacyTimer = false, observePath } = {}) {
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
  let dropRequest;
  let downgradeGallery = false;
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
      observePath?.(new URL(request.url).pathname);
      if (downgradeGallery && request.url.endsWith("/api/mobile/discovery")) {
        // A changed descriptor no longer matches the original ETag.
        request = { ...request, headers: { ...request.headers } };
        delete request.headers["if-none-match"];
      }
      if (dropRequest && request.url.endsWith(mobileApiPrefix + "/commands")) {
        dropRequest(request.body);
        dropRequest = undefined;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      const timerCommand = /\/personal\/timer\/(start|stop)$/.test(request.url);
      const response =
        timerCommand && rejectTimerBody ? await local.transport({ ...request, body: JSON.stringify({ invalid: true }) }) : await local.transport(request);
      if (downgradeGallery && response.status === 200 && request.url.endsWith("/api/mobile/discovery")) {
        const descriptor = JSON.parse(response.body);
        delete descriptor.operations.commands.galleryCreate;
        delete descriptor.operations.commands.galleryBlueprintVersion;
        return { ...response, body: JSON.stringify(descriptor) };
      }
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
    dropRequest: (record) => { dropRequest = record; },
    downgradeGallery: () => { downgradeGallery = true; },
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
  ]);
  expect(await b.engine.discardNotSent(refused)).toBe(false);
  expect(await b.replica.read("SELECT id FROM sync_outbox WHERE id = ?", [refused])).toEqual([{ id: refused }]);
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
  const fresh = await session.transport.snapshot(undefined, undefined, 2, { libraryMetadata: 1 });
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

it("locks the pending edit when the person explicitly signs out of an expired account", async () => {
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
      expect(text).not.toContain("Written offline");
      return false;
    }, String),
  ).toBe(false);
  await expect(recovery.discard()).rejects.toThrow("Confirm discarding unsent work first.");
  expect(f.calls).toEqual([]);
}, 30_000);

it("retains the unsent edit until a new authorized session follows sign-out", async () => {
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
  expect(share).not.toHaveBeenCalled();
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);

  await recovery.confirmation(true);
  await expect(recovery.discard()).rejects.toThrow("Confirm discarding unsent work first.");
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(page)).toEqual({ title: "Original" });
  const authorized = await f.signIn();
  expect(await recovery.resumeAfterSignIn(f.replicaIdentity(authorized), engine)).toBe(true);
  expect(await recovery.getIntent()).toBeNull();
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(page)).toEqual({ title: "End this iPad draft" });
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
    const date = ok(await browser.post(route + "/properties", { name: "During", type: "date" })).property;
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
    if (readOnly || !member) {
      await expect(model.setCells(selected, row.id, { [date.id]: { start: "2026-03-29", end: null } }, { checkAdvancedChoices: true })).rejects.toThrow(
        readOnly ? "does not permit edits" : "require access to the database",
      );
      expect(await model.schemaChoices(selected)).toBeUndefined();
    }
    if (readOnly) {
      await expect(model.setCells(selected, row.id, { [amount.id]: 5 })).rejects.toThrow("does not permit edits");
      expect((await reader.patch(route + "/rows/" + row.id, { values: { [amount.id]: 6 } })).statusCode).toBeGreaterThanOrEqual(400);
    } else {
      await model.setCells(selected, row.id, { [amount.id]: 5 });
      if (role === "guest editor") {
        const [catalogRow] = await replica.read("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + row.id]);
        expect(JSON.parse(catalogRow.frame)).toMatchObject({ kind: "row", parentId: null, role: "editor", tree: { section: "shared" } });
        const expected = await replica.read("SELECT base_values FROM sync_outbox");
        await model.follow(databaseSelection);
        expect(await model.refresh(databaseSelection)).toBe("unavailable");
        expect(await replica.read("SELECT base_values FROM sync_outbox")).toEqual(expected);
        expect((await view.readRow(row.id)).row.values[amount.id]).toBe(5);
      }
      expect(await engine.sync()).toEqual({ phase: "idle" });
      expect(await model.readWriteFailures(selected)).toEqual([]);
      expect(ok(await browser.get(route + "/rows/" + row.id)).row.values[amount.id]).toBe(5);
      if (role === "guest editor") {
        await model.refresh(selected);
        const held = await model.setCells(selected, row.id, { [amount.id]: 7 });
        ok(await browser.delete(`/api/pages/${row.id}/shares/${identity.userId}`));
        expect(await engine.sync()).toEqual({ phase: "idle" });
        expect(await engine.canCopyNotSent(held)).toBe(false);
        expect(await engine.discardNotSent(held)).toBe(false);
        expect(await replica.read("SELECT id, wire_command FROM sync_outbox WHERE id = ?", [held])).toEqual([{ id: held, wire_command: null }]);
        expect(ok(await browser.get(route + "/rows/" + row.id)).row.values[amount.id]).toBe(5);
      }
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
  await model.refreshFollowed();
  expect(await account.replica.read("SELECT id FROM sync_outbox WHERE state = 'applied'")).toEqual([]);
  expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(7);
  await account.engine.sync();
  const browserRows = ok(await f.browser.get(db)).database.rows;
  expect(browserRows.map(({ id }) => id)).toEqual([row.id, inserted]);
  expect(browserRows[0].values[amount.id]).toBe(7);
  const commands = f.calls.flatMap(({ request }) => JSON.parse(request).commands.map(({ id }) => id));
  expect(commands.filter((id) => id === edit)).toHaveLength(1);
  expect(commands.filter((id) => id === create)).toHaveLength(1);
  expect(await model.readWriteFailures(selection)).toEqual([]);
}, 120_000);

it("keeps a frozen partial write and its mixed bases through unpinned refresh, restart and receipt coverage", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Offline report" }));
  const selection = { databaseId: database.id };
  const db = "/api/databases/" + database.id;
  const amount = ok(await f.browser.post(db + "/properties", { name: "Amount", type: "number" })).property.id;
  const notes = ok(await f.browser.post(db + "/properties", { name: "Notes", type: "text" })).property.id;
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Report" }));
  const route = db + "/rows/" + row.id;
  const transport = databaseTransport(f.client, identity);
  const page = vi.spyOn(transport, "page");
  const open = async () => {
    const { replica, engine } = await f.open(identity);
    return { replica, engine, model: new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport }) };
  };
  const a = await open();
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  await a.model.follow(selection);
  expect(await a.model.refresh(selection)).toBe("current");
  page.mockClear();
  const first = await a.model.setCells(selection, row.id, { [amount]: 7, [notes]: "First" });
  ok(await f.browser.patch(route, { values: { [amount]: 7 } }));
  const revision = (await a.engine.revisions(row.id)).target.fields["p:" + amount].revision;
  f.dropReply();
  expect(await a.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const [wire] = JSON.parse(f.calls[0].request).commands;
  expect(wire.payload.values).toEqual({ [notes]: "First" });
  expect(wire.payload.exactBases).toBe(true);
  await a.model.refreshFollowed();
  await a.replica.close();
  const b = await open();
  await b.model.setCells(selection, row.id, { [amount]: 8, [notes]: "Second" });
  await b.model.refreshFollowed();
  expect(page).not.toHaveBeenCalled();
  f.turn(30_000);
  expect(await b.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[1]).toEqual(f.calls[0]);
  const [next] = JSON.parse(f.calls[2].request).commands;
  expect(next.base).toEqual({ ["p:" + amount]: revision, ["p:" + notes]: { commandId: first } });
  expect(next.payload.exactBases).toBe(true);
  await b.model.refreshFollowed();
  await b.model.refreshFollowed();
  expect(page.mock.calls.map(([scope, mode]) => [scope, mode])).toEqual([[selection, "projection"]]);
  expect(await b.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [amount]: 8, [notes]: "Second" });
}, 60_000);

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

async function advancedDatabase(f) {
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Advanced cells" }));
  const db = "/api/databases/" + database.id;
  const { database: related } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Places" }));
  const { row: place } = ok(await f.browser.post("/api/databases/" + related.id + "/rows", { title: "Dunes" }));
  const { row: otherPlace } = ok(await f.browser.post("/api/databases/" + related.id + "/rows", { title: "Harbour" }));
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Field report" }));
  const properties = {};
  for (const [type, name] of [
    ["date", "During"],
    ["person", "Reporter"],
    ["file", "Evidence"],
    ["relation", "Place"],
  ]) {
    const config = type === "relation" ? { databaseId: related.id } : undefined;
    properties[type] = ok(await f.browser.post(db + "/properties", { type, name, config, ...(config && { twoWay: true }) })).property;
  }

  const boundary = "advanced-existing-file";
  const bytes = Buffer.from("Field evidence.\n");
  const upload = Buffer.concat([
    Buffer.from("--" + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n'),
    bytes,
    Buffer.from("\r\n--" + boundary + "--\r\n"),
  ]);
  const { attachment } = ok(
    await f.browser.post("/api/pages/" + row.id + "/attachments", upload, { "content-type": "multipart/form-data; boundary=" + boundary }),
  );
  const file = { id: attachment.id, name: attachment.filename };
  return { db, selection: { databaseId: database.id }, target: { databaseId: related.id }, row, place, otherPlace, properties, file };
}

it("D06a persists advanced edits across an offline replica reopen and sends them once", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { db, selection, target, row, place, properties: p, file } = await advancedDatabase(f);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.file.id]: [file] } }));
  const build = ({ replica, engine }) =>
    new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  let account = await f.open(identity);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  let model = build(account);
  for (const selected of [selection, target]) {
    await model.follow(selected);
    expect(await model.refresh(selected)).toBe("current");
  }
  expect((await model.readRelationChoices(selection, p.relation.id, { text: "Dunes" })).rows).toEqual([{ id: place.id, title: "Dunes" }]);

  f.instance.setOffline(true);
  const values = {
    [p.date.id]: { start: "2026-03-28T22:15", end: "2026-03-29T02:30" },
    [p.person.id]: [identity.userId],
    [p.file.id]: null,
    [p.relation.id]: [place.id],
  };
  const ids = [];
  for (const [propertyId, value] of Object.entries(values)) ids.push(await model.setCells(selection, row.id, { [propertyId]: value }));
  await account.replica.close();
  account = await f.open(identity);
  model = build(account);
  const view = model.openView(selection);
  cleanup.push(async () => view.close());
  expect((await view.readRow(row.id)).row.values).toMatchObject(values);
  expect((await view.readRowWindow(row.id)).related[place.id]?.title).toBe("Dunes");
  const reciprocal = model.openView(target);
  cleanup.push(async () => reciprocal.close());
  expect((await reciprocal.readRow(place.id)).row.values[p.relation.config.twinPropertyId]).toEqual([row.id]);

  f.instance.setOffline(false);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await model.refresh(selection);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const commands = f.calls.flatMap(({ request }) => JSON.parse(request).commands.map(({ id }) => id));
  const failures = await model.readWriteFailures(selection);
  for (const [index, id] of ids.entries()) {
    expect(
      commands.filter((command) => command === id),
      JSON.stringify({ type: Object.keys(p)[index], failures }),
    ).toHaveLength(1);
  }
  expect(ok(await f.browser.get(db + "/rows/" + row.id)).row.values).toMatchObject(values);
  const peer = ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + place.id)).row;
  expect(peer.values[p.relation.config.twinPropertyId]).toEqual([row.id]);
  expect(failures).toEqual([]);
}, 120_000);

it.each(["browser-first", "ipad-first"])(
  "D06a reconciles the four advanced property types with %s writes",
  async (order) => {
    const f = await fixture();
    const identity = await f.signIn();
    const { db, selection, target, row, place, otherPlace, properties: p, file } = await advancedDatabase(f);
    const { engine, replica } = await f.open(identity);
    await engine.sync();
    const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
    for (const selected of [selection, target]) {
      await model.follow(selected);
      expect(await model.refresh(selected)).toBe("current");
    }
    const view = model.openView(selection);
    cleanup.push(async () => view.close());

    const mobileValues = {
      [p.date.id]: { start: "2026-11-03T11:00", end: null },
      [p.person.id]: [identity.userId],
      [p.file.id]: [file],
      [p.relation.id]: [place.id],
    };
    const browserValues = {
      [p.date.id]: { start: "2026-11-01", end: null },
      [p.person.id]: null,
      [p.file.id]: null,
      [p.relation.id]: [otherPlace.id],
    };
    // Establish nonempty browser state for the fields the browser is about to clear.
    ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.person.id]: [identity.userId], [p.file.id]: [file] } }));
    await model.refresh(selection);
    const oppositeMobileValues = { ...mobileValues, [p.person.id]: null, [p.file.id]: null };
    // The competing browser edit uses different values for those two fields.
    browserValues[p.person.id] = [identity.userId];
    browserValues[p.file.id] = [file];

    const edit = await model.setCells(selection, row.id, oppositeMobileValues);
    const browserEdit = () => f.browser.patch(db + "/rows/" + row.id, { values: browserValues });
    if (order === "browser-first") {
      // Update the two list fields first so writing the original value is also a real browser edit.
      ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.person.id]: null, [p.file.id]: null } }));
      ok(await browserEdit());
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (order === "ipad-first") {
      expect(ok(await f.browser.get(db + "/rows/" + row.id)).row.values, JSON.stringify(await model.readWriteFailures(selection))).toMatchObject(
        oppositeMobileValues,
      );
      ok(await browserEdit());
    }
    await model.refresh(selection);
    expect((await view.readRow(row.id)).row.values).toMatchObject(browserValues);
    const failures = await model.readWriteFailures(selection);
    if (order === "ipad-first") expect(failures).toEqual([]);
    else {
      expect(failures).toMatchObject([{ command: { id: edit } }]);
      expect(failures[0].propertyNames).toMatchObject({ ["p:" + p.date.id]: "During", ["p:" + p.relation.id]: "Place" });
    }
  },
  120_000,
);

it("D06a hides a revoked relation target and its refused offline edit", async () => {
  const f = await fixture();
  const { browser } = f;
  const member = await inviteUser(f.instance.app, browser, { name: "Reporter", email: "reporter@example.test", password: "reporter-password" });
  const userId = ok(await member.get("/api/auth/me")).user.id;
  const makeSpace = async (name, role) => {
    const { workspace } = ok(await browser.post("/api/workspaces", { name }));
    ok(await browser.put("/api/workspaces/" + workspace.id + "/members", { userId, role }));
    return workspace.id;
  };
  const reports = await makeSpace("Reports", "editor");
  const places = await makeSpace("Places", "viewer");
  const makeDatabase = async (workspaceId, title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const databaseId = await makeDatabase(reports, "Field reports");
  const targetId = await makeDatabase(places, "Sites");
  const route = "/api/databases/" + databaseId;
  const { property: relation } = ok(await browser.post(route + "/properties", { type: "relation", name: "Site", config: { databaseId: targetId } }));
  const { row } = ok(await browser.post(route + "/rows", { title: "Morning log" }));
  const { row: restricted } = ok(await browser.post("/api/databases/" + targetId + "/rows", { title: "Restricted marsh" }));

  const identity = await f.signIn(member.cookie);
  const { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const selection = { databaseId };
  const target = { databaseId: targetId };
  const model = new DatabaseModel(replica, { accountId: userId, sync: engine, transport: databaseTransport(f.client, identity) });
  for (const picked of [selection, target]) {
    await model.follow(picked);
    expect(await model.refresh(picked)).toBe("current");
  }
  expect((await model.readRelationChoices(selection, relation.id)).rows).toEqual([{ id: restricted.id, title: "Restricted marsh" }]);
  f.instance.setOffline(true);
  const id = await model.setCells(selection, row.id, { [relation.id]: [restricted.id] });
  ok(await browser.delete("/api/workspaces/" + places + "/members/" + userId));
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(target)).toBe("unavailable");
  expect(await model.refresh(selection)).toBe("current");
  expect(await model.readRelationChoices(selection, relation.id)).toBeUndefined();
  expect(ok(await browser.get(route + "/rows/" + row.id)).row.values[relation.id] ?? null).toBeNull();
  expect(await model.readWriteFailures(selection)).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE id = ?", [id])).toEqual([{ id }]);
}, 120_000);

it("D06a property definitions use browser validation and reject a stale signed update", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { db, selection, target, properties } = await advancedDatabase(f);
  const targetRoute = "/api/databases/" + target.databaseId;
  const { property: count } = ok(await f.browser.post(targetRoute + "/properties", { type: "number", name: "Visits" }));
  const { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  for (const picked of [selection, target]) {
    await model.follow(picked);
    expect(await model.refresh(picked)).toBe("current");
  }
  expect(model.supportsPropertyCommands()).toBe(true);
  expect((await model.schemaChoices(selection)).relations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ property: expect.objectContaining({ id: properties.relation.id }), targets: expect.arrayContaining([count]) }),
    ]),
  );

  const definitions = [
    { type: "formula", name: "Two plus two", config: { expression: "2 + 2" } },
    { type: "relation", name: "Another site", config: { databaseId: target.databaseId }, twoWay: true },
    { type: "rollup", name: "Total visits", config: { relationPropertyId: properties.relation.id, targetPropertyId: count.id, rollupFunction: "sum" } },
  ];
  for (const input of definitions) {
    const { property: browser } = ok(await f.browser.post(db + "/properties", { ...input, name: "Browser " + input.name }));
    const id = randomUUID();
    await model.saveProperty(selection, id, input.type, input);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    const { properties: projected } = ok(await f.browser.get(db)).database;
    const mobile = projected.find((property) => property.id === id);
    expect(mobile).toMatchObject({ name: input.name, type: browser.type, config: input.config });
    if (input.type === "relation") {
      expect(mobile.config.twinPropertyId).toBeTruthy();
      const { properties: twins } = ok(await f.browser.get(targetRoute)).database;
      expect(twins.find(({ id }) => id === mobile.config.twinPropertyId).config.twinPropertyId).toBe(id);
    } else expect(mobile.config).toEqual(browser.config);
  }

  const invalid = { name: "Broken", type: "formula", config: { expression: "2 +" } };
  expect((await f.browser.post(db + "/properties", invalid)).statusCode).toBe(400);
  const bad = await model.saveProperty(selection, randomUUID(), invalid.type, invalid);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: bad }, reason: "validation" }]);

  const { properties: projected } = ok(await f.browser.get(db)).database;
  const formula = projected.find((property) => property.name === "Two plus two");
  const proof = await model.schemaRevision(selection, formula);
  expect(proof?.target.fields.property.revision).toBeTruthy();
  f.instance.setOffline(true);
  const pending = await model.saveProperty(
    selection,
    formula.id,
    formula.type,
    {
      type: "formula",
      name: formula.name,
      config: { expression: "6" },
    },
    formula,
    proof,
  );
  ok(await f.browser.patch(db + "/properties/" + formula.id, { config: { expression: "5" } }));
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual(
    expect.arrayContaining([expect.objectContaining({ command: expect.objectContaining({ id: pending }), reason: "conflicted" })]),
  );
  expect(ok(await f.browser.get(db)).database.properties.find(({ id }) => id === formula.id).config.expression).toBe("5");
  const conflict = (await engine.readNotSent()).find(({ command }) => command.id === pending);
  await expect(model.replacePropertyFailure({ ...conflict, values: {} })).rejects.toThrow("changed again");
  const replacement = await model.replacePropertyFailure(conflict);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readNotSent()).map(({ command }) => command.id)).toEqual([bad]);
  expect(f.calls.flatMap(({ request }) => JSON.parse(request).commands).filter(({ id }) => id === replacement)).toHaveLength(1);
  expect(ok(await f.browser.get(db)).database.properties.find(({ id }) => id === formula.id).config.expression).toBe("6");
}, 120_000);

async function setupOverwriteProbe() {
  const f = await fixture();
  const identity = await f.signIn();
  const d = await advancedDatabase(f);
  const { row: third } = ok(await f.browser.post("/api/databases/" + d.target.databaseId + "/rows", { title: "Marsh" }));
  const account = await f.open(identity);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const model = new DatabaseModel(account.replica, { accountId: identity.userId, sync: account.engine, transport: databaseTransport(f.client, identity) });
  for (const selected of [d.selection, d.target]) {
    await model.follow(selected);
    expect(await model.refresh(selected)).toBe("current");
  }
  return { f, identity, d, third, model, ...account };
}

it("zz-268 A: offline relation add from a fresh base keeps another person's addition (expect conflict)", async () => {
  const { f, d, model, engine } = await setupOverwriteProbe();
  const { db, selection, row, place, otherPlace, properties: p } = d;
  f.instance.setOffline(true);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.relation.id]: [otherPlace.id] } }));
  f.turn(30_000);
  const id = await model.setCells(selection, row.id, { [p.relation.id]: [place.id] }, { checkAdvancedChoices: true });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const server = ok(await f.browser.get(db + "/rows/" + row.id)).row.values[p.relation.id];
  const failures = await model.readWriteFailures(selection);
  console.log(
    "A server",
    server,
    "failures",
    failures.map((x) => x.reason ?? x.record?.reason),
  );
  expect(server).toEqual([otherPlace.id]);
  expect(failures).toMatchObject([{ command: { id } }]);
}, 120_000);

it("zz-268 B: holds a second relation edit after an unrefreshed receipt and preserves the browser backlink", async () => {
  const { f, d, third, model, engine } = await setupOverwriteProbe();
  const { db, selection, row, place, otherPlace, properties: p } = d;
  await model.setCells(selection, row.id, { [p.relation.id]: [place.id] }, { checkAdvancedChoices: true });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  // The device goes offline before the database projection is refreshed.
  f.instance.setOffline(true);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.relation.id]: [place.id, otherPlace.id] } }));
  f.turn(30_000);
  const view = model.openView(selection);
  const before = (await view.readRow(row.id)).row.values[p.relation.id];
  console.log("B device sees", before);
  const id = await model.setCells(selection, row.id, { [p.relation.id]: [...before, third.id] }, { checkAdvancedChoices: true });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const server = ok(await f.browser.get(db + "/rows/" + row.id)).row.values[p.relation.id];
  const failures = await model.readWriteFailures(selection);
  console.log("B server", server, "failures", failures.length);
  view.close();
  expect(server).toEqual([place.id, otherPlace.id]);
  expect(failures).toMatchObject([{ command: { id }, reason: "conflicted", values: { ["p:" + p.relation.id]: { intent: [place.id, third.id] } } }]);
  const reciprocal = ok(await f.browser.get("/api/databases/" + d.target.databaseId + "/rows/" + otherPlace.id)).row;
  expect(reciprocal.values[p.relation.config.twinPropertyId]).toEqual([row.id]);
}, 120_000);

async function upload(f, rowId, name) {
  const boundary = "zz" + randomUUID();
  const body = Buffer.concat([
    Buffer.from("--" + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + name + '"\r\nContent-Type: text/plain\r\n\r\n'),
    Buffer.from(name),
    Buffer.from("\r\n--" + boundary + "--\r\n"),
  ]);
  const { attachment } = ok(
    await f.browser.post("/api/pages/" + rowId + "/attachments", body, { "content-type": "multipart/form-data; boundary=" + boundary }),
  );
  return { id: attachment.id, name: attachment.filename };
}

it("zz-268 C: holds a second file edit after an unrefreshed receipt and preserves the browser attachment", async () => {
  const { f, d, model, engine } = await setupOverwriteProbe();
  const { db, selection, row, properties: p, file } = d;
  const second = await upload(f, row.id, "second.txt");
  const third = await upload(f, row.id, "third.txt");
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.file.id]: [file, second] } }));
  expect(await model.refresh(selection)).toBe("current");
  const first = await model.setCells(selection, row.id, { [p.file.id]: [file] }, { checkAdvancedChoices: true });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(db + "/rows/" + row.id)).row.values[p.file.id]).toEqual([file]);
  expect(await model.readWriteFailures(selection)).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ command: expect.objectContaining({ id: first }) })]),
  );
  f.instance.setOffline(true);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.file.id]: [file, third] } }));
  f.turn(30_000);
  const id = await model.setCells(selection, row.id, { [p.file.id]: null }, { checkAdvancedChoices: true });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const server = ok(await f.browser.get(db + "/rows/" + row.id)).row.values[p.file.id];
  const failures = await model.readWriteFailures(selection);
  console.log("C server", server, "failures", failures.length);
  expect(server).toEqual([file, third]);
  expect(failures).toMatchObject([{ command: { id }, reason: "conflicted", values: { ["p:" + p.file.id]: { intent: null } } }]);
}, 120_000);

it("zz-268 D: two chained offline relation edits while another person adds one: both held, nothing lost", async () => {
  const { f, d, third, model, engine } = await setupOverwriteProbe();
  const { db, selection, row, place, otherPlace, properties: p } = d;
  f.instance.setOffline(true);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [p.relation.id]: [otherPlace.id] } }));
  f.turn(30_000);
  const a = await model.setCells(selection, row.id, { [p.relation.id]: [place.id] }, { checkAdvancedChoices: true });
  const b = await model.setCells(selection, row.id, { [p.relation.id]: [place.id, third.id] }, { checkAdvancedChoices: true });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const server = ok(await f.browser.get(db + "/rows/" + row.id)).row.values[p.relation.id];
  const failures = await model.readWriteFailures(selection);
  const notSent = await engine.readNotSent();
  console.log(
    "D server",
    server,
    "failures",
    failures.map((x) => (x.command.id === a ? "a" : x.command.id === b ? "b" : "?")),
    notSent.map((x) => [x.command.id === a ? "a" : "b", x.reason]),
  );
  expect(server).toEqual([otherPlace.id]);
  expect(failures.map((x) => x.command.id).sort()).toEqual([a, b].sort());
}, 120_000);

it("zz-268 E: holds a second multi-select edit after an unrefreshed receipt and preserves the browser option", async () => {
  const { f, d, model, engine } = await setupOverwriteProbe();
  const { db, selection, row } = d;
  const { property: tags } = ok(
    await f.browser.post(db + "/properties", {
      type: "multi_select",
      name: "Tags",
      config: {
        options: [
          { id: "a", name: "A", color: "gray" },
          { id: "b", name: "B", color: "gray" },
          { id: "c", name: "C", color: "gray" },
        ],
      },
    }),
  );
  expect(await model.refresh(selection)).toBe("current");
  await model.setCells(selection, row.id, { [tags.id]: ["a"] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  f.instance.setOffline(true);
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [tags.id]: ["a", "b"] } }));
  f.turn(30_000);
  const id = await model.setCells(selection, row.id, { [tags.id]: ["a", "c"] });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const server = ok(await f.browser.get(db + "/rows/" + row.id)).row.values[tags.id];
  const failures = await model.readWriteFailures(selection);
  console.log("E server", server, "failures", failures.length);
  expect(server).toEqual(["a", "b"]);
  expect(failures).toMatchObject([{ command: { id }, reason: "conflicted", values: { ["p:" + tags.id]: { intent: ["a", "c"] } } }]);
}, 120_000);

it("zz-268 F: an offline related-row creation refused by the server keeps the linked edit visible; discarding the creation", async () => {
  const f = await fixture();
  const { browser } = f;
  const member = await inviteUser(f.instance.app, browser, { name: "Reporter", email: "reporter@example.test", password: "reporter-password" });
  const userId = ok(await member.get("/api/auth/me")).user.id;
  const makeSpace = async (name) => {
    const { workspace } = ok(await browser.post("/api/workspaces", { name }));
    ok(await browser.put("/api/workspaces/" + workspace.id + "/members", { userId, role: "editor" }));
    return workspace.id;
  };
  const reports = await makeSpace("Reports");
  const places = await makeSpace("Places");
  const databaseId = ok(await browser.post("/api/databases", { workspaceId: reports, parentId: null, title: "Field reports" })).database.id;
  const targetId = ok(await browser.post("/api/databases", { workspaceId: places, parentId: null, title: "Sites" })).database.id;
  const route = "/api/databases/" + databaseId;
  const { property: relation } = ok(await browser.post(route + "/properties", { type: "relation", name: "Site", config: { databaseId: targetId } }));
  const { row } = ok(await browser.post(route + "/rows", { title: "Morning log" }));
  const identity = await f.signIn(member.cookie);
  const { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const selection = { databaseId };
  const target = { databaseId: targetId };
  const model = new DatabaseModel(replica, { accountId: userId, sync: engine, transport: databaseTransport(f.client, identity) });
  for (const picked of [selection, target]) {
    await model.follow(picked);
    expect(await model.refresh(picked)).toBe("current");
  }
  f.instance.setOffline(true);
  const newId = randomUUID();
  const create = await model.createRelatedRow(selection, relation.id, newId, "New marsh");
  const link = await model.setCells(selection, row.id, { [relation.id]: [newId] }, { checkAdvancedChoices: true });
  ok(await browser.put("/api/workspaces/" + places + "/members", { userId, role: "viewer" }));
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const notSent = await engine.readNotSent();
  console.log(
    "F notSent",
    notSent.map((x) => [x.command.id === create ? "create" : x.command.id === link ? "link" : "?", x.reason]),
  );
  const failures = await model.readWriteFailures(selection);
  console.log(
    "F source failures",
    failures.map((x) => (x.command.id === link ? "link" : "?")),
  );
  expect(ok(await browser.get(route + "/rows/" + row.id)).row.values[relation.id] ?? null).toBeNull();
  // Discard the refused creation. The dependent link must not be sent or vanish silently.
  const before = await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence");
  console.log(
    "F outbox before discard",
    before.map((x) => [x.id === create ? "create" : x.id === link ? "link" : x.id, x.state]),
  );
  const discarded = await engine.discardNotSent(create).catch((e) => "error: " + e.message);
  console.log("F discard result", discarded);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const after = await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence");
  console.log(
    "F outbox after discard",
    after.map((x) => [x.id === create ? "create" : x.id === link ? "link" : x.id, x.state]),
  );
  const view = model.openView(selection);
  console.log("F device row value", (await view.readRow(row.id)).row.values[relation.id]);
  view.close();
}, 120_000);

it.each(["viewer", "locked", "row-share"])(
  "zz-268 G: the server independently refuses property.create for a %s",
  async (mode) => {
    const f = await fixture();
    const { browser } = f;
    const member = await inviteUser(f.instance.app, browser, { name: "Reporter", email: "reporter@example.test", password: "reporter-password" });
    const userId = ok(await member.get("/api/auth/me")).user.id;
    const { workspace } = ok(await browser.post("/api/workspaces", { name: "Reports" }));
    ok(
      await browser.put("/api/workspaces/" + workspace.id + "/members", {
        userId,
        role: mode === "viewer" ? "viewer" : mode === "row-share" ? "viewer" : "editor",
      }),
    );
    const databaseId = ok(await browser.post("/api/databases", { workspaceId: workspace.id, parentId: null, title: "Field reports" })).database.id;
    const { row } = ok(await browser.post("/api/databases/" + databaseId + "/rows", { title: "Morning log" }));
    if (mode === "locked") ok(await browser.patch("/api/pages/" + databaseId, { locked: true }));
    if (mode === "row-share") {
      ok(await browser.delete("/api/workspaces/" + workspace.id + "/members/" + userId));
      ok(await browser.put("/api/pages/" + row.id + "/shares", { userId, role: "editor" }));
    }
    const identity = await f.signIn(member.cookie);
    const { engine, replica, transport } = await f.open(identity);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const state = await replica.readSnapshot((tx) => readCatalogState(tx));
    const session = await transport.session();
    const command = {
      id: "019b0000-0000-7000-8000-" + randomBytes(6).toString("hex"),
      type: "property.create",
      payload: { id: randomUUID(), databaseId, name: "Sneaky", type: "formula", config: { expression: "1" } },
      base: {},
      dependsOn: [],
    };
    command.id = (await import("../../src/sync/outbox")).uuid7(randomBytes(16), Date.now());
    const result = await transport.commands({ incarnation: state.watermark.incarnation, commands: [command] }, session).catch((e) => ({ error: String(e) }));
    console.log("G", mode, JSON.stringify(result.outcomes ?? result));
    const props = ok(await browser.get("/api/databases/" + databaseId)).database.properties;
    expect(props.some(({ name }) => name === "Sneaky")).toBe(false);
  },
  120_000,
);

it("recovers a property update after sign-in by reading the property revision", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const { db, selection } = await advancedDatabase(f);
  const { property: original } = ok(await f.browser.post(db + "/properties", { type: "formula", name: "Original", config: { expression: "1" } }));
  const { engine, replica, transport } = await f.open(identity);
  const previousSession = await transport.session();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(f.client, identity) });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  const proof = await model.schemaRevision(selection, original);
  const id = await model.saveProperty(selection, original.id, "formula", { ...original, name: "Renamed" }, original, proof);
  const again = await f.signIn();
  expect(again).toEqual(identity);
  expect(await transport.session()).not.toBe(previousSession);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(f.calls.flatMap(({ request }) => JSON.parse(request).commands)).toMatchObject([
    { type: "property.update", payload: { id: original.id, name: "Renamed" } },
  ]);
  expect(ok(await f.browser.get(db)).database.properties.find((prop) => prop.id === original.id)?.name).toBe("Renamed");
  expect(JSON.parse(f.calls[0].request).commands[0].id).not.toBe(id);
}, 120_000);

it("gallery.create defers repeated SQLite rollbacks without starving another space or duplicating a lost success", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Gallery" })).workspace.id;
  const other = ok(await f.browser.post("/api/workspaces", { name: "Independent" })).workspace.id;
  let { engine, replica } = await f.open(identity);
  await engine.sync();
  const selection = { workspaceId, id: randomUUID(), locale: "en", templateId: "builtin:crm" };
  const id = await engine.queueGallery(selection, (await engine.readSidebarSnapshot()).gallery, () => true);
  const original = (await engine.readSidebarSnapshot()).gallery.status.command;
  const receipt = () => f.sqlite.prepare("SELECT outcome FROM mobile_command_receipts WHERE command_id = ?").all(id);
  const tree = () => f.sqlite.prepare("SELECT id FROM pages WHERE id = ? OR parent_id = ? ORDER BY id").all(selection.id, selection.id);
  f.sqlite.exec(`CREATE TEMP TRIGGER fail_gallery AFTER INSERT ON mobile_command_receipts
    WHEN NEW.command_id = '${id}' BEGIN SELECT RAISE(ABORT, 'rollback'); END`);
  const pages = [];
  for (let pass = 0; pass < 3; pass++) {
    const page = create(other, "Page " + pass);
    pages.push(page.payload.id);
    await engine.enqueue(page);
    expect(await engine.sync()).toMatchObject({ phase: "retry" });
    expect(tree()).toEqual([]);
    expect(receipt()).toEqual([]);
    expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ command: original, state: "sent" });
    const attempts = f.calls.length;
    await engine.sync();
    expect(f.calls).toHaveLength(attempts);
    f.turn();
  }
  expect(f.calls.map(({ request }) => JSON.parse(request).commands.map(({ type }) => type))).toEqual(
    pages.flatMap(() => [["gallery.create"], ["page.create"]]),
  );
  for (const page of pages) expect(f.sqlite.prepare("SELECT workspace_id FROM pages WHERE id = ?").get(page).workspace_id).toBe(other);
  f.sqlite.exec("DROP TRIGGER fail_gallery");
  await replica.close();
  ({ engine, replica } = await f.open(identity));
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const created = tree();
  expect(created).toHaveLength(3);
  expect(receipt()).toHaveLength(1);
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBeUndefined();
  await engine.dismissGallery(id, () => true);
  await expect(engine.queueGallery({ ...selection, id: randomUUID() }, (await engine.readSidebarSnapshot()).gallery, () => true)).rejects.toThrow();
  await replica.close();
  ({ engine } = await f.open(identity));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const attempts = f.calls.filter(({ request }) => request.includes(id));
  expect(attempts).toHaveLength(5);
  expect(new Set(attempts.map(({ request }) => request)).size).toBe(1);
  expect(attempts[4].response).toEqual(attempts[3].response);
  expect(receipt()).toHaveLength(1);
  expect(tree()).toEqual(created);
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ command: original, state: "applied", openId: selection.id });
}, 120_000);

it("gallery.create lets the user review a definitive future UUID refusal after correcting the clock", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const selection = { workspaceId, id: randomUUID(), locale: "en", templateId: "builtin:meeting" };
  let { engine, replica } = await f.open(identity);
  await engine.sync();
  f.setClock(Date.now() + 86_400_000);
  const snapshot = (await engine.readSidebarSnapshot()).gallery;
  const id = await engine.queueGallery(selection, snapshot, () => true);
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "sent", reason: "clock_skew" });
  f.resetClock();
  await engine.sync();
  expect(f.calls.map(({ request }) => request)).toEqual([f.calls[0].request, f.calls[0].request]);
  expect(f.calls.map(({ response }) => JSON.parse(response).outcomes[0].reason)).toEqual(["clock_skew", "clock_skew"]);
  await replica.close();
  ({ engine } = await f.open(identity));
  expect((await engine.readSidebarSnapshot()).gallery.status).toBeUndefined();
  await engine.refreshSpaceCatalog(true);
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "not_sent", reason: "clock_skew", command: { id } });
  await expect(engine.queueGallery(selection, snapshot, () => true)).rejects.toThrow();
  await engine.sync();
  expect(f.calls).toHaveLength(2);
  expect(await engine.discardNotSent(id)).toBe(false);
  await engine.dismissGallery(id, () => true);
  expect((await engine.readSidebarSnapshot()).gallery.status).toBeUndefined();
  const next = { ...selection, id: randomUUID() };
  expect(await engine.queueGallery(next, snapshot, () => true)).not.toBe(id);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBe(next.id);
  expect(f.sqlite.prepare("SELECT id FROM pages WHERE id IN (?, ?)").all(selection.id, next.id)).toEqual([{ id: next.id }]);
}, 90_000);

it("hands an offline-authored Document over to its verified server reader after restart and sync", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = await f.browser.personalWorkspace();
  const id = randomUUID();
  const operation = () => uuid7(randomBytes(16), Date.now());
  let { engine, replica } = await f.open(identity);
  await engine.sync();
  await new SidebarEdits(engine).create({ id, workspaceId, parentId: null, title: "Offline draft", linkInParent: false });
  await new DocumentDrafts(replica, () => true, operation).save(id, "Offline first paragraph\nOffline second paragraph");
  const pending = () => replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = ? AND acknowledged = 0", [id]);
  const original = await pending();
  expect(original).toHaveLength(1);
  await replica.close();
  ({ engine, replica } = await f.open(identity));
  const drafts = new DocumentDrafts(replica, () => true, operation);
  expect(await drafts.read(id)).toBeUndefined();
  expect(await pending()).toEqual(original);
  const release = drafts.retain(id);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT * FROM document_edit_holds")).toEqual([]);
  expect(await pending()).toEqual(original);
  expect(await drafts.read(id)).toMatchObject({ text: "Offline first paragraph\nOffline second paragraph", issue: undefined });
  await drafts.flush(async (id, incarnation, updates, beforeSend) => {
    const account = await f.client.pinAccount(identity);
    await account.request(`${mobileApiPrefix}/documents/updates`, { method: "POST", body: { id, incarnation, updates }, beforeSend });
  }, () => true);
  const state = await replica.readSnapshot(readCatalogState);
  const generation = state.watermark.incarnation;
  const wire = downloadWire(f.client, identity);
  const request = { pageId: id, generation, signal: new AbortController().signal };
  const read = () => wire.bodies.get("document").fetch(request);
  const body = await read();
  const paragraphs = (snapshot) => readReferenceDocument(snapshot.bytes).content.map((block) => block.content[0].text);
  expect(paragraphs(body)).toEqual(["Offline first paragraph", "Offline second paragraph"]);
  await replica.write((tx) => tx.run({ table: "download_pages" },
    "INSERT INTO download_pages(page_id, generation, kind, body, version) VALUES (?, ?, 'document', ?, ?)", [id, generation, body.bytes, body.version]));
  expect(await drafts.read(id)).toMatchObject({ text: "Offline first paragraph\nOffline second paragraph", issue: undefined });
  await release();
  expect(await drafts.read(id)).toBeUndefined();
  expect(await replica.read("SELECT retired FROM document_drafts")).toEqual([{ retired: 1 }]);
  const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Edited on web after reconnect" }] }] };
  ok(await f.browser.put(`/api/pages/${id}/content`, { content }));
  expect(paragraphs(await read())).toEqual(["Edited on web after reconnect"]);
  expect(await new DocumentDrafts(replica, () => true, operation).read(id)).toBeUndefined();
}, 90_000);

it("gallery.create recovers lost requests and replies with the original local date and one localized tree", async () => {
  const paths = [];
  const f = await fixture({ observePath: (path) => paths.push(path) });
  const identity = await f.signIn();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const selection = { workspaceId, id: randomUUID(), locale: "it", templateId: "builtin:journal" };
  const card = builtins.it.find((item) => item.id === selection.templateId);
  let { engine, replica } = await f.open(identity);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const queuedAt = new Date();
  queuedAt.setDate(queuedAt.getDate() - 2);
  queuedAt.setHours(0, 5, 0, 0);
  f.setClock(queuedAt.getTime());
  paths.length = 0;
  const snapshot = (await engine.readSidebarSnapshot()).gallery;
  const commandId = await engine.queueGallery(selection, snapshot, () => true);
  expect(f.calls).toHaveLength(0);
  expect((await engine.readPageTree()).spaces.flatMap(({ roots }) => roots).some(({ page }) => page.id === selection.id)).toBe(true);
  await replica.close();
  f.resetClock();
  const restored = f.restartClient();
  ({ engine, replica } = await f.open(identity, undefined, restored));
  expect((await engine.readSidebarSnapshot()).gallery.status).toBeUndefined();
  expect(paths).toEqual([]);
  await engine.refreshSpaceCatalog(true);
  const pending = (await engine.readSidebarSnapshot()).gallery.status;
  expect(pending.state).toBe("queued");
  expect(pending.command).toEqual({
    id: commandId,
    type: "gallery.create",
    dependsOn: [],
    base: {},
    payload: { ...selection, blueprintVersion: GALLERY_BLUEPRINT_VERSION, anchorDate: localDay(queuedAt) },
  });
  await restored.initialize();
  const states = [restored.getSnapshot().accounts[0].state];
  const detach = restored.subscribe(() => {
    const state = restored.getSnapshot().accounts[0].state;
    if (states.at(-1) !== state) states.push(state);
  });
  let first;
  f.dropRequest((body) => {
    first = body;
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const root = () => f.sqlite.prepare("SELECT title, workspace_id, parent_id, length(content_state) AS bytes FROM pages WHERE id = ?").get(selection.id);
  expect(root()).toBeUndefined();
  await replica.close();
  ({ engine, replica } = await f.open(identity, undefined, restored));
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(root()).toMatchObject({ title: card.name, workspace_id: workspaceId, parent_id: null, bytes: expect.any(Number) });
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBeUndefined();
  await replica.close();
  ({ engine, replica } = await f.open(identity, undefined, restored));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  detach();
  expect(states).toEqual(["online", "offline", "connecting", "online", "offline", "connecting", "online"]);
  expect(paths.filter((path) => /\/(?:gallery|assets|documents|downloads|files|pages)(?:\/|$)/.test(path))).toEqual([]);
  expect(f.calls.map(({ request }) => request)).toEqual([first, first]);
  expect(JSON.parse(first)).toEqual({ incarnation: snapshot.generation, commands: [pending.command] });
  expect(f.calls[1].response).toEqual(f.calls[0].response);
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "applied", openId: selection.id });
  const drafts = new DocumentDrafts(replica, () => true, randomUUID);
  const body = await downloadWire(restored, identity).bodies.get("document").fetch({
    pageId: selection.id, generation: snapshot.generation, signal: new AbortController().signal,
  });
  const reader = readReferenceDocument(body.bytes);
  expect(reader.content.length).toBeGreaterThan(0);
  await replica.write((tx) => tx.run({ table: "download_pages" },
    "INSERT INTO download_pages(page_id, generation, kind, body, version) VALUES (?, ?, 'document', ?, ?)",
    [selection.id, snapshot.generation, body.bytes, body.version]));
  expect(await drafts.read(selection.id)).toBeUndefined();
  expect(await replica.read("SELECT retired FROM document_drafts WHERE page_id = ?", [selection.id])).toEqual([{ retired: 1 }]);
  const children = f.sqlite.prepare("SELECT id, title FROM pages WHERE parent_id = ?").all(selection.id);
  expect(children.map(({ title }) => title)).toEqual(card.contents.map(({ title }) => title));
  const rows = f.sqlite.prepare("SELECT props FROM pages WHERE parent_id = ? AND template = 0").all(children[0].id);
  expect(rows).toHaveLength(card.contents[0].rows);
  expect(JSON.stringify(rows)).toContain(localDay(queuedAt));
  await engine.dismissGallery(commandId, () => true);
  expect((await engine.readSidebarSnapshot()).gallery.status).toBeUndefined();
}, 90_000);

it("gallery.create checks discovery again before dispatch to a downgraded server", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const { engine } = await f.open(identity);
  await engine.sync();
  const snapshot = (await engine.readSidebarSnapshot()).gallery;
  const selection = { workspaceId, id: randomUUID(), locale: "de", templateId: "builtin:meeting" };
  await engine.queueGallery(selection, snapshot, () => true);
  f.downgradeGallery();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(0);
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "not_sent", reason: "gallery_unavailable" });
  await expect(engine.queueGallery(selection, snapshot, () => true)).rejects.toThrow();
}, 90_000);

it("gallery.create never adopts an occupied root or transfers queued work to a new device session", async () => {
  const f = await fixture();
  const identity = await f.signIn();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const occupied = await f.browser.createPage(workspaceId, "Already here");
  const { engine } = await f.open(identity);
  await engine.sync();
  const snapshot = (await engine.readSidebarSnapshot()).gallery;
  const input = { workspaceId, id: occupied, locale: "fr", templateId: "builtin:project" };
  const collision = await engine.queueGallery(input, snapshot, () => true);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const held = (await engine.readSidebarSnapshot()).gallery.status;
  expect(held).toMatchObject({ state: "not_sent", reason: "validation" });
  expect(held.openId).toBeUndefined();
  expect(f.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(occupied).title).toBe("Already here");
  await engine.dismissGallery(collision, () => true);
  const id = randomUUID();
  await engine.queueGallery({ ...input, id }, snapshot, () => true);
  expect(await f.signIn()).toEqual(identity);
  expect(await engine.signedIn()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(1);
  expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "not_sent", command: { payload: { id } } });
  expect(f.sqlite.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeUndefined();
}, 90_000);
