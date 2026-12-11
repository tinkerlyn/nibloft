import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import * as web from "../../../server/plugins/timer/assets/engine.js";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { badgeCount } from "../../src/plugins/timer/core/alerts";
import { TimerController } from "../../src/plugins/timer/core/controller";
import { observeTimerCapability, refreshAccountTimer } from "../../src/plugins/timer/core/remote";
import { emptyTimer, readTimer } from "../../src/plugins/timer/core/store";
import { describeNotSent } from "../../src/sidebar/notSent";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { markReset, readCatalogState } from "../../src/sync/catalog";
import { pendingSyncWork, planBatch } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const api = "/api/plugins/timer";
const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function fixture({ legacy = false } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const dir = makeTestTempDir("nibloft-synced-timer-");
  cleanup.push(() => removeTestTempDir(dir));
  const replicaManager = new ReplicaManager(nodeSql, nodeFiles(dir));
  replicaManager.registerUnsentWork(pendingSyncWork);
  let catalog = { profiles: [], accounts: [] };
  const credentials = new Map();
  let elapsedMs = 100_000;
  let wallOffset = legacy ? 0 : 7 * 3_600_000;
  let journalNow = Date.now();
  let disconnected = false;
  let lose;
  let afterSend;
  const commands = [];
  const stream = [];
  let discoveryRequests = 0;
  const wallBase = Date.now();
  const clock = () => ({ elapsedMs, wallMs: wallBase + elapsedMs - 100_000 + wallOffset, bootId: "timer-fixture" });
  const deps = {
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => undefined,
      read: async (key) => structuredClone(credentials.get(key) ?? null),
      write: async (key, value) => credentials.set(key, structuredClone(value)),
      remove: async (key) => credentials.delete(key),
    },
    transport: async (request) => {
      if (disconnected) throw new ConnectionError("offline");
      const path = new URL(request.url).pathname;
      const discovery = path.endsWith("/api/mobile/discovery");
      const isPersonal = /\/personal\/(snapshot|changes)$/.test(path);
      let wire = request;
      if (discovery) {
        discoveryRequests++;
        const headers = { ...request.headers };
        delete headers["if-none-match"];
        wire = { ...request, headers };
      }
      if (isPersonal) {
        const input = JSON.parse(request.body);
        stream.push(input);
        // Exercise staged continuation when a replacement spans a removal and an upsert.
        if (input.baseline !== undefined || !input.cursor) wire = { ...request, body: JSON.stringify({ ...input, limit: 1 }) };
      }
      const response = await local.transport(wire);
      if (legacy && discovery && response.status === 200) {
        const descriptor = JSON.parse(response.body);
        delete descriptor.operations.personal.timerSync;
        return { ...response, body: JSON.stringify(descriptor) };
      }
      if (/\/personal\/timer\/(start|stop|pause|resume|prefs)$/.test(path)) {
        const route = path.split("/").at(-1);
        commands.push({ route, bytes: request.body, command: JSON.parse(request.body).command, outcome: JSON.parse(response.body).outcomes[0] });
        if (route === lose) {
          lose = undefined;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        if (afterSend) {
          const finish = afterSend;
          afterSend = undefined;
          await finish();
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock,
  };
  let connection = new ConnectionClient(deps);
  const profile = await connection.connectServer(instance.issuer);
  const signIn = async (owner = browser) => {
    const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    return connection.completeAuthorization(handle, await instance.approve(authorizeUrl, owner.cookie));
  };
  const identity = await signIn();
  const partition = (id) => ({ canonicalOrigin: id.issuer, instanceId: id.instanceId, accountId: id.userId });
  const alerts = {
    scheduleTimerAlert: vi.fn(async () => {}),
    cancelTimerAlert: vi.fn(async () => {}),
    completeTimerAlert: vi.fn(async () => true),
  };
  const completion = vi.fn();
  const open = async (id = identity, foreground = true) => {
    const replica = await replicaManager.open(partition(id));
    const transport = connectionTransport(connection, id);
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => journalNow,
      jitter: () => 0.5,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    const timer = new TimerController(replica, engine, { alerts, phaseEnded: completion, readClock: clock, checkBeforeCompletion: () => engine.sync() });
    const close = async () => {
      timer.dispose();
      await replica.close();
    };
    cleanup.push(close);
    await timer.setForeground(foreground);
    const sync = async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await engine.sync();
        if (result.phase === "retry" && result.reason === "queue_remaining") continue;
        expect(result).toEqual({ phase: "idle" });
        await timer.refresh();
        return;
      }
      throw new Error("The Timer queue did not drain.");
    };
    return { replica, timer, engine, transport, close, sync };
  };
  const state = async () => ok(await browser.get(api + "/state")).state;
  const prefs = async () => ok(await browser.get(api + "/prefs")).prefs;
  const setState = async (next, baseRev) => ok(await browser.put(api + "/state", { baseRev: baseRev ?? (await state()).rev, state: next })).state;
  const setPrefs = async (patch) => ok(await browser.put(api + "/prefs", patch)).prefs;
  return {
    alerts,
    browser,
    clock,
    commands,
    completion,
    identity,
    instance,
    open,
    partition,
    prefs,
    replicaManager,
    setPrefs,
    setState,
    signIn,
    state,
    stream,
    connection: () => connection,
    discoveryRequests: () => discoveryRequests,
    discover: () => connection.checkServerProfile(identity),
    useLegacy: (value) => {
      legacy = value;
    },
    offline: (value) => {
      disconnected = value;
    },
    advance: (ms) => {
      elapsedMs += ms;
    },
    wallJump: (ms) => {
      wallOffset += ms;
    },
    loseReply: (route) => {
      lose = route;
    },
    afterSend: (fn) => {
      afterSend = fn;
    },
    advanceRetry: () => {
      journalNow += 60_000;
    },
    restartConnection: () => {
      connection = new ConnectionClient(deps);
    },
    refresh: (timer) => refreshAccountTimer(timer, connection, identity),
    signOut: () => connection.signOut(identity),
    configureRecovery: (prepare) => connection.configureAccountRecovery(prepare),
  };
}

it("opts into the Timer stream and follows browser and iPad pause/resume across relaunch", async () => {
  const f = await fixture();
  const running = await f.setState(web.start({ ...web.initialState(), mode: "stopwatch" }, Date.now() - 3_000));
  let d = await f.open();
  await d.sync();
  expect(f.stream[0]).toEqual({ includeTimer: true });
  expect((await d.engine.personal.readFrames("timer"))[0].value.state).toEqual(running);
  const observed = d.timer.getSnapshot().sync.clock;
  expect(observed.serverMs).toBeLessThan(observed.wallMs - 6 * 3_600_000);
  f.wallJump(-10 * 3_600_000);
  f.advance(1234);
  await d.timer.command("toggle");
  expect(d.timer.getSnapshot().state.status).toBe("paused");
  await d.sync();
  const paused = await f.state();
  const expectedMs = observed.serverMs + 1234 - running.runningSince;
  expect(paused).toMatchObject({ status: "paused", phaseElapsed: expectedMs, pausedAt: running.runningSince + expectedMs });
  expect(badgeCount(d.timer.getSnapshot().state, true)).toBe(0);
  expect(f.commands[0].command.payload.input).toEqual({ baseRev: running.rev, runningMs: expectedMs });
  expect(f.stream.some(({ baseline, includeTimer }) => baseline && includeTimer === true)).toBe(true);
  expect(f.stream.some(({ cursor, baseline, includeTimer }) => cursor && baseline === undefined && includeTimer === undefined)).toBe(true);

  await d.close();
  f.restartConnection();
  d = await f.open();
  expect(d.timer.getSnapshot().state).toEqual(paused);
  const webRunning = await f.setState(web.resume(paused, paused.pausedAt + 2_500));
  await d.sync();
  expect(d.timer.getSnapshot().state).toEqual(webRunning);
  expect(badgeCount(d.timer.getSnapshot().state, true)).toBe(1);
  const webPaused = await f.setState(web.pause(webRunning, webRunning.runningSince + 3_000));
  await d.sync();
  expect(d.timer.getSnapshot().state).toEqual(webPaused);
  expect(d.timer.getClock()).toBe(web.clock(webPaused, Date.now()));
  expect(badgeCount(d.timer.getSnapshot().state, true)).toBe(0);
}, 30_000);

it.each(["browser-first", "iPad-first"])(
  "reconciles an offline preferences patch when %s and relaunches before upload",
  async (order) => {
    const f = await fixture();
    let d = await f.open();
    await d.sync();
    f.offline(true);
    await d.timer.command({ duration: "focus", minutes: 11 });
    expect(d.timer.getSnapshot().prefs.durations.focus).toBe(11);
    await d.close();
    f.restartConnection();
    d = await f.open();
    expect(d.timer.getSnapshot().prefs.durations.focus).toBe(11);
    expect(d.timer.getSnapshot().pending).toHaveLength(1);
    if (order === "browser-first") await f.setPrefs({ autoStartFocus: true });
    else f.afterSend(() => f.setPrefs({ autoStartFocus: true }));
    f.offline(false);
    await d.sync();
    expect(f.commands.map(({ route }) => route)).toEqual(order === "browser-first" ? ["prefs", "prefs"] : ["prefs"]);
    expect(f.commands[0].command.payload).toEqual({ id: "timer", input: { durations: { focus: 11 } } });
    expect(f.commands[0].outcome.outcome).toBe(order === "browser-first" ? "conflicted" : "applied");
    const latest = await f.prefs();
    expect(latest).toMatchObject({ autoStartFocus: true, durations: { focus: 11 } });
    expect(d.timer.getSnapshot()).toMatchObject({ prefs: latest, pending: [], state: { rev: 0, durations: latest.durations } });
    if (order === "browser-first") {
      expect(f.commands[1].outcome.outcome).toBe("applied");
      expect(f.commands[1].command.id).not.toBe(f.commands[0].command.id);
      expect(f.commands[1].command.payload).toEqual(f.commands[0].command.payload);
    }
    expect(await d.engine.readNotSent()).toEqual([]);
  },
  30_000,
);

it("chains signed preferences and predicts only saved default-following idle state revisions", async () => {
  const f = await fixture();
  const idle = await f.setState(web.initialState());
  const d = await f.open();
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 12 });
  await d.timer.command({ autoStart: "autoStartBreaks", enabled: false });
  await d.timer.command("toggle");
  await d.sync();
  const [first, second, third] = f.commands.map(({ command }) => command);
  expect(typeof first.base.prefs).toBe("string");
  expect(second).toMatchObject({ base: { prefs: { commandId: first.id } }, dependsOn: [first.id] });
  expect(third).toMatchObject({ dependsOn: [second.id], payload: { input: { baseRev: idle.rev + 1 } } });
  expect(f.commands.map(({ outcome }) => outcome.outcome)).toEqual(["applied", "applied", "applied"]);
  expect(await f.state()).toMatchObject({ status: "running", durations: { focus: 12 }, rev: idle.rev + 2 });
  await f.setState(web.initialState({ ...web.defaults.durations, focus: 9 }));
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 17 });
  await d.sync();
  expect(d.timer.getSnapshot()).toMatchObject({ prefs: { durations: { focus: 17 } }, state: { durations: { focus: 9 }, rev: idle.rev + 3 } });
}, 30_000);

