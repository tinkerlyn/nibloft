import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import * as web from "../../../server/plugins/timer/assets/engine.js";
import { expirePersonalReceipts } from "../../../server/src/mobile/personal/retention.ts";
import { startMobileGeneration } from "../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import { databaseTransport } from "../../src/database/model/wire";
import { TrackingRemote } from "../../src/plugins/timer/tracking/remote";
import { savedTimerEntry } from "../../src/plugins/timer/tracking/journal";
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
import { recoveryClient, recoveryUnavailable } from "../../src/teams/recovery/client";
import { actOnTimerDraft, listLockedTimerDrafts, prepareTimerRecovery } from "../../src/teams/recovery/timer";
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

async function fixture({ legacy = false, draftRecovery = false, boundDestination = true } = {}) {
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
  let renewal = true;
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
      if ((legacy || !renewal || !boundDestination) && discovery && response.status === 200) {
        const descriptor = JSON.parse(response.body);
        if (legacy) delete descriptor.operations.personal.timerSync;
        if (!renewal) delete descriptor.operations.personal.timerLogRenewal;
        if (!boundDestination) delete descriptor.operations.personal.timerLogDestination;
        return { ...response, body: JSON.stringify(descriptor) };
      }
      if (/\/personal\/timer\/(start|stop|pause|resume|prefs|log)$/.test(path)) {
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
  const recoveryRequests = [];
  const open = async (id = identity, foreground = true, manager = replicaManager, client = connection) => {
    await client.initialize();
    const replica = await manager.open(partition(id));
    const transport = connectionTransport(client, id);
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      timerRecoveryRef: randomUUID,
      now: () => journalNow,
      jitter: () => 0.5,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    const assertOnline = () => {
      if (disconnected) throw recoveryUnavailable();
    };
    const recovery = async () => {
      const { request } = await client.pinAccount(id);
      return recoveryClient((path, options) => {
        if (path.includes("/draft-recovery/")) recoveryRequests.push([path.split("/").at(-1), options.body]);
        return request(path, options);
      }, id, new AbortController().signal, assertOnline);
    };
    const timer = new TimerController(replica, engine, {
      alerts, phaseEnded: completion, readClock: clock, checkBeforeCompletion: () => engine.sync(),
      prepareTrackerRecovery: draftRecovery ? async (destination, trackerId, context) => {
        try {
          return await prepareTimerRecovery(await recovery(), destination, trackerId, context);
        } catch (error) {
          if (disconnected || error.details?.status === 404) return;
          throw error;
        }
      } : undefined,
    });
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
    const tracking = new TrackingRemote(replica, client, id, engine);
    return {
      replica, timer, engine, transport, tracking, close, sync, client,
      lockedTimerDrafts: () => replica.readSnapshot((tx) => listLockedTimerDrafts(tx, replica, id)),
      recoverTimer: async (draft, action, release) => actOnTimerDraft(replica, await recovery(), id, draft, action, assertOnline, release),
    };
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
    recoveryRequests,
    dir,
    setPrefs,
    setState,
    async secondDevice() {
      const credentials = new Map();
      let saved = { profiles: [], accounts: [] };
      const client = new ConnectionClient({
        ...deps,
        vault: {
          ...deps.vault,
          loadCatalog: async () => structuredClone(saved),
          saveCatalog: async (value) => {
            saved = structuredClone(value);
          },
          read: async (key) => structuredClone(credentials.get(key) ?? null),
          write: async (key, value) => credentials.set(key, structuredClone(value)),
          remove: async (key) => credentials.delete(key),
        },
      });
      const profile = await client.connectServer(instance.issuer);
      const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      const id = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, browser.cookie));
      const root = makeTestTempDir("nibloft-second-timer-");
      cleanup.push(() => removeTestTempDir(root));
      return open(id, true, new ReplicaManager(nodeSql, nodeFiles(root)), client);
    },
    signIn,
    state,
    stream,
    connection: () => connection,
    discoveryRequests: () => discoveryRequests,
    discover: () => connection.checkServerProfile(identity),
    supportRenewal: (value) => {
      renewal = value;
    },
    supportDestination: (value) => {
      boundDestination = value;
    },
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
    journalAt: (at) => {
      journalNow = at;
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
  expect(f.stream[0]).toEqual({ includeTimer: true, includeSavedSearches: true });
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
  expect(f.stream.some(({ baseline, includeTimer, includeSavedSearches }) => baseline && includeTimer === true && includeSavedSearches === true)).toBe(true);
  expect(
    f.stream.some(
      ({ cursor, baseline, includeTimer, includeSavedSearches }) =>
        cursor && baseline === undefined && includeTimer === undefined && includeSavedSearches === undefined,
    ),
  ).toBe(true);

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

async function crashAtClaim(f, review = []) {
  const runner = fileURLToPath(new URL("tracking-crash-runner.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../../../server/node_modules/tsx/dist/cli.mjs", import.meta.url));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsx, runner, f.dir, JSON.stringify(f.partition(f.identity)), JSON.stringify(f.clock()), ...review], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
  expect(result.stderr).toContain(review.length ? "Timer review written in transaction" : "Timer claim written in transaction");
  expect(result.signal === "SIGKILL" || result.code === 137, result.stderr).toBe(true);
}

async function trackerFixture(f, defaultMode = "countdown", settings = {}, scope = {}) {
  const { browser = f.browser, trackerId = "work", workspace = await browser.personalWorkspace() } = scope;
  const database = ok(await browser.post("/api/databases", { workspaceId: workspace, title: "Time log" })).database;
  const whenProperty = ok(
    await browser.post(`/api/databases/${database.id}/properties`, {
      name: "When",
      type: "date",
      config: { includeTime: true },
    }),
  ).property.id;
  const durationProperty = ok(
    await browser.post(`/api/databases/${database.id}/properties`, {
      name: "Minutes",
      type: "number",
    }),
  ).property.id;
  const { tracker } = ok(
    await browser.put(api + "/trackers/" + trackerId, {
      name: "Work",
      databaseId: database.id,
      whenProperty,
      durationProperty,
      defaultMode,
      minMinutes: 0,
      pomodoroLog: "focus",
      ...settings,
    }),
  );
  ok(await browser.put(api + "/prefs", { durations: { countdown: 1, focus: 1 } }));
  return tracker;
}

const startTracked = (device, tracker) => device.timer.command({ startTracker: { id: tracker.id, fields: {}, comment: "Tracked run" } });
const logRequests = (f) => f.commands.filter(({ route }) => route === "log");
const rows = async (f, id) => ok(await f.browser.get(`/api/databases/${id}`)).database.rows;
const claims = (d) => d.replica.read("SELECT run_key, command_id FROM timer_log_claims");
async function readyTracking(d) {
  await d.sync();
  await d.tracking.refresh();
}

async function teamTimerFixture(f) {
  const { secret } = ok(await f.browser.post("/api/admin/machine-keys", {
    name: "Timer team fixture", scope: { kind: "instance" }, actions: ["teams:write", "policy:write", "members:write"],
  }));
  const machine = (method, suffix, payload, etag) => f.instance.app.inject({
    method, url: "/api/machine/v1/teams" + suffix,
    headers: { authorization: `Bearer ${secret}`, ...(etag && { "if-match": etag }) }, payload,
  });
  const created = await machine("POST", "", { name: "Timer team", ownerId: await f.browser.id() });
  expect(created.statusCode, created.body).toBe(201);
  const teamId = created.json().team.id;
  const { workspace: { id: workspace } } = ok(await f.browser.post(`/api/teams/${teamId}/workspaces`, { name: "Team tracking" }));
  return { machine, teamId, workspace };
}

it("refreshes team Timer policy and keeps a queued log through allowlist denial, feature denial and restoration", async () => {
  const f = await fixture();
  const personal = await trackerFixture(f);
  const { machine, teamId, workspace } = await teamTimerFixture(f);
  const tracker = await trackerFixture(f, "countdown", {}, { workspace, trackerId: "team-work" });
  let etag = '"0"';
  const patch = async (policy) => {
    const response = await machine("PATCH", `/${teamId}/policy`, policy, etag);
    ok(response);
    etag = response.headers.etag;
  };
  await patch({ pluginAllowlist: ["timer"] });
  let d = await f.open();
  await readyTracking(d);
  await d.tracking.history(tracker.id);
  expect((await d.tracking.read(tracker.id)).history).toBeDefined();
  f.offline(true);
  await startTracked(d, tracker);
  f.advance(web.MINUTE + 1_000);
  await d.timer.refresh();
  const [{ command_id: logId }] = await claims(d);
  await patch({ pluginAllowlist: [] });
  f.offline(false);
  f.advanceRetry();
  await d.engine.refreshSpaceCatalog(true);
  const denied = await d.tracking.read(tracker.id);
  expect(denied.access).toEqual({ reason: "plugins_off" });
  expect(denied.history).toBeUndefined();
  expect(denied.list.value.trackers.map(({ id }) => id)).toEqual([personal.id]);
  await expect(d.tracking.pickerColumns(tracker.id, false)).rejects.toMatchObject({ details: { serverCode: "plugins_off" } });
  await d.sync();
  expect(logRequests(f)).toEqual([]);
  expect(await d.engine.canCopyNotSent(logId)).toBe(false);
  expect(await d.engine.discardNotSent(logId)).toBe(false);
  expect(await d.replica.read("SELECT id, wire_command FROM sync_outbox WHERE id = ?", [logId])).toEqual([{ id: logId, wire_command: null }]);
  await d.close();
  f.offline(true);
  f.restartConnection();
  d = await f.open();
  expect((await d.tracking.read(tracker.id)).access).toEqual({ reason: "plugins_off" });
  expect(await d.engine.canCopyNotSent(logId)).toBe(false);
  f.offline(false);

  await patch({ pluginAllowlist: ["timer"], features: { plugins: false } });
  await d.sync();
  expect(logRequests(f)).toEqual([]);
  expect((await d.tracking.read(tracker.id)).access).toEqual({ reason: "plugins_off" });

  await patch({ pluginAllowlist: null, features: { plugins: null } });
  await d.sync();
  await d.tracking.refresh();
  expect((await d.tracking.read(tracker.id)).access.tracker.id).toBe(tracker.id);
  expect(logRequests(f).map(({ command }) => command.id)).toEqual([logId]);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
});

it("keeps a team Timer log locked after membership removal until the database grant is restored", async () => {
  const f = await fixture();
  const { machine, teamId, workspace } = await teamTimerFixture(f);
  const member = await inviteUser(f.instance.app, f.browser, { name: "Timer member", email: "timer-member@example.test", password: "timer-password" });
  const userId = await member.id();
  const membership = `/${teamId}/members/${userId}`;
  const join = async () => expect((await machine("PUT", membership, { role: "member" })).statusCode).toBe(201);
  const grant = async () => ok(await f.browser.put(`/api/workspaces/${workspace}/members`, { userId, role: "editor" }));
  await join();
  await grant();
  const tracker = await trackerFixture(f, "countdown", {}, { browser: member, workspace, trackerId: "team-work" });
  const personal = await trackerFixture(f, "countdown", {}, { browser: member });
  const identity = await f.signIn(member);
  let d = await f.open(identity);
  await readyTracking(d);
  f.offline(true);
  await startTracked(d, tracker);
  f.advance(web.MINUTE + 1_000);
  await d.timer.refresh();
  const [{ command_id: logId }] = await claims(d);
  expect((await machine("DELETE", membership)).statusCode).toBe(204);
  f.offline(false);
  f.advanceRetry();
  await d.sync();
  expect((await d.tracking.read()).list.value.trackers.map(({ id }) => id)).toEqual([personal.id]);
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await d.engine.canCopyNotSent(logId)).toBe(false);
  expect(await d.engine.discardNotSent(logId)).toBe(false);
  await expect(d.engine.reviewTimerLog(logId)).rejects.toThrow();
  expect(logRequests(f)).toEqual([]);
  expect(await d.replica.read("SELECT id, wire_command FROM sync_outbox WHERE id = ?", [logId])).toEqual([{ id: logId, wire_command: null }]);

  await d.close();
  await join();
  d = await f.open(identity);
  await d.sync();
  expect(await d.engine.discardNotSent(logId)).toBe(false);
  expect(logRequests(f)).toEqual([]);

  await grant();
  await d.sync();
  expect(logRequests(f).map(({ command }) => command.id)).toEqual([logId]);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
});