it.each(["pause", "prefs"])(
  "replays the exact %s envelope after the server saves it and the iPad loses its reply",
  async (route) => {
    const f = await fixture();
    const running = route === "pause" ? await f.setState(web.start(web.initialState(), Date.now() - 3_000)) : null;
    let d = await f.open();
    await d.sync();
    if (running) await d.timer.command("toggle");
    else await d.timer.command({ autoStart: "autoStartFocus", enabled: true });
    f.loseReply(route);
    expect(await d.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    const accepted = f.commands[0].outcome;
    expect(accepted.outcome).toBe("applied");
    const newer = running ? await f.setState(web.resume(await f.state(), Date.now() + 1_000)) : await f.setPrefs({ autoStartFocus: false, sound: false });
    await d.close();
    f.restartConnection();
    f.wallJump(-8 * 3_600_000);
    f.advance(12_000);
    f.advanceRetry();
    d = await f.open();
    await d.sync();
    expect(f.commands.map(({ bytes }) => bytes)).toEqual([f.commands[0].bytes, f.commands[0].bytes]);
    expect(f.commands.map(({ outcome }) => outcome)).toEqual([accepted, accepted]);
    expect(d.timer.getSnapshot()[running ? "state" : "prefs"]).toEqual(newer);
    expect(await d.engine.readNotSent()).toEqual([]);
  },
  30_000,
);

it("writes a running boundary and its zero-duration pause together and fires one completion after resume", async () => {
  const f = await fixture();
  await f.setPrefs({ autoStartBreaks: false });
  const start = Date.now() - 5_000;
  const running = await f.setState(web.start(web.initialState({ ...web.defaults.durations, focus: 1, short: 1 }), start));
  let d = await f.open();
  await d.sync();
  const { clock } = d.timer.getSnapshot().sync;
  f.advance(start + web.MINUTE - clock.serverMs + 123);
  await d.timer.refresh();
  expect(d.timer.getSnapshot().pending).toEqual([]);
  await d.timer.command("toggle");
  expect(d.timer.getSnapshot()).toMatchObject({
    state: { status: "running", phase: "short", phaseElapsed: 0 },
    pending: [expect.any(String), expect.any(String), expect.any(String)],
  });
  expect(f.completion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "focus" }));
  await d.close();
  d = await f.open();
  await d.sync();
  const [boundary, pause] = f.commands.map(({ command }) => command);
  expect(boundary.payload.input).toMatchObject({ baseRev: running.rev, state: { status: "running", phase: "short", runningSince: start + web.MINUTE } });
  expect(pause).toMatchObject({ dependsOn: [boundary.id], payload: { input: { baseRev: running.rev + 1, runningMs: 0 } } });
  expect(await f.state()).toMatchObject({ status: "running", phase: "short", phaseElapsed: 0 });
  expect(d.timer.getSnapshot().state.status).toBe("running");
  expect(f.completion).toHaveBeenCalledTimes(1);
}, 30_000);

it("keeps local preferences and the legacy idle pause when discovery omits timerSync", async () => {
  const f = await fixture({ legacy: true });
  const d = await f.open();
  await d.sync();
  await f.refresh(d.timer);
  await d.timer.command({ duration: "focus", minutes: 8 });
  await d.timer.command("toggle");
  await d.sync();
  await d.timer.command("toggle");
  await d.sync();
  expect(f.stream.every((input) => input.includeTimer === undefined)).toBe(true);
  expect(await d.engine.personal.readFrames("timer")).toEqual([]);
  expect(f.commands.map(({ route }) => route)).toEqual(["start", "stop"]);
  expect(d.timer.getSnapshot().state.status).toBe("paused");
  expect((await f.state()).status).toBe("idle");
  expect((await f.prefs()).durations.focus).toBe(25);
}, 30_000);

it("withdraws a removed Timer frame and holds the queued action in Changes not sent", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  ok(await f.browser.patch("/api/admin/plugins/timer", { enabled: false }));
  await d.sync();
  expect(d.timer.getSnapshot()).toMatchObject({ enabled: false, server: null, pending: [] });
  expect(await d.engine.personal.readFrames("timer")).toEqual([]);
  const [held] = await d.engine.readNotSent();
  expect(held).toMatchObject({ reason: "no_permission" });
  expect(describeNotSent(held, {}, (key) => key).message).toBe("mobileTimer.unavailable");
}, 30_000);