it("releases only an approved isolated Timer duration after removal, even across a retarget and restart", async () => {
  const f = await fixture({ draftRecovery: true });
  const { machine, teamId, workspace } = await teamTimerFixture(f);
  const member = await inviteUser(f.instance.app, f.browser, { name: "Timer drafter", email: "timer-drafter@example.test", password: "timer-password" });
  const userId = await member.id();
  const membership = `/${teamId}/members/${userId}`;
  expect((await machine("PUT", membership, { role: "member" })).statusCode).toBe(201);
  ok(await f.browser.put(`/api/workspaces/${workspace}/members`, { userId, role: "editor" }));
  const tracker = await trackerFixture(f, "stopwatch", {}, { browser: member, workspace, trackerId: "team-draft" });
  const field = ok(await member.post(`/api/databases/${tracker.databaseId}/properties`, { name: "Team field", type: "text" })).property.id;
  ok(await member.put(api + "/trackers/" + tracker.id, { ...tracker, pickers: [{ propertyId: field }] }));
  ok(await member.put(api + "/prefs", { askBeforeSaving: true }));
  const identity = await f.signIn(member);
  let d = await f.open(identity);
  await readyTracking(d);
  expect(d.transport.personal.support().timerLogDestination).toBe(true);

  const start = (comment, fields = {}) => d.timer.command({ startTracker: { id: tracker.id, fields, comment } });
  const elapsed = 45_000;
  for (const [comment, fields] of [["", {}], ["", {}], ["Private team note", {}], ["", { [field]: "Private team field" }]]) {
    await start(comment, fields);
    f.advance(elapsed);
    await d.timer.command("stop");
    f.advance(1000);
  }
  f.offline(true);
  await start("");
  f.advance(elapsed);
  await d.timer.command("stop");
  const original = await d.replica.read("SELECT id, command FROM sync_outbox WHERE command->>'type' = 'timer.log' ORDER BY sequence");
  expect(original).toHaveLength(5);
  expect(original.map(({ command }) => JSON.parse(command).payload.input.destination)).toEqual(
    Array.from({ length: 5 }, () => ({ accountId: userId, databaseId: tracker.databaseId, workspaceId: workspace })),
  );
  expect(await d.lockedTimerDrafts()).toEqual([]);
  expect((await machine("DELETE", membership)).statusCode).toBe(204);
  const personal = await trackerFixture(f, "stopwatch", {}, { browser: member, trackerId: tracker.id });
  f.offline(false);
  f.advanceRetry();
  await d.close();
  f.restartConnection();
  d = await f.open(identity);
  await d.sync();
  await d.tracking.refresh();

  expect((await d.tracking.read()).list.value.trackers.map(({ databaseId }) => databaseId)).toEqual([personal.databaseId]);
  expect(logRequests(f)).toEqual([]);
  for (const { id } of original) {
    expect(await d.engine.canCopyNotSent(id)).toBe(false);
    expect(await d.engine.discardNotSent(id)).toBe(false);
    await expect(d.engine.reviewTimerLog(id)).rejects.toThrow();
  }
  const [draft, decline] = await d.lockedTimerDrafts();
  expect(await d.lockedTimerDrafts()).toEqual(original.slice(0, 2).map(({ id }) => expect.objectContaining({ id })));
  const copy = vi.fn(async () => {});
  expect(await d.recoverTimer(draft, "request", copy)).toBe("requested");
  expect(await d.recoverTimer(draft, "release", copy)).toBe("pending");
  const { requests } = ok(await f.browser.post("/api/auth/draft-recovery/review", { teamId }));
  expect(requests).toHaveLength(1);
  ok(await f.browser.post("/api/auth/draft-recovery/decide", { teamId, requestId: requests[0].requestId, decision: "approved" }));
  expect(await d.recoverTimer(decline, "request", copy)).toBe("requested");
  const { requests: waiting } = ok(await f.browser.post("/api/auth/draft-recovery/review", { teamId }));
  expect(waiting).toHaveLength(1);
  ok(await f.browser.post("/api/auth/draft-recovery/decide", { teamId, requestId: waiting[0].requestId, decision: "denied" }));
  expect(await d.recoverTimer(decline, "release", copy)).toBe("denied");
  f.offline(true);
  await expect(d.recoverTimer(draft, "release", copy)).rejects.toBeInstanceOf(ConnectionError);
  expect(copy).not.toHaveBeenCalled();
  f.offline(false);
  expect(await d.recoverTimer(draft, "release", copy)).toBe("copied");
  expect(copy.mock.calls).toEqual([[elapsed]]);
  const sent = f.recoveryRequests.filter(([, body]) => body.draftRef === draft.ref);
  expect(sent.map(([action]) => action)).toEqual(["request", "check", "check"]);
  for (const [, body] of sent) expect(body).toEqual({
    instanceId: identity.instanceId, workspaceId: workspace, teamId, scopeId: expect.any(String), draftRef: draft.ref,
  });

  await d.close();
  f.offline(true);
  f.restartConnection();
  d = await f.open(identity);
  expect(await d.lockedTimerDrafts()).toEqual([decline]);
  await expect(d.recoverTimer(draft, "release", copy)).rejects.toBeInstanceOf(ConnectionError);
  for (const { id } of original) {
    expect(await d.engine.canCopyNotSent(id)).toBe(false);
    expect(await d.engine.discardNotSent(id)).toBe(false);
  }
  f.offline(false);
  f.advanceRetry();
  await d.sync();
  await expect(d.recoverTimer(draft, "release", copy)).rejects.toBeInstanceOf(ConnectionError);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(await d.replica.read("SELECT id, command FROM sync_outbox WHERE command->>'type' = 'timer.log' ORDER BY sequence")).toEqual(original);
  expect(await rows(f, tracker.databaseId)).toEqual([]);

  ok(await member.put(api + "/prefs", { askBeforeSaving: false }));
  await readyTracking(d);
  await startTracked(d, personal);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  await d.sync();
  expect(logRequests(f).map(({ command }) => command.payload.input.databaseId)).toEqual([personal.databaseId]);
  expect(ok(await member.get(`/api/databases/${personal.databaseId}`)).database.rows).toHaveLength(1);
}, 60_000);