it("fences a catalog reset and freezes and scrubs only the recovering account on sign-out", async () => {
  const f = await fixture();
  const running = await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const primary = await f.open();
  await primary.sync();
  const member = await inviteUser(f.instance.app, f.browser, { name: "Other", email: "other@example.test", password: "test-password" });
  const secondId = await f.signIn(member);
  const secondary = await f.open(secondId);
  await secondary.sync();
  expect(secondary.timer.getSnapshot().state.status).toBe("idle");
  expect(primary.timer.getSnapshot().state).toEqual(running);

  await primary.timer.command("toggle");
  const previous = await primary.replica.readSnapshot(readCatalogState);
  const sqlite = f.instance.app.db.$client;
  sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
  startMobileGeneration(sqlite, join(f.instance.dataDir, "nibloft.db"));
  const snapshot = primary.transport.snapshot;
  const fence = vi.spyOn(primary.transport, "snapshot").mockImplementationOnce(async (...args) => {
    expect(await primary.replica.readSnapshot(readTimer)).toMatchObject({ server: null, pending: [], state: { status: "idle" } });
    expect(await primary.engine.personal.readFrames("timer")).toEqual([]);
    return snapshot(...args);
  });
  await primary.sync();
  expect(fence).toHaveBeenCalled();
  expect((await primary.replica.readSnapshot(readCatalogState)).watermark.incarnation).not.toBe(previous.watermark.incarnation);
  expect(primary.timer.getSnapshot().state).toEqual(running);
  expect(f.commands).toEqual([]);
  expect(await primary.engine.readNotSent()).toHaveLength(1);

  await primary.timer.command({ autoStart: "autoStartFocus", enabled: true });
  let intent = null;
  const recovery = new AccountRecovery(f.replicaManager, f.partition(f.identity), {
    load: async () => intent,
    save: async (next) => {
      intent = next;
    },
    remove: async () => {
      intent = null;
    },
  });
  f.configureRecovery(async (_, reason) => {
    primary.engine.freeze();
    expect(primary.timer.getSnapshot()).toBe(emptyTimer);
    await recovery.begin(reason, primary.replica);
  });
  await f.signOut();
  expect(await recovery.finish()).toBe(false);
  expect(await primary.replica.read("SELECT * FROM personal_frames WHERE kind = 'timer'")).toEqual([]);
  expect(await primary.replica.read("SELECT * FROM timer_snapshot")).toEqual([]);
  expect(secondary.timer.getSnapshot().state.status).toBe("idle");
}, 30_000);

it("checks a browser pause before catching up on foreground and delivers the resumed countdown once", async () => {
  const f = await fixture();
  const running = await f.setState(web.start({ ...web.initialState({ ...web.defaults.durations, countdown: 1 }), mode: "countdown" }, Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  const scheduled = f.alerts.scheduleTimerAlert.mock.calls[0][0];
  await d.timer.setForeground(false);
  await f.setState(web.pause(running, running.runningSince + 2_500));
  f.advance(web.MINUTE);
  await d.timer.setForeground(true);
  expect(d.timer.getSnapshot().state.status).toBe("paused");
  expect(f.alerts.cancelTimerAlert).toHaveBeenCalledWith(scheduled.id);
  expect(f.completion).not.toHaveBeenCalled();
  await d.timer.command("toggle");
  await d.sync();
  const resumed = await f.state();
  expect(resumed).toMatchObject({ status: "running", phaseElapsed: 2_500 });
  expect(f.alerts.scheduleTimerAlert.mock.lastCall[0].id).toBe(scheduled.id);
  await d.timer.setForeground(false);
  f.advance(web.MINUTE);
  await d.timer.setForeground(true);
  expect(f.completion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: scheduled.id, kind: "countdown" }));
  await d.sync();
  expect(d.timer.getSnapshot().state.status).toBe("idle");
  expect((await f.state()).status).toBe("running");

  // A browser can still submit a revision of this same phase clock. Its alert ID has already been claimed.
  await f.setState(resumed);
  await d.sync();
  f.advance(web.MINUTE);
  await d.timer.refresh();
  expect(f.completion).toHaveBeenCalledTimes(1);
}, 30_000);

it("hides Timer during reauthentication and recovers a root pause receipt with the same envelope", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  const before = await d.replica.readSnapshot(readCatalogState);
  await d.timer.command("toggle");
  f.loseReply("pause");
  expect((await d.engine.sync()).phase).toBe("retry");
  const paused = await f.state();
  expect(paused.status).toBe("paused");
  let intent = null;
  const recovery = new AccountRecovery(f.replicaManager, f.partition(f.identity), {
    load: async () => intent,
    save: async (next) => {
      intent = next;
    },
    remove: async () => {
      intent = null;
    },
  });
  d.engine.freeze();
  await recovery.begin("session_expired", d.replica);
  expect(d.timer.getSnapshot()).toBe(emptyTimer);
  expect(await d.engine.personal.readFrames("timer")).toEqual([]);
  await f.signIn();
  expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
  await d.timer.refresh();
  expect((await d.replica.readSnapshot(readCatalogState)).session).not.toBe(before.session);
  expect(f.commands.map(({ bytes }) => bytes)).toEqual([f.commands[0].bytes, f.commands[0].bytes]);
  expect(d.timer.getSnapshot().state).toEqual(paused);
  expect(await d.engine.readNotSent()).toEqual([]);
}, 30_000);

function recoveryFor(f) {
  let intent = null;
  return new AccountRecovery(f.replicaManager, f.partition(f.identity), {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
}

it("lets either client reach the boundary without an unsolicited Timer write", async () => {
  const f = await fixture();
  const start = Date.now() - 3_000;
  const running = await f.setState(web.start(web.initialState({ ...web.defaults.durations, focus: 1 }), start));
  const d = await f.open();
  await d.sync();
  const clock = d.timer.getSnapshot().sync.clock;
  f.advance(start + web.MINUTE - clock.serverMs + 50);
  await d.timer.refresh();
  expect(d.timer.getSnapshot().state.phase).toBe("short");
  expect(d.timer.getSnapshot().pending).toEqual([]);
  const browser = await f.setState(web.advance(running, start + web.MINUTE + 20, web.defaults).state, running.rev);
  await d.sync();
  expect(f.commands).toEqual([]);
  expect(d.timer.getSnapshot().state).toEqual(browser);
  expect(d.timer.getSnapshot().notice).toBeUndefined();
  expect(f.completion).toHaveBeenCalledTimes(1);
  expect(await d.engine.readNotSent()).toEqual([]);
}, 60_000);

it.each(["pause", "resume", "prefs"])(
  "sends a never-sent %s under the new session after reauthentication",
  async (route) => {
    const f = await fixture();
    const running = web.start(web.initialState(), Date.now() - 5_000);
    if (route === "pause") await f.setState(running);
    if (route === "resume") await f.setState(web.pause(running, running.runningSince + 2_500));
    const d = await f.open();
    await d.sync();
    const before = await d.replica.readSnapshot(readCatalogState);
    f.offline(true);
    await d.timer.command(route === "prefs" ? { duration: "focus", minutes: 13 } : "toggle");
    if (route === "prefs") {
      // Existing queued edits have a signed revision but predate the per-patch base.
      await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = '{}'"));
    }
    expect(f.commands).toEqual([]);
    const recovery = recoveryFor(f);
    d.engine.freeze();
    await recovery.begin("session_expired", d.replica);
    f.offline(false);
    await f.signIn();
    expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
    await d.timer.refresh();
    expect((await d.replica.readSnapshot(readCatalogState)).session).not.toBe(before.session);
    expect(f.commands.map(({ route, outcome }) => [route, outcome.outcome])).toEqual([[route, "applied"]]);
    if (route === "prefs") expect((await f.prefs()).durations.focus).toBe(13);
    else expect((await f.state()).status).toBe(route === "pause" ? "paused" : "running");
    expect(await d.engine.readNotSent()).toEqual([]);
  },
  60_000,
);

it("does not rebind a queued preference over an overlapping revision after reauthentication", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 13 });
  await f.setPrefs({ durations: { focus: 17 } });
  const recovery = recoveryFor(f);
  d.engine.freeze();
  await recovery.begin("session_expired", d.replica);
  await f.signIn();
  expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
  expect(f.commands).toEqual([]);
  expect((await f.prefs()).durations.focus).toBe(17);
  expect(await d.engine.readNotSent()).toMatchObject([{ reason: "edit_base_requires_review" }]);
}, 60_000);