it("keeps a bound Timer draft locked when the server withdraws destination support", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  await f.setPrefs({ askBeforeSaving: true });
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  const [review] = await d.engine.readNotSent();
  const id = review.command.id;
  expect(review.command.payload.input.destination).toMatchObject({ databaseId: tracker.databaseId });
  f.supportDestination(false);
  await f.discover();
  await d.sync();
  expect(await d.engine.canCopyNotSent(id)).toBe(false);
  expect(await d.engine.discardNotSent(id)).toBe(false);
  expect(logRequests(f)).toEqual([]);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  const [unbound] = await d.engine.readNotSent();
  expect(unbound.command.id).not.toBe(id);
  expect(unbound.command.payload.input.destination).toBeUndefined();
  f.supportDestination(true);
  await f.discover();
  await d.sync();
  expect(await d.engine.canCopyNotSent(id)).toBe(true);
  expect(await d.engine.canCopyNotSent(unbound.command.id)).toBe(false);
  expect(await d.engine.discardNotSent(unbound.command.id)).toBe(false);
  await d.engine.reviewTimerLog(id, reviewFields(review));
  await d.sync();
  expect(logRequests(f).map(({ command }) => command.payload.input.destination)).toEqual([review.command.payload.input.destination]);
}, 60_000);

it("completes fully offline, relaunches, retries a lost reply using the same ID, and syncs one normal database row", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f);
  let d = await f.open();
  await readyTracking(d);
  f.offline(true);
  await startTracked(d, tracker);
  await d.close();
  f.advance(web.MINUTE + 1_000);
  await crashAtClaim(f);
  f.restartConnection();
  d = await f.open();
  expect(d.timer.getSnapshot().state.status).toBe("idle");
  const [claim] = await claims(d);
  expect(claim).toBeDefined();
  expect(await d.replica.read("SELECT id FROM sync_outbox WHERE json_extract(command, '$.type') = 'timer.log'")).toEqual([{ id: claim.command_id }]);
  expect(await rows(f, tracker.databaseId)).toHaveLength(0);
  f.offline(false);
  f.advanceRetry();
  f.loseReply("log");
  expect((await d.engine.sync()).phase).toBe("retry");
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
  await d.close();
  f.restartConnection();
  f.advanceRetry();
  d = await f.open();
  await d.sync();
  const attempts = logRequests(f);
  expect(attempts.map(({ command }) => command.id)).toEqual([claim.command_id, claim.command_id]);
  expect(attempts[0].bytes).toBe(attempts[1].bytes);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
  expect(await d.engine.readNotSent()).toEqual([]);
  const db = new DatabaseReplica(d.replica, databaseTransport(d.client, f.identity));
  const selection = { databaseId: tracker.databaseId };
  await db.follow(selection);
  expect(await db.refresh(selection)).toBe("current");
  const [row] = await rows(f, tracker.databaseId);
  expect(await d.replica.read("SELECT subject FROM database_frames WHERE kind = 'row'")).toEqual([{ subject: row.id }]);
  await d.tracking.history(tracker.id);
  const cached = await d.tracking.read(tracker.id);
  expect(cached.history.value).toMatchObject({ entries: [{ id: row.id, minutes: 1 }] });
  f.offline(true);
  await expect(d.tracking.removeEntry(tracker.id, row.id)).rejects.toMatchObject({ code: "offline" });
  expect((await d.tracking.read(tracker.id)).history).toEqual(cached.history);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
}, 60_000);

it.each(["browser-first", "ipad-first"])(
  "merges one legacy run from two iPads and an open browser when %s",
  async (order) => {
    const f = await fixture({ boundDestination: false });
    const tracker = await trackerFixture(f);
    const primary = await f.open();
    const second = await f.secondDevice();
    await readyTracking(primary);
    await startTracked(primary, tracker);
    await primary.sync();
    await readyTracking(second);
    const running = await f.state();
    const boundary = running.sessionStart + web.MINUTE;
    const browserLog = () => {
      const { entry } = web.stop(running, boundary, tracker);
      return f.browser.post(api + "/log", {
        ...entry,
        entryId: entry.entryId + ":browser-write",
        start: web.localTime(entry.start),
        end: web.localTime(Math.ceil(entry.end / web.MINUTE) * web.MINUTE),
        now: web.localTime(entry.end),
      });
    };
    f.offline(true);
    f.advance(boundary - primary.timer.getSnapshot().sync.clock.serverMs + 1_500);
    await primary.timer.refresh();
    await second.timer.refresh();
    const [a] = await claims(primary);
    const [b] = await claims(second);
    expect(a.run_key).toBe(b.run_key);
    expect(a.command_id).not.toBe(b.command_id);
    if (order === "browser-first") ok(await browserLog());
    f.offline(false);
    f.advanceRetry();
    await primary.sync();
    await second.sync();
    if (order === "ipad-first") ok(await browserLog());
    expect(await rows(f, tracker.databaseId)).toHaveLength(1);
    expect(logRequests(f).filter(({ outcome }) => outcome.outcome === "applied")).toHaveLength(2);
    expect(await primary.engine.readNotSent()).toEqual([]);
    expect(await second.engine.readNotSent()).toEqual([]);
  },
  60_000,
);

it.each(["before-send", "lost-reply"])(
  "keeps the fixed claim on a new login %s",
  async (when) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, "stopwatch");
    const d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();
    f.advance(60_000);
    await d.timer.command("stop");
    const [claim] = await claims(d);
    if (when === "lost-reply") {
      f.loseReply("log");
      expect((await d.engine.sync()).phase).toBe("retry");
    }
    const recovery = recoveryFor(f);
    d.engine.freeze();
    await recovery.begin("session_expired", d.replica);
    await f.signIn();
    f.advanceRetry();
    expect(await recovery.resumeAfterSignIn(f.partition(f.identity), d.engine)).toBe(true);
    await d.sync();
    expect(await rows(f, tracker.databaseId)).toHaveLength(1);
    expect(logRequests(f).map(({ command }) => command.id)).toEqual(when === "before-send" ? [claim.command_id] : [claim.command_id, claim.command_id]);
    expect(await d.engine.readNotSent()).toEqual([]);
  },
  60_000,
);

it.each([false, true])(
  "holds the original command after a generation change (possibly sent: %s)",
  async (sent) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, "stopwatch");
    const d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();
    f.advance(60_000);
    await d.timer.command("stop");
    if (sent) {
      f.loseReply("log");
      expect((await d.engine.sync()).phase).toBe("retry");
    }
    const [claim] = await claims(d);
    const sqlite = f.instance.app.db.$client;
    sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
    startMobileGeneration(sqlite, join(f.instance.dataDir, "nibloft.db"));
    f.advanceRetry();
    await d.sync();
    const held = (await d.engine.readNotSent()).find(({ command }) => command.type === "timer.log");
    expect(held).toMatchObject({
      command: { id: claim.command_id, type: "timer.log" },
      reason: sent ? "delivery_unconfirmed_after_reset" : "timer_log_generation_changed",
    });
    expect(logRequests(f)).toHaveLength(Number(sent));
    expect(await rows(f, tracker.databaseId)).toHaveLength(Number(sent));
    expect((await d.tracking.read(tracker.id)).list).toBeUndefined();
  },
  60_000,
);

it.each([false, true])(
  "can explicitly save an unsent log after restore when a browser row survived: %s",
  async (survived) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, "stopwatch");
    const d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();
    f.advance(60_000);
    await d.timer.command("stop");
    const [claim] = await claims(d);

    const running = await f.state();
    const { entry } = web.stop(running, running.sessionStart + web.MINUTE, tracker);
    const earlier = survived
      ? ok(
          await f.browser.post(api + "/log", {
            ...entry,
            entryId: claim.run_key + ":browser",
            start: web.localTime(entry.start),
            end: web.localTime(entry.end),
            now: web.localTime(entry.end),
            comment: "Retained browser log",
          }),
        )
      : undefined;
    const sqlite = f.instance.app.db.$client;
    sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
    startMobileGeneration(sqlite, join(f.instance.dataDir, "nibloft.db"));
    f.advanceRetry();
    await d.sync();
    const held = (await d.engine.readNotSent()).find(({ command }) => command.type === "timer.log");
    expect(held).toMatchObject({ command: { id: claim.command_id }, reason: "timer_log_generation_changed" });
    await d.tracking.refresh();
    await d.sync();
    expect(logRequests(f)).toHaveLength(0);
    await d.engine.resubmitNotSent(claim.command_id);
    await d.sync();
    expect(logRequests(f).map(({ command }) => command.id)).toEqual([claim.command_id]);
    const hits = await rows(f, tracker.databaseId);
    expect(hits).toHaveLength(1);
    if (earlier) expect(hits[0]).toMatchObject({ id: earlier.rowId, title: "Retained browser log" });
  },
  60_000,
);

it("allows browser and iPad logs when the database structure is locked", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  const d = await f.open();
  await readyTracking(d);
  ok(await f.browser.patch(`/api/pages/${tracker.databaseId}`, { locked: true }));
  await d.sync();
  const browser = ok(
    await f.browser.post(api + "/log", {
      entryId: "1765184400000:work:tab",
      trackerId: "work",
      mode: "stopwatch",
      start: "2026-12-08T09:00",
      end: "2026-12-08T09:25",
      focusMs: 25 * 60_000,
    }),
  );
  await startTracked(d, tracker);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  await d.sync();
  const logged = await rows(f, tracker.databaseId);
  expect(logged).toHaveLength(2);
  expect(logRequests(f)[0].outcome.outcome).toBe("applied");
  expect(await d.engine.readNotSent()).toEqual([]);
  await d.tracking.removeEntry(tracker.id, browser.rowId);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
  expect((await d.tracking.read(tracker.id)).history.value.entries).toHaveLength(1);
}, 60_000);

it("manages only the account's trackers, validates mapped columns, and blocks viewers and guest templates", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f);
  const primary = await f.open();
  await readyTracking(primary);
  await primary.tracking.save({ ...tracker, name: "Renamed" });
  expect((await primary.tracking.read()).list.value.trackers[0].name).toBe("Renamed");
  const invalid = { ...tracker, durationProperty: tracker.whenProperty, name: "Invalid" };
  await expect(primary.tracking.save(invalid)).rejects.toMatchObject({ details: { serverCode: "timer_columns" } });
  const apiPath = "/api/mobile/v1/personal/timer";
  const request = (who, suffix, method = "GET", body) =>
    f
      .connection()
      .forAccount(who)
      .request(apiPath + suffix, { method, body });
  await expect(request(f.identity, "/trackers/" + tracker.id, "PUT", invalid)).rejects.toMatchObject({ details: { serverCode: "timer_columns" } });

  const member = await inviteUser(f.instance.app, f.browser, { name: "Viewer", email: "track-viewer@example.test", password: "test-password" });
  const memberId = await member.id();
  ok(await f.browser.put(`/api/pages/${tracker.databaseId}/shares`, { userId: memberId, role: "viewer" }));
  const other = await f.signIn(member);
  expect((await request(other, "/trackers")).data.trackers).toEqual([]);
  await expect(request(other, "/trackers/" + tracker.id, "PUT", tracker)).rejects.toMatchObject({ details: { status: 403 } });
  await expect(request(other, "/trackers/" + tracker.id + "/history")).rejects.toMatchObject({ details: { status: 404 } });

  f.instance.app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(memberId);
  expect((await request(other, "/template-spaces")).data.workspaces).toEqual([]);
  await expect(request(other, "/templates/study", "POST", { workspaceId: await f.browser.personalWorkspace() })).rejects.toMatchObject({
    details: { status: 403, serverCode: "timer_access" },
  });
  const workspaceId = await f.browser.personalWorkspace();
  await primary.tracking.template("study", workspaceId);
  expect((await primary.tracking.read()).list.value.trackers.map(({ name }) => name)).toEqual(expect.arrayContaining(["Renamed", "Study sessions"]));
  await primary.tracking.remove(tracker.id);
  expect((await primary.tracking.read()).list.value.trackers.find(({ id }) => id === tracker.id)).toBeUndefined();
}, 60_000);