it("sends rapid offline pause, resume, and pause with the intervals the iPad showed", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  f.offline(true);
  for (const elapsed of [1111, 2222, 3333]) {
    f.advance(elapsed);
    await d.timer.command("toggle");
  }
  const seen = d.timer.getSnapshot().state;
  f.offline(false);
  await d.sync();
  expect(f.commands.map(({ route, outcome }) => [route, outcome.outcome])).toEqual([
    ["pause", "applied"],
    ["resume", "applied"],
    ["pause", "applied"],
  ]);
  const saved = await f.state();
  expect(saved).toMatchObject({ status: "paused", phaseElapsed: seen.phaseElapsed, pausedAt: seen.pausedAt, rev: seen.rev });
  expect(d.timer.getSnapshot().state).toEqual(saved);
  expect(await d.engine.readNotSent()).toEqual([]);
}, 60_000);

it.each(["pause", "resume"])(
  "adopts the same browser %s without a notice or held change",
  async (route) => {
    const f = await fixture();
    const started = web.start(web.initialState(), Date.now() - 5_000);
    const initial = await f.setState(route === "pause" ? started : web.pause(started, started.runningSince + 1000));
    const d = await f.open();
    await d.sync();
    await d.timer.command("toggle");
    const browser = await f.setState(route === "pause" ? web.pause(initial, Date.now()) : web.resume(initial, Date.now()));
    await d.sync();
    expect(f.commands.map(({ outcome }) => outcome.outcome)).toEqual(["conflicted"]);
    expect(d.timer.getSnapshot().state).toEqual(browser);
    expect(d.timer.getSnapshot().notice).toBeUndefined();
    expect(await d.engine.readNotSent()).toEqual([]);
  },
  60_000,
);