it("skips a focus phase on the iPad and holds a single entry until save is confirmed", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "pomodoro");
  await f.setPrefs({ askBeforeSaving: true });
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(12_000);
  await d.timer.command("skip");
  await d.sync();
  expect(d.timer.getSnapshot().state.phase).toBe("short");
  const [claim] = await claims(d);
  expect(claim.run_key).toMatch(/:work:focus:1$/);
  expect(await d.engine.readNotSent()).toContainEqual(expect.objectContaining({ reason: "timer_log_review" }));
  expect(logRequests(f)).toHaveLength(0);
  await d.engine.resubmitNotSent(claim.command_id);
  await d.sync();
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
}, 60_000);

it("holds an already claimed log when the tracker is retargeted and allows discarding it", async () => {
  const f = await fixture();
  const original = await trackerFixture(f, "stopwatch");
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, original);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  const [claim] = await claims(d);
  const target = await trackerFixture(f, "stopwatch");
  expect(target.databaseId).not.toBe(original.databaseId);
  await d.sync();
  expect(await d.engine.readNotSent()).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({ type: "timer.log", id: claim.command_id }),
      reason: "definition_edited",
    }),
  );
  expect(await rows(f, original.databaseId)).toHaveLength(0);
  expect(await rows(f, target.databaseId)).toHaveLength(0);
  const held = (await d.engine.readNotSent()).find(({ command }) => command.id === claim.command_id);
  expect(describeNotSent(held, {}, (key) => key)).toMatchObject({
    title: "Work",
    copyText: expect.stringContaining("mobileTracker.logDuration"),
    canRetry: false,
    message: "mobileTracker.logRetargeted",
  });
  await expect(d.engine.resubmitNotSent(claim.command_id)).rejects.toThrow("cannot be retried");
  expect(await d.engine.discardNotSent(claim.command_id)).toBe(true);
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await claims(d)).toEqual([claim]);
}, 60_000);

it.each([
  ["stopwatch", "discarded"],
  ["countdown", "too short"],
  ["pomodoro", "discarded"],
  ["countdown", "saved after reconnect"],
  ["pomodoro", "saved before reconnect"],
])(
  "does not log a phantom %s run when the browser's earlier stop was %s",
  async (mode, choice) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, mode, { minMinutes: choice === "too short" ? 1 : 0 });
    if (choice === "discarded") await f.setPrefs({ askBeforeSaving: true });
    if (mode === "pomodoro") await f.setPrefs({ autoStartFocus: true, durations: { short: 1 } });
    const d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();

    f.offline(true);
    const running = await f.state();
    const { entry, state } = web.stop(running, running.sessionStart + 25_000, tracker);
    await f.setState(state, running.rev);
    const saveBrowser = () =>
      f.browser.post(api + "/log", {
        ...entry,
        entryId: entry.entryId + ":browser",
        start: web.localTime(entry.start),
        end: web.localTime(Math.ceil(entry.end / web.MINUTE) * web.MINUTE),
        now: web.localTime(entry.end),
        comment: "Confirmed short run",
      });
    if (choice === "too short") expect(web.isLongEnough(entry, tracker)).toBe(false);
    const before = choice === "saved before reconnect" ? ok(await saveBrowser()) : undefined;
    f.advance(mode === "pomodoro" ? 3.5 * web.MINUTE : web.MINUTE + 1_500);
    if (mode === "stopwatch") await d.timer.command("stop");
    else await d.timer.refresh();
    expect(await claims(d)).toHaveLength(mode === "pomodoro" ? 2 : 1);

    f.offline(false);
    f.advanceRetry();
    await d.sync();
    expect(logRequests(f)).toHaveLength(0);
    expect(await rows(f, tracker.databaseId)).toHaveLength(before ? 1 : 0);
    const held = (await d.engine.readNotSent()).filter(({ command }) => command.type === "timer.log");
    expect(held).toHaveLength(mode === "pomodoro" ? 2 : 1);
    for (const record of held) {
      expect(record.reason).toBe("dependency_failed");
      expect(describeNotSent(record, {}, (key) => key)).toMatchObject({ canRetry: false, message: "mobileTracker.logSessionChanged" });
      await expect(d.engine.resubmitNotSent(record.command.id)).rejects.toThrow("cannot be retried");
    }
    if (choice.startsWith("saved")) {
      const saved = before ?? ok(await saveBrowser());
      const [row] = await rows(f, tracker.databaseId);
      expect(row).toMatchObject({ id: saved.rowId, title: "Confirmed short run", values: { [tracker.durationProperty]: 0.42 } });
    }
  },
  60_000,
);

it("RS1 two iPads and the browser correct the same legacy run after a browser pause/resume: one row", async () => {
  const f = await fixture({ boundDestination: false });
  const tracker = await trackerFixture(f);
  const primary = await f.open();
  const second = await f.secondDevice();
  await readyTracking(primary);
  await startTracked(primary, tracker);
  await primary.sync();
  await readyTracking(second);
  const running = await f.state();
  f.offline(true);
  const paused = await f.setState(web.pause(running, running.sessionStart + 10_000), running.rev);
  const resumed = await f.setState(web.resume(paused, running.sessionStart + 30_000), paused.rev);
  const boundary = running.sessionStart + web.MINUTE;
  f.advance(boundary - primary.timer.getSnapshot().sync.clock.serverMs + 1_500);
  await primary.timer.refresh();
  await second.timer.refresh();
  expect((await claims(primary)).length).toBe(1);
  expect((await claims(second)).length).toBe(1);
  f.offline(false);
  f.advanceRetry();
  await primary.sync();
  await second.sync();
  expect(await claims(primary)).toEqual([]);
  expect(await claims(second)).toEqual([]);
  f.advance(21_000);
  await primary.timer.refresh();
  await second.timer.refresh();
  f.advanceRetry();
  await primary.sync();
  await second.sync();
  await primary.sync();
  await second.sync();
  const { entry } = web.stop(resumed, resumed.runningSince + web.MINUTE - 10_000, tracker);
  ok(
    await f.browser.post(api + "/log", {
      ...entry,
      entryId: entry.entryId + ":browser-write",
      start: web.localTime(entry.start),
      end: web.localTime(Math.ceil(entry.end / web.MINUTE) * web.MINUTE),
      now: web.localTime(entry.end),
    }),
  );
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
}, 120_000);

it.each([false, true])("RS2 a browser run with no original destination stays locked when binding is required (%s)", async (boundDestination) => {
  const f = await fixture({ boundDestination });
  const d = await f.open();
  await readyTracking(d); // list fetched before the tracker exists
  const tracker = await trackerFixture(f);
  const now = d.timer.getSnapshot().sync.clock.serverMs;
  await f.setState(
    web.start(
      { ...web.initialState({ ...web.defaults.durations, countdown: 1, focus: 1 }), mode: "countdown", trackerId: tracker.id, fields: {}, comment: "" },
      now,
    ),
  );
  await d.sync();
  expect(d.timer.getSnapshot().state).toMatchObject({ status: "running", trackerId: tracker.id });
  cleanup.push(d.tracking.watchPendingLogs());
  f.advance(web.MINUTE + 1_500);
  await d.timer.refresh();
  f.advanceRetry();
  await d.sync();
  expect((await f.state()).status).toBe("idle"); // the server accepted the iPad's end of the session
  if (boundDestination) {
    const [held] = await d.replica.read("SELECT id, wire_command FROM sync_outbox WHERE command->>'type' = 'timer.log'");
    expect(held.wire_command).toBeNull();
    await d.tracking.refresh();
    await d.sync();
    expect(logRequests(f)).toEqual([]);
    expect(await d.engine.canCopyNotSent(held.id)).toBe(false);
    expect(await d.engine.discardNotSent(held.id)).toBe(false);
    expect(await d.lockedTimerDrafts()).toEqual([]);
    expect(await rows(f, tracker.databaseId)).toEqual([]);
    return;
  }
  // The pending observation wakes the same refresh watcher used by the Timer provider.
  await vi.waitFor(async () => expect(await rows(f, tracker.databaseId)).toHaveLength(1), { timeout: 15_000 });
  await d.sync();
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
  expect(logRequests(f)).toHaveLength(1);
  expect((await d.engine.readNotSent()).filter(({ command }) => command.type === "timer.log")).toEqual([]);
}, 120_000);

function reviewFields(record, change = {}) {
  const { start, end, focusMs, fields, comment } = record.command.payload.input;
  return { start, end, minutes: String(focusMs / web.MINUTE), fields, comment, ...change };
}

it("saves an offline edited review and restarts before send and after a lost receipt", async () => {
  const f = await fixture();
  let tracker = await trackerFixture(f, "stopwatch", { minMinutes: 1 });
  const propertyId = ok(await f.browser.post(`/api/databases/${tracker.databaseId}/properties`, { name: "Project", type: "text" })).property.id;
  tracker = ok(await f.browser.put(api + "/trackers/" + tracker.id, { ...tracker, pickers: [{ propertyId, required: true }] })).tracker;
  await f.setPrefs({ askBeforeSaving: true });
  let d = await f.open();
  await readyTracking(d);
  await d.tracking.pickerColumns(tracker.id, true);
  await d.timer.command({ startTracker: { id: tracker.id, fields: { [propertyId]: "Original" }, comment: "Original" } });
  await d.sync();
  f.offline(true);
  f.advance(2 * web.MINUTE);
  await d.timer.command("stop");
  await d.close();
  d = await f.open();
  expect((await d.tracking.pickerColumns(tracker.id, false)).properties.some(({ id }) => id === propertyId)).toBe(true);
  expect(await d.engine.readNotSent()).toEqual([]);
  f.offline(false);
  await d.engine.refreshSpaceCatalog(true);
  const [record] = await d.engine.readNotSent();
  expect(record.reason).toBe("timer_log_review");
  const { id } = record.command;
  await expect(d.engine.reviewTimerLog(id, reviewFields(record, { minutes: "1000" }))).rejects.toThrow("logRange");
  await expect(d.engine.reviewTimerLog(id, reviewFields(record, { minutes: "0" }))).rejects.toThrow("shortLog");
  await expect(d.engine.reviewTimerLog(id, reviewFields(record, { fields: {} }))).rejects.toThrow("validation");
  await expect(d.engine.reviewTimerLog(id, reviewFields(record, { comment: "a".repeat(2001) }))).rejects.toThrow("validation");
  await expect(d.engine.reviewTimerLog(id, reviewFields(record, { fields: { [propertyId]: "Project", unrelated: "value" } }))).rejects.toThrow("validation");
  expect(logRequests(f)).toHaveLength(0);
  const dates = { start: "2026-01-01T10:00", end: "2026-01-01T10:02" };
  const review = reviewFields(record, { ...dates, minutes: "1.5", fields: { [propertyId]: "Edited project" }, comment: "Edited note" });
  await d.close();
  await crashAtClaim(f, [id, JSON.stringify(review)]);
  d = await f.open();
  await d.engine.refreshSpaceCatalog(true);
  const [unapproved] = await d.engine.readNotSent();
  expect(unapproved).toMatchObject({ reason: record.reason, command: record.command });
  const approved = await Promise.allSettled([d.engine.reviewTimerLog(id, review), d.engine.reviewTimerLog(id, review)]);
  expect(approved.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  await d.close();
  d = await f.open();
  expect(await d.engine.readNotSent()).toEqual([]);
  f.offline(false);
  f.loseReply("log");
  expect((await d.engine.sync()).phase).toBe("retry");
  await d.close();
  d = await f.open();
  f.advanceRetry();
  await d.sync();
  const requests = logRequests(f);
  expect(requests).toHaveLength(2);
  expect(requests[0].bytes).toBe(requests[1].bytes);
  expect(requests[0].command).toMatchObject({ id, payload: { input: { ...dates, focusMs: 90_000, runKey: record.command.payload.input.runKey } } });
  expect(await rows(f, tracker.databaseId)).toMatchObject([
    { title: "Edited note", values: { [propertyId]: "Edited project", [tracker.whenProperty]: dates, [tracker.durationProperty]: 1.5 } },
  ]);
}, 60_000);

it.each([false, true])("remembers a maximum prompt across relaunch and honors ask before saving (%s)", async (askBeforeSaving) => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch", { maxHours: 0.1 });
  await f.setPrefs({ askBeforeSaving });
  let d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  await d.timer.setForeground(false);
  f.advance(7 * web.MINUTE);
  expect(d.timer.getSnapshot().prompt).toBeUndefined();
  await d.close();
  d = await f.open();
  const prompt = d.timer.getSnapshot().prompt;
  expect(prompt).toMatchObject({ kind: "max", duration: 7 * web.MINUTE });
  await d.close();
  d = await f.open();
  expect(d.timer.getSnapshot().prompt).toEqual(prompt);
  await d.timer.command("stop");
  expect(d.timer.getSnapshot().state.status).toBe("running");
  await d.timer.resolvePrompt(prompt, "keep");
  await d.timer.refresh();
  expect(d.timer.getSnapshot().prompt).toBeUndefined();
  await d.timer.command("stop");
  await d.sync();
  if (askBeforeSaving) {
    const [record] = await d.engine.readNotSent();
    expect(record.reason).toBe("timer_log_review");
    expect(logRequests(f)).toHaveLength(0);
    await d.engine.reviewTimerLog(record.command.id, reviewFields(record));
    await d.sync();
  }
  expect(logRequests(f)).toHaveLength(1);
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
}, 60_000);

it("discards a countdown completion held behind its maximum prompt", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "countdown", { maxHours: 0.1 });
  await f.setPrefs({ durations: { countdown: 9 } });
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  await d.timer.setForeground(false);
  f.advance(10 * web.MINUTE);
  await d.timer.setForeground(true);
  const { prompt, state } = d.timer.getSnapshot();
  expect(prompt).toMatchObject({ kind: "max", duration: 9 * web.MINUTE });
  expect(state.status).toBe("idle");
  await d.sync();
  expect(logRequests(f)).toHaveLength(0);
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await claims(d)).toHaveLength(1);
  await d.timer.resolvePrompt(prompt, "discard");
  await d.sync();
  expect(d.timer.getSnapshot().prompt).toBeUndefined();
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(logRequests(f)).toHaveLength(0);
  expect(await rows(f, tracker.databaseId)).toEqual([]);
  expect(await claims(d)).toHaveLength(1);
}, 60_000);