it("keeps a pause conflict when the browser reached a different phase", async () => {
  const f = await fixture();
  const running = await f.setState(web.start(web.initialState(), Date.now() - 5_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  const next = web.skip(running, Date.now(), { ...web.defaults, autoStartBreaks: false }).state;
  await f.setState(next);
  await d.sync();
  expect(d.timer.getSnapshot()).toMatchObject({ notice: "conflict", state: { phase: "short", status: "paused" } });
  expect(await d.engine.readNotSent()).toMatchObject([{ reason: "conflicted" }]);
}, 60_000);

it.each([false, true])(
  "rearms the platform alert after closing and reopening the controller (legacy=%s)",
  async (legacy) => {
    const f = await fixture({ legacy });
    let d = await f.open();
    if (legacy) {
      await d.sync();
      await f.refresh(d.timer);
      await d.timer.command({ mode: "countdown" });
      await d.timer.command("toggle");
    } else {
      await f.setState(web.start({ ...web.initialState(), mode: "countdown" }, Date.now() - 3000));
    }
    await d.sync();
    const first = f.alerts.scheduleTimerAlert.mock.lastCall[0];
    expect(f.alerts.scheduleTimerAlert).toHaveBeenCalledTimes(1);
    await d.close();
    expect(f.alerts.cancelTimerAlert).toHaveBeenCalledExactlyOnceWith(first.id);
    d = await f.open();
    await d.sync();
    expect(f.alerts.scheduleTimerAlert).toHaveBeenCalledTimes(2);
    expect(f.alerts.scheduleTimerAlert.mock.lastCall[0]).toEqual(first);
  },
  60_000,
);

it("does not trigger Timer discovery again from profile updates while a resume is frozen", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  const check = vi.fn(() => {
    if (check.mock.calls.length < 2) void f.discover();
  });
  const detach = observeTimerCapability(d.timer, f.connection(), f.identity, check);
  cleanup.push(detach);
  d.engine.freeze();
  const recovery = recoveryFor(f);
  await recovery.begin("session_expired", d.replica);
  await f.signIn();
  const before = f.discoveryRequests();
  await f.discover();
  await f.discover();
  expect(f.discoveryRequests() - before).toBe(2);
  expect(check).not.toHaveBeenCalled();
  expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
  await d.timer.refresh();
  expect(d.timer.getSnapshot().enabled).toBe(true);
}, 60_000);

it("upgrades a legacy Timer with queued start and pause and keeps the local preference patch", async () => {
  const f = await fixture({ legacy: true });
  const d = await f.open();
  await d.sync();
  await f.refresh(d.timer);
  await d.timer.command({ duration: "focus", minutes: 13 });
  await d.timer.command({ autoStart: "autoStartBreaks", enabled: false });
  await d.timer.command("toggle");
  f.advance(2_345);
  await d.timer.command("toggle");
  const preview = d.timer.getSnapshot().state;
  expect(preview).toMatchObject({ status: "paused", phaseElapsed: 2_345 });
  await f.setPrefs({ autoStartFocus: true });
  f.useLegacy(false);
  await f.refresh(d.timer);
  await d.sync();
  await d.sync();
  expect(f.commands.map(({ route, outcome }) => [route, outcome.outcome])).toEqual([
    ["start", "applied"],
    ["stop", "applied"],
    ["prefs", "applied"],
  ]);
  expect(d.timer.getSnapshot()).toMatchObject({ state: preview, prefs: { autoStartBreaks: false, autoStartFocus: true, durations: { focus: 13 } } });
  expect(await d.engine.readNotSent()).toEqual([]);
  await d.timer.command("toggle");
  await d.sync();
  expect(await f.state()).toMatchObject({ status: "running", phaseElapsed: 2_345 });
}, 60_000);

it("retains overlapping browser values while applying the rest of the legacy preference patch", async () => {
  const f = await fixture({ legacy: true });
  const d = await f.open();
  await d.sync();
  await f.refresh(d.timer);
  await d.timer.command({ duration: "focus", minutes: 13 });
  await d.timer.command({ duration: "short", minutes: 7 });
  await f.setPrefs({ durations: { focus: 17 } });
  f.useLegacy(false);
  await f.refresh(d.timer);
  await d.sync();
  await d.sync();
  expect(f.commands.map(({ command }) => command.payload.input)).toEqual([{ durations: { short: 7 } }]);
  expect(d.timer.getSnapshot().prefs.durations).toMatchObject({ focus: 17, short: 7 });
}, 60_000);

it("measures a future-dated browser phase from its anchor when Date trails it", async () => {
  const f = await fixture();
  const running = await f.setState(web.start(web.initialState(), Date.now() + 90_000));
  const d = await f.open();
  await d.sync();
  expect(d.timer.getSnapshot().sync.clock.serverMs).toBe(running.runningSince);
  f.advance(1_234);
  await d.timer.command("toggle");
  await d.sync();
  expect(f.commands[0].command.payload.input).toMatchObject({ runningMs: 1_234 });
}, 60_000);

it("hides the Timer while a catalog reset leaves the projection in storage", async () => {
  const f = await fixture();
  const running = await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await d.replica.write((tx) => markReset(tx, "grants_changed"));
  await d.timer.refresh();
  expect((await d.replica.readSnapshot(readTimer)).state).toEqual(running);
  expect(d.timer.getSnapshot()).toBe(emptyTimer);
}, 60_000);

it("rejects Timer admission if a catalog reset wins between planning and enqueue", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  const enqueue = d.engine.enqueueTimer.bind(d.engine);
  const spy = vi.spyOn(d.engine, "enqueueTimer").mockImplementationOnce(async (...args) => {
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    return enqueue(...args);
  });
  await d.timer.command("toggle");
  expect(spy).toHaveBeenCalledOnce();
  expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(d.timer.getSnapshot()).toBe(emptyTimer);
}, 60_000);

it("holds an overlapping preference and its dependent tail in the receipt transaction", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 11 });
  await d.timer.command("toggle");
  await f.setPrefs({ durations: { focus: 17 } });
  const heldAtReceipt = [];
  const changes = d.transport.changes.bind(d.transport);
  vi.spyOn(d.transport, "changes").mockImplementation(async (...args) => {
    if (f.commands.length === 1 && !heldAtReceipt.length) heldAtReceipt.push(...(await d.engine.readNotSent()).map(({ reason }) => reason));
    return changes(...args);
  });
  await d.sync();
  expect(f.commands.map(({ route }) => route)).toEqual(["prefs"]);
  expect((await f.prefs()).durations.focus).toBe(17);
  expect(heldAtReceipt).toEqual(["conflicted", "dependency_failed"]);
  expect((await d.engine.readNotSent()).map(({ reason }) => reason)).toEqual(heldAtReceipt);
}, 60_000);

it("holds a synced command when discovery withdraws timerSync before dispatch", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 5_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  f.useLegacy(true);
  await f.discover();
  await d.sync();
  expect(f.commands).toEqual([]);
  expect(await d.engine.readNotSent()).toMatchObject([{ reason: "timer_unavailable" }]);
}, 60_000);

it("uses revision zero when starting behind a preference edit on an unsaved idle Timer", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 13 });
  await d.timer.command("toggle");
  await d.sync();
  expect(f.commands.map(({ outcome }) => outcome.outcome)).toEqual(["applied", "applied"]);
  expect(f.commands[1].command.payload.input.baseRev).toBe(0);
  expect(await f.state()).toMatchObject({ rev: 1, status: "running", durations: { focus: 13 } });
}, 60_000);