it.each(["trim", "keep", "discard"])(
  "handles the idle prompt with %s on a real server",
  async (choice) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, "stopwatch");
    await f.setPrefs({ idleMinutes: 1 });
    let d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();
    const session = d.timer.getSnapshot().state.sessionStart;
    f.advance(25_000);
    d.timer.noteActivity();
    await d.timer.refresh();
    expect(d.timer.getSnapshot().activity).toMatchObject({ session, at: session + 25_000 });
    await d.timer.setForeground(false);
    await d.close();
    f.advance(80_000);
    d = await f.open();
    const { prompt } = d.timer.getSnapshot();
    expect(prompt).toEqual({ kind: "idle", session, at: session + 25_000 });
    await d.timer.resolvePrompt({ ...prompt, session: session - 1 }, choice);
    expect(d.timer.getSnapshot().prompt).toEqual(prompt);
    await d.timer.resolvePrompt(prompt, choice);
    await d.sync();
    expect(d.timer.getSnapshot().prompt).toBeUndefined();
    expect((await f.state()).status).toBe(choice === "discard" ? "idle" : "running");
    if (choice !== "discard") {
      expect((await f.state()).phaseElapsed).toBe(choice === "trim" ? 25_000 : 0);
      f.advance(5_000);
      await d.timer.command("stop");
      await d.sync();
      expect(logRequests(f)[0].command.payload.input.focusMs).toBe(choice === "trim" ? 30_000 : 110_000);
    }
    expect(await rows(f, tracker.databaseId)).toHaveLength(choice === "discard" ? 0 : 1);
  },
  60_000,
);

it("recovers throttled stopwatch activity after backgrounding and relaunch", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  await f.setPrefs({ idleMinutes: 1 });
  let d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  const session = d.timer.getSnapshot().state.sessionStart;
  f.advance(20_000);
  d.timer.noteActivity();
  await d.timer.refresh();
  expect(d.timer.getSnapshot().activity?.at).toBe(session + 20_000);
  f.advance(8_000);
  d.timer.noteActivity();
  await d.timer.setForeground(false);
  await d.close();
  f.advance(54_000);
  d = await f.open();
  expect(d.timer.getSnapshot().activity?.at).toBe(session + 28_000);
  expect(d.timer.getSnapshot().prompt).toBeUndefined();
  f.advance(6_000);
  await d.timer.refresh();
  expect(d.timer.getSnapshot().prompt).toEqual({ kind: "idle", session, at: session + 28_000 });
}, 60_000);

it("preserves reviewed details when the browser's saved row is in the Trash", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  await f.setPrefs({ askBeforeSaving: true });
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(2 * web.MINUTE);
  await d.timer.command("stop");
  await d.sync();
  const [record] = await d.engine.readNotSent();
  const input = record.command.payload.input;
  const { rowId } = ok(await f.browser.post(api + "/log", { ...input, entryId: input.runKey + ":browser" }));
  ok(await f.browser.post(`/api/databases/${tracker.databaseId}/rows/delete`, { ids: [rowId] }));
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record, { comment: "Keep these edits" }));
  await d.sync();
  const [notice] = await d.engine.readNotSent();
  expect(savedTimerEntry(notice)).toEqual({ databaseId: tracker.databaseId, rowId, trashed: true });
  expect(describeNotSent(notice, {}, (key) => key)).toMatchObject({
    message: "mobileTracker.savedEntryTrashed", copyText: expect.stringContaining("Keep these edits"),
  });
  expect(await rows(f, tracker.databaseId)).toEqual([]);
}, 60_000);

it("preserves a log when both the offline boundary and original log command are over 30 days old", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  let d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  const now = Date.now();
  f.journalAt(now - 31 * 24 * 60 * web.MINUTE);
  f.offline(true);
  f.advance(2 * web.MINUTE);
  await d.timer.command("stop");
  const [claim] = await claims(d);
  await d.close();
  d = await f.open();
  f.offline(false);
  f.journalAt(now);
  await d.sync();
  const record = (await d.engine.readNotSent()).find(({ command }) => command.type === "timer.log");
  expect(record).toMatchObject({ reason: "timer_log_expired", command: { id: claim.command_id } });
  expect(logRequests(f)).toHaveLength(0);
  await expect(d.engine.resubmitNotSent(record.command.id)).rejects.toThrow("requires review");
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record, { comment: "Recovered offline log" }));
  await d.sync();
  expect(logRequests(f)).toHaveLength(1);
  expect(logRequests(f)[0].command.id).not.toBe(claim.command_id);
  expect(logRequests(f)[0].command.payload.input.runKey).toBe(claim.run_key);
  expect(await rows(f, tracker.databaseId)).toMatchObject([{ title: "Recovered offline log" }]);
  expect(await claims(d)).toEqual([claim]);
}, 60_000);

it("recovers an expired start, stop and log after signing in again", async () => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  let d = await f.open();
  await readyTracking(d);
  const now = Date.now();
  const session = (await d.replica.readSnapshot(readCatalogState)).session;
  f.journalAt(now - 31 * 24 * 60 * web.MINUTE);
  f.offline(true);
  await startTracked(d, tracker);
  f.advance(2 * web.MINUTE);
  await d.timer.command("stop");
  const [claim] = await claims(d);
  await d.close();
  d = await f.open();
  f.offline(false);
  f.journalAt(now);
  await f.signIn();
  await d.sync();
  expect((await d.replica.readSnapshot(readCatalogState)).session).not.toBe(session);
  const record = (await d.engine.readNotSent()).find(({ command }) => command.type === "timer.log");
  expect(record).toMatchObject({ reason: "timer_log_expired", command: { id: claim.command_id } });
  expect(logRequests(f)).toHaveLength(0);
  await d.tracking.refresh();
  await expect(d.engine.resubmitNotSent(record.command.id)).rejects.toThrow("requires review");
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record, { comment: "Recovered offline log" }));
  await d.sync();
  expect(logRequests(f)).toHaveLength(1);
  expect(logRequests(f)[0].command.id).not.toBe(claim.command_id);
  expect(logRequests(f)[0].command.payload.input.runKey).toBe(claim.run_key);
  expect(await rows(f, tracker.databaseId)).toMatchObject([{ title: "Recovered offline log" }]);
  expect(await claims(d)).toEqual([claim]);
}, 60_000);