it("claims completion when the browser publishes the next phase before the local alarm", async () => {
  const f = await fixture();
  const start = Date.now() - 3_000;
  const running = await f.setState(web.start(web.initialState({ ...web.defaults.durations, focus: 1 }), start));
  const d = await f.open();
  await d.sync();
  // Keep the iPad's continuous clock before the end so only the browser frame can supply this completion.
  await f.setState(web.advance(running, start + web.MINUTE, web.defaults).state);
  await d.sync();
  expect(f.completion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "focus", fireAt: start + web.MINUTE }));
  expect(f.commands).toEqual([]);
}, 60_000);

it("converts the native alert deadline to device wall time and ignores subsecond reload jitter", async () => {
  const f = await fixture();
  const running = await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open(undefined, false);
  await d.sync();
  const { clock } = d.timer.getSnapshot().sync;
  const deadline = running.runningSince + web.defaults.durations.focus * web.MINUTE;
  const unrounded = f.clock().wallMs + deadline - clock.serverMs;
  const middle = Math.floor(unrounded / 1000) * 1000 + 500;
  f.wallJump(middle - unrounded);
  await d.timer.refresh();
  const expected = middle + 500;
  expect(f.alerts.scheduleTimerAlert.mock.lastCall[0].fireAt).toBe(expected);
  f.alerts.scheduleTimerAlert.mockClear();
  f.advance(100);
  f.wallJump(32);
  await d.timer.refresh();
  expect(f.alerts.scheduleTimerAlert).not.toHaveBeenCalled();
}, 60_000);

it("hides Timer data when recovery is locked on disk before the engine freezes", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await recoveryFor(f).begin("session_expired", d.replica);
  await d.timer.refresh();
  expect(d.engine.personalDataAvailable()).toBe(true);
  expect(d.timer.getSnapshot()).toBe(emptyTimer);
}, 60_000);

it("holds all queued Timer changes in the same transaction that withdraws the capability", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  await d.timer.command("toggle");
  await d.timer.setEnabled(false);
  expect(d.timer.getSnapshot().pending).toEqual([]);
  expect((await d.engine.readNotSent()).map(({ reason }) => reason)).toEqual(["timer_unavailable", "timer_unavailable"]);
  expect(f.commands).toEqual([]);
}, 60_000);

it.each(["dependency_failed", "edit_base_requires_review"])("gives a neutral retry explanation for %s", (reason) => {
  const command = { type: "timer.pause" };
  expect(describeNotSent({ command, values: {}, reason }, {}, (key) => key).message).toBe("mobileTimer.reviewChange");
});

it("rebinds a queued resume whose prerequisite was accepted just before session expiry", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  f.advance(1_000);
  await d.timer.command("toggle");
  f.afterSend(() => d.engine.freeze());
  await d.engine.sync();
  expect(f.commands.map(({ route }) => route)).toEqual(["pause"]);
  const recovery = recoveryFor(f);
  await recovery.begin("session_expired", d.replica);
  await f.signIn();
  expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
  expect(f.commands.map(({ route, outcome }) => [route, outcome.outcome])).toEqual([
    ["pause", "applied"],
    ["resume", "applied"],
  ]);
  expect(f.commands[1].command.dependsOn).toEqual([]);
  expect((await f.state()).status).toBe("running");
  expect(await d.engine.readNotSent()).toEqual([]);
}, 60_000);

it("preserves disjoint browser preferences when reauthenticating a queued patch", async () => {
  const f = await fixture();
  const d = await f.open();
  await d.sync();
  await d.timer.command({ duration: "focus", minutes: 13 });
  await f.setPrefs({ autoStartFocus: true });
  const recovery = recoveryFor(f);
  d.engine.freeze();
  await recovery.begin("session_expired", d.replica);
  await f.signIn();
  expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
  expect(f.commands.map(({ route, outcome }) => [route, outcome.outcome])).toEqual([["prefs", "applied"]]);
  expect(await f.prefs()).toMatchObject({ autoStartFocus: true, durations: { focus: 13 } });
}, 60_000);

it("does not dispatch a Timer action held after the planner read it", async () => {
  const f = await fixture();
  await f.setState(web.start(web.initialState(), Date.now() - 3_000));
  const d = await f.open();
  await d.sync();
  await d.timer.command("toggle");
  const { session, watermark } = await d.replica.readSnapshot(readCatalogState);
  const write = d.replica.write.bind(d.replica);
  vi.spyOn(d.replica, "write").mockImplementationOnce(async (work) => {
    await d.timer.setEnabled(false);
    return write(work);
  });
  const dispatch = await planBatch(
    d.replica,
    { session, generation: watermark.incarnation },
    async () => false,
    new Set(),
    { randomBytes },
    async () => undefined,
  );
  expect(dispatch).toEqual([]);
  expect(await d.engine.readNotSent()).toMatchObject([{ reason: "timer_unavailable" }]);
}, 60_000);