it.each([false, true])("retains a review notice when renewal reuses a saved row (old pruning: %s)", async (oldPruning) => {
  const f = await fixture({ boundDestination: !oldPruning });
  const tracker = await trackerFixture(f, "stopwatch");
  let d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(60_000);
  await d.timer.command("stop");
  f.loseReply("log");
  expect((await d.engine.sync()).phase).toBe("retry");
  const [claim] = await claims(d);
  const original = logRequests(f)[0].command.id;
  const issuedAt = Number.parseInt(original.slice(0, 8) + original.slice(9, 13), 16);
  const cutoff = Date.now();
  const { db } = f.instance.app;
  expect(expirePersonalReceipts(db, cutoff)).toBe(issuedAt);
  expect(db.$client.prepare("SELECT id FROM mobile_personal_timer_logs WHERE id LIKE 'run:%'").all()).toEqual([{ id: "run:" + claim.run_key }]);
  if (oldPruning) {
    db.$client.prepare("DELETE FROM mobile_personal_timer_logs").run();
    const history = db.$client.prepare("SELECT value FROM plugin_user_store WHERE plugin_id = 'timer' AND key = 'logged'").get();
    const saved = JSON.parse(history.value);
    const originalLog = saved.find(({ entryId }) => entryId === original);
    expect(originalLog.runKey).toBe(claim.run_key);
    delete originalLog.runKey;
    db.$client.prepare("UPDATE plugin_user_store SET value = ? WHERE plugin_id = 'timer' AND key = 'logged'").run(JSON.stringify(saved));
  }
  db.$client.prepare("UPDATE mobile_command_retention SET cutoff = ? WHERE id = 1").run(cutoff);
  f.advanceRetry();
  await d.sync();
  expect(logRequests(f)[1]).toMatchObject({ command: { id: original }, outcome: { outcome: "refused", reason: "expired" } });
  const [record] = await d.engine.readNotSent();
  expect(record).toMatchObject({ reason: "timer_log_expired", command: { id: claim.command_id }, timerLog: { deliveryUnconfirmed: true } });
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record, { comment: "Reviewed after expiry", minutes: "0.5" }));
  f.loseReply("log");
  expect((await d.engine.sync()).phase).toBe("retry");
  await d.close();
  d = await f.open();
  f.advanceRetry();
  await d.sync();
  const logs = logRequests(f);
  expect(logs).toHaveLength(4);
  expect(logs[3].bytes).toBe(logs[2].bytes);
  expect(logs[2].command.id).not.toBe(original);
  expect(logs[2].command.payload.input.runKey).toBe(claim.run_key);
  expect(logs[2].command.payload.input.previousEntryId).toBe(original);
  expect(db.$client.prepare("SELECT id FROM mobile_personal_timer_logs WHERE id LIKE 'run:%'").all()).toEqual([{ id: "run:" + claim.run_key }]);
  const [row] = await rows(f, tracker.databaseId);
  expect(row.title).toBe("Tracked run");
  const [notice] = await d.engine.readNotSent();
  expect(notice).toMatchObject({ reason: "timer_log_already_saved", command: { payload: { input: { comment: "Reviewed after expiry" } } } });
  expect(savedTimerEntry(notice)).toEqual({ databaseId: tracker.databaseId, rowId: row.id });
  const browser = ok(
    await f.browser.post(api + "/log", {
      ...logs[0].command.payload.input,
      entryId: claim.run_key + ":browser",
      comment: "Browser replay",
    }),
  );
  expect(browser.rowId).toBe(row.id);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
  await d.engine.discardNotSent(notice.command.id);
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await claims(d)).toEqual([claim]);
}, 60_000);

it.each([false, true])("keeps the browser's row and reports different reviewed values only (%s)", async (different) => {
  const f = await fixture();
  const tracker = await trackerFixture(f, "stopwatch");
  await f.setPrefs({ askBeforeSaving: true });
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  f.advance(2 * web.MINUTE);
  await d.timer.command("stop");
  await d.sync();
  const [record] = await d.engine.readNotSent();
  const input = record.command.payload.input;
  const edited = { comment: "iPad edit" };
  const { rowId } = ok(await f.browser.post(api + "/log", {
    ...input, entryId: input.runKey + ":browser", comment: different ? "Browser entry" : edited.comment,
  }));
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record, edited));
  await d.sync();
  expect(await rows(f, tracker.databaseId)).toMatchObject([{ id: rowId, title: different ? "Browser entry" : edited.comment }]);
  const notices = await d.engine.readNotSent();
  if (different) {
    expect(notices).toHaveLength(1);
    expect(savedTimerEntry(notices[0])).toEqual({ databaseId: tracker.databaseId, rowId });
  } else expect(notices).toEqual([]);
}, 60_000);

it("keeps an expired log on an older server and fences a previously renewed command after capability withdrawal", async () => {
  const f = await fixture();
  f.supportRenewal(false);
  const tracker = await trackerFixture(f, "stopwatch");
  let d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  const now = Date.now();
  f.journalAt(now - 31 * 24 * 60 * web.MINUTE);
  f.advance(web.MINUTE);
  await d.timer.command("stop");
  f.journalAt(now);
  await d.sync();
  const [record] = (await d.engine.readNotSent()).filter(({ command }) => command.type === "timer.log");
  expect(record.reason).toBe("timer_log_expired");
  expect((await d.tracking.read()).renewal).toBe(false);
  await expect(d.engine.reviewTimerLog(record.command.id, reviewFields(record))).rejects.toThrow("timer_log_renewal_unavailable");
  await d.engine.markUnsupportedTimerReviewShown(record.command.id);
  await d.close();
  d = await f.open();
  expect(await d.engine.readNotSent()).toEqual([]);
  await d.engine.refreshSpaceCatalog(true);
  const expiredLogs = (await d.engine.readNotSent()).filter(({ command }) => command.type === "timer.log");
  expect(expiredLogs).toMatchObject([{ reason: "timer_log_expired", timerLog: { unsupportedReviewShown: true } }]);
  expect(logRequests(f)).toHaveLength(0);
  f.supportRenewal(true);
  await f.discover();
  await d.engine.reviewTimerLog(record.command.id, reviewFields(record));
  f.supportRenewal(false);
  await f.discover();
  await d.sync();
  expect(logRequests(f)).toHaveLength(0);
  expect((await d.engine.readNotSent()).some(({ reason }) => reason === "timer_log_expired")).toBe(true);
  f.supportRenewal(true);
  await f.discover();
  const recovered = (await d.engine.readNotSent()).find(({ command }) => command.type === "timer.log");
  await d.engine.reviewTimerLog(record.command.id, reviewFields(recovered));
  await d.sync();
  expect(logRequests(f)).toHaveLength(1);
  expect(await rows(f, tracker.databaseId)).toHaveLength(1);
}, 60_000);

it("serves the shared review rules from the browser Timer plugin assets", async () => {
  const f = await fixture();
  const result = await f.browser.get(api + "/assets/review-rules.js");
  expect(result.statusCode).toBe(200);
  expect(result.headers["content-type"]).toMatch(/javascript/);
  const rules = await import("data:text/javascript;base64," + Buffer.from(result.body).toString("base64"));
  expect(rules.validateTimerReview("2026-03-29T01:30", "2026-03-29T03:30", "60")).toEqual({ focusMs: 3_600_000 });
});

it.each(["max", "idle"])(
  "opens the %s prompt on a foreground clock tick with the Timer sheet closed",
  async (kind) => {
    const f = await fixture();
    const tracker = await trackerFixture(f, "stopwatch", { maxHours: 0.1 });
    if (kind === "idle") await f.setPrefs({ idleMinutes: 1 });
    const d = await f.open();
    await readyTracking(d);
    await startTracked(d, tracker);
    await d.sync();
    const window = (kind === "max" ? 6 : 1) * web.MINUTE;
    f.advance(window - 100);
    await d.timer.refresh();
    expect(d.timer.getSnapshot().prompt).toBeUndefined();
    f.advance(100);
    await vi.waitFor(() => expect(d.timer.getSnapshot().prompt).toMatchObject({ kind }), { timeout: 2_000 });
  },
  60_000,
);

it.each(["pause", "resume"])("records a boundary proof when a browser %s satisfies a tracked Timer command", async (route) => {
  const f = await fixture();
  const tracker = await trackerFixture(f);
  const d = await f.open();
  await readyTracking(d);
  await startTracked(d, tracker);
  await d.sync();
  const running = await f.state();
  const initial = route === "pause" ? running : await f.setState(web.pause(running, running.sessionStart + 1_000), running.rev);
  if (route === "resume") await d.sync();
  await d.timer.command("toggle");
  const browser = await f.setState(route === "pause" ? web.pause(initial, initial.sessionStart + 2_000) : web.resume(initial, initial.sessionStart + 2_000), initial.rev);
  await d.sync();
  const request = f.commands.at(-1);
  expect(request).toMatchObject({ route, outcome: { outcome: "conflicted" } });
  expect(await d.replica.read("SELECT target_id, row_revisions FROM sync_command_proofs WHERE id = ?", [request.command.id])).toEqual([
    { target_id: request.outcome.current.id, row_revisions: null },
  ]);
  expect(d.timer.getSnapshot().state).toEqual(browser);
  expect(await d.engine.readNotSent()).toEqual([]);
}, 60_000);
