import { createHash, randomBytes } from "node:crypto";
import { trackerSchema, type TimerTracker } from "../../src/reuse/timer";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { ConnectionClient } from "../../src/connection/client";
import { advance, defaults, initialState, MINUTE, pause, resume, start, stop, timerObservation, type TimerState } from "../../src/plugins/timer/core/clock";
import { canToggleTimer, TimerController } from "../../src/plugins/timer/core/controller";
import { applyTimerFrame, emptyTimer, readTimer, saveTimer } from "../../src/plugins/timer/core/store";
import { planSyncedTimer } from "../../src/plugins/timer/core/synced";
import { historyKey, listKey, readTrackingCache, writeTrackingCache } from "../../src/plugins/timer/tracking/cache";
import { holdLogsForFailedTimerWrites, savedTimerEntry } from "../../src/plugins/timer/tracking/journal";
import { localTimerTime } from "../../src/plugins/timer/tracking/model";
import { TrackingRemote } from "../../src/plugins/timer/tracking/remote";
import type { MobileCommandTarget } from "../../src/reuse/contracts";
import { describeNotSent } from "../../src/sidebar/notSent";
import { indexCatalog } from "../../src/sidebar/model";
import type { WriteTransaction } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { acknowledge, planBatch, readOutbox } from "../../src/sync/outbox";
import { fencePersonal } from "../../src/sync/personal/store";
import type { SyncServices } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const account = { issuer: "https://timer.test", instanceId: "a".repeat(32), userId: "account" };
const partition = { canonicalOrigin: account.issuer, instanceId: account.instanceId, accountId: account.userId };
const tracker = trackerSchema.parse({ id: "project", name: "Project", databaseId: "db", whenProperty: "when", defaultMode: "countdown" });
const context = { session: "session", generation: "generation" };
const epoch = Date.parse("2026-04-04T11:00:00Z");
const at = { elapsedMs: 100, wallMs: epoch, bootId: "boot" };
const support = { stream: true, comments: false, pages: false, timer: true, timerSync: true, timerTracking: true };
const prefs = { ...defaults, durations: { ...defaults.durations, countdown: 1 } };
const running = start({ ...initialState(prefs.durations), mode: "countdown", trackerId: tracker.id }, epoch);
const snapshot = {
  ...emptyTimer,
  enabled: true,
  synced: true,
  state: running,
  server: running,
  prefs,
  sync: { context, prefs, prefsRevision: "signed", clock: timerObservation(epoch, at) },
};
const emptyCatalog = indexCatalog({ spaces: [], shared: [], favorites: [], recents: [], sidebar: undefined });
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
  role = "editor",
  locked = false,
  options: {
    focus?: boolean;
    cached?: boolean;
    cacheTrackers?: TimerTracker[];
    minMinutes?: number;
    review?: boolean;
    mode?: TimerState["mode"];
    maxHours?: number;
    elapsed?: number;
    idleMinutes?: number;
  } = {},
) {
  const localTracker = {
    ...tracker,
    defaultMode: options.mode ?? tracker.defaultMode,
    maxHours: options.maxHours ?? tracker.maxHours,
    minMinutes: options.minMinutes ?? (options.focus ? 0 : tracker.minMinutes),
    ...(options.focus && { defaultMode: "pomodoro" as const, pomodoroLog: "focus" as const }),
  };
  const localPrefs = {
    ...prefs,
    askBeforeSaving: options.review ?? prefs.askBeforeSaving,
    idleMinutes: options.idleMinutes ?? prefs.idleMinutes,
    ...(options.focus && { autoStartFocus: true, durations: { ...prefs.durations, focus: 1, short: 1 } }),
  };
  const state = start({ ...initialState(localPrefs.durations), trackerId: tracker.id, mode: localTracker.defaultMode }, epoch);
  const initial = { ...snapshot, state, server: state, prefs: localPrefs, sync: { ...snapshot.sync, prefs: localPrefs } };
  const clock = { elapsed: options.elapsed ?? (options.focus ? 3.5 * MINUTE : MINUTE) };
  const root = makeTestTempDir("nibloft-timer-tracking-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const replica = await manager.open(partition);
  cleanup.push(() => replica.close());
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES (1, ?, NULL, ?, NULL)", [
      JSON.stringify({ incarnation: context.generation }),
      context.session,
    ]);
    yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", [
      "page:db",
      JSON.stringify({ type: "page", id: "db", workspaceId: "space", kind: "database", role, locked }),
    ]);
    if (options.cached !== false) {
      yield* writeTrackingCache(
        tx,
        context,
        listKey,
        { trackers: options.cacheTrackers ?? [localTracker], databases: [{ id: "db", title: "Work" }] },
        epoch - 1_000,
      );
    }
    yield* writeTrackingCache(tx, context, historyKey(tracker.id), { today: 1, week: 2, entries: [] }, epoch - 1_000);
    yield* saveTimer(tx, initial);
  });
  const capabilities = { ...support };
  const services = {
    digest: async (value: string) => createHash("sha256").update(value).digest(),
    randomBytes,
    now: () => epoch + clock.elapsed,
    transport: { personal: { support: () => capabilities } } as SyncServices["transport"],
  };
  const engine = SyncEngine.open(replica, services);
  const controller = new TimerController(replica, engine, {
    alerts: { scheduleTimerAlert: async () => {}, cancelTimerAlert: async () => {}, completeTimerAlert: async () => true },
    phaseEnded: () => {},
    readClock: () => ({ ...at, elapsedMs: at.elapsedMs + clock.elapsed }),
  });
  cleanup.push(() => controller.dispose());
  const plan = (lineage = context, available = support, deferred = new Set<string>()) =>
    planBatch(
      replica,
      lineage,
      async () => true,
      deferred,
      services,
      async () => undefined,
      1,
      available,
    );
  const ack = async (batch: Awaited<ReturnType<typeof plan>>, conflicted?: TimerState, lineage = context) => {
    const [{ command }] = batch as [Awaited<ReturnType<typeof plan>>[number]];
    const input = command.type === "timer.stop" || command.type === "timer.start" ? command.payload.input : undefined;
    const fields: MobileCommandTarget["fields"] = input
      ? { state: { value: { ...(input.state as object), rev: Number(input.baseRev) + 1 }, revision: "signed" } }
      : { rowId: { value: "row", revision: "signed" } };
    await acknowledge(
      replica,
      batch,
      lineage,
      {
        incarnation: lineage.generation,
        outcomes: [
          conflicted
            ? {
                outcome: "conflicted",
                id: command.id,
                current: { id: "timer", revision: "signed2", fields: { state: { value: conflicted, revision: "signed2" } } },
              }
            : { outcome: "applied", id: command.id, target: { id: command.id, revision: "signed", fields } },
        ],
      },
      new Set(),
      epoch + clock.elapsed,
    );
  };
  const server = { trackers: [localTracker] as TimerTracker[] };
  const fetchTrackers = vi.fn(async () => server.trackers);
  const connection = {
    getSnapshot: () => ({
      accounts: [{ identity: account, state: "online" }],
      profiles: [{ profile: { ...account, descriptor: { operations: { personal: { timerSync: true, timerTracking: true } } } } }],
    }),
    forAccount: () => ({
      request: async (path: string) => ({
        data: path.endsWith("/trackers") ? { trackers: await fetchTrackers() } : { databases: [{ id: "db", title: "Work" }] },
      }),
    }),
  } as unknown as ConnectionClient;
  const remote = new TrackingRemote(replica, connection, account, engine);
  cleanup.push(() => remote.dispose());
  const setRole = (role: string) =>
    replica.write(function* (tx) {
      yield* tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.role', ?) WHERE key = 'page:db'", [role]);
    });
  const outbox = () => replica.readSnapshot((tx) => readOutbox(tx));
  const readClock = () => replica.readSnapshot(readTimer);
  const claims = () => replica.read<{ run_key: string; command_id: string }>("SELECT run_key, command_id FROM timer_log_claims");
  return {
    replica,
    engine,
    controller,
    plan,
    ack,
    initial,
    localTracker,
    clock,
    refresh: remote.refresh,
    remote,
    fetchTrackers,
    server,
    setRole,
    outbox,
    readClock,
    claims,
    capabilities,
  };
}

it("claims once even if a stale phase is re-adopted, then resends the exact log after a lost response", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  const move = await f.plan();
  expect(move[0]?.command.type).toBe("timer.stop");
  await f.ack(move);
  const sent = await f.plan();
  expect(sent[0]?.command.type).toBe("timer.log");
  expect((await f.plan())[0]?.command).toEqual(sent[0]?.command);
  expect(await f.replica.read("SELECT run_key FROM timer_log_claims")).toEqual([{ run_key: epoch + ":project" }]);
  await f.ack(sent);
  await f.replica.write((tx) => saveTimer(tx, snapshot, "controller"));
  await f.controller.refresh();
  await f.ack(await f.plan());
  expect(await f.plan()).toEqual([]);
});

it("holds an already completed entry when the local database grant is viewer", async () => {
  const f = await fixture("viewer");
  await f.controller.setForeground(true);
  const entries = await f.replica.readSnapshot((tx) => readOutbox(tx, false, undefined, true));
  const log = entries.find(({ command }) => command.type === "timer.log");
  expect(log).toMatchObject({ state: "not_sent", wire_command: null });
  expect(await f.engine.canCopyNotSent(log!.id)).toBe(false);
  expect(await f.engine.discardNotSent(log!.id)).toBe(false);
});

it("keeps local logging available for an editor when the database structure is locked", async () => {
  const f = await fixture("editor", true);
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  expect((await f.plan())[0]?.command.type).toBe("timer.log");
});

it("uses the same command after reauthentication and refuses to translate it to another generation", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [sent] = await f.plan();
  expect(sent?.command.type).toBe("timer.log");
  expect((await f.plan({ ...context, session: "new-session" }))[0]?.command).toEqual(sent?.command);
  expect(await f.plan({ session: "new-session", generation: "restored" })).toEqual([]);
  expect(await f.engine.readNotSent()).toContainEqual(expect.objectContaining({ reason: "delivery_unconfirmed_after_reset" }));
});

it("keeps the cache readable offline, fences writes, and hides unsupported data", async () => {
  const f = await fixture();
  let state = "offline";
  let advertised = true;
  const request = vi.fn();
  const connection = {
    getSnapshot: () => ({
      accounts: [{ identity: account, state }],
      profiles: [{ profile: { ...account, descriptor: { operations: { personal: { timerSync: true, timerTracking: advertised } } } } }],
    }),
    forAccount: () => ({ request }),
  } as unknown as ConnectionClient;
  const remote = new TrackingRemote(f.replica, connection, account, f.engine);
  expect(await remote.read(tracker.id)).toMatchObject({
    supported: true,
    online: false,
    list: { fetchedAt: epoch - 1_000, value: { trackers: [tracker] } },
    history: { fetchedAt: epoch - 1_000, value: { today: 1, week: 2 } },
  });
  await expect(remote.remove(tracker.id)).rejects.toMatchObject({ code: "offline" });
  await expect(remote.save(tracker)).rejects.toMatchObject({ code: "offline" });
  await expect(remote.template("study", "space")).rejects.toMatchObject({ code: "offline" });
  await expect(remote.removeEntry(tracker.id, "row")).rejects.toMatchObject({ code: "offline" });
  expect(request).not.toHaveBeenCalled();
  advertised = false;
  state = "online";
  expect(await remote.read(tracker.id)).toEqual({ supported: false, online: true });
});

it("holds an already claimed log when discovery withdraws tracking operations", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  expect(await f.plan(context, { ...support, timerTracking: false })).toEqual([]);
  expect(await f.engine.readNotSent()).toContainEqual(expect.objectContaining({ reason: "timer_unavailable" }));
});

it("waits for the local prerequisite even when the state command is deferred", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  const entries = await f.replica.readSnapshot((tx) => readOutbox(tx));
  const boundary = entries.find(({ command }) => command.type === "timer.stop")!;
  expect(await f.plan(context, support, new Set([boundary.id]))).toEqual([]);
  await f.ack(await f.plan());
  const log = (await f.plan())[0]?.command;
  expect(log?.type).toBe("timer.log");
  expect(log?.dependsOn).toEqual([]);
});

it("holds both computed focus rounds if another client stopped the Timer before the boundary", async () => {
  // Adapted from the independent reviewer's offline phantom-round probe.
  const f = await fixture("editor", false, { focus: true });
  await f.controller.setForeground(true);
  const claims = await f.replica.read<{ run_key: string }>("SELECT run_key FROM timer_log_claims ORDER BY run_key");
  expect(claims.map(({ run_key }) => run_key)).toEqual([epoch + ":project:focus:1", epoch + ":project:focus:2"]);
  const boundary = await f.plan();
  expect(boundary[0]?.command.type).toBe("timer.start");
  const idle = { ...initialState(f.initial.prefs.durations), rev: 1, updatedAt: epoch + 30_000 };
  await acknowledge(
    f.replica,
    boundary,
    context,
    {
      incarnation: context.generation,
      outcomes: [
        {
          outcome: "conflicted",
          id: boundary[0]!.command.id,
          current: { id: "timer", revision: "signed", fields: { state: { value: idle, revision: "signed2" } } },
        },
      ],
    },
    new Set(),
    epoch + 3.5 * MINUTE,
  );
  expect(await f.plan()).toEqual([]);
  expect((await f.engine.readNotSent()).filter(({ command }) => command.type === "timer.log").map(({ reason }) => reason)).toEqual([
    "dependency_failed",
    "dependency_failed",
  ]);
});

it("refuses a manual retry if the original log delivery is unconfirmed", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [dispatched] = await f.plan();
  expect(dispatched?.command.type).toBe("timer.log");
  const id = dispatched!.entry.id;
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'validation' WHERE id = ?", [id]);
  });
  await expect(f.engine.resubmitNotSent(id)).rejects.toThrow("The original delivery could not be confirmed.");
  expect((await f.engine.readNotSent()).find(({ command }) => command.id === id)).toMatchObject({ reason: "validation" });
});

it("reads cached trackers and history only in their original session and generation", async () => {
  const f = await fixture();
  const read = (lineage: typeof context, key: string) => f.replica.readSnapshot((tx) => readTrackingCache(tx, lineage, key));
  for (const key of [listKey, historyKey(tracker.id)]) {
    expect(await read(context, key)).toBeDefined();
    expect(await read({ ...context, session: "new-session" }, key)).toBeUndefined();
    expect(await read({ ...context, generation: "restored" }, key)).toBeUndefined();
  }
});

it("erases previously fetched tracker data and history on a personal sync fence", async () => {
  const f = await fixture();
  expect(await f.replica.read("SELECT key FROM timer_tracking_cache")).toHaveLength(2);
  await f.replica.write(fencePersonal);
  expect(await f.replica.read("SELECT key FROM timer_tracking_cache")).toEqual([]);
});

it.each([false, true])("reconciles an unsent cache hold after fetching trackers and preserves review (review: %s)", async (review) => {
  const f = await fixture("editor", false, { cached: false, review });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [log] = await f.engine.readNotSent();
  expect(log).toMatchObject({ command: { type: "timer.log" }, reason: "timer_tracker_needs_refresh" });
  const wake = vi.spyOn(f.engine, "sync").mockResolvedValue({ phase: "idle" });
  await f.refresh();
  if (review) {
    expect(await f.engine.readNotSent()).toMatchObject([{ reason: "timer_log_review", command: { id: log!.command.id } }]);
    expect(wake).not.toHaveBeenCalled();
  } else {
    expect((await f.plan())[0]?.command).toMatchObject({ id: log!.command.id, payload: { input: { runKey: epoch + ":project", databaseId: "db" } } });
    expect(wake).toHaveBeenCalledTimes(1);
  }
});

it("publishes the browser's too-short notice without claiming or queueing a log", async () => {
  const f = await fixture("editor", false, { minMinutes: 2 });
  await f.controller.setForeground(true);
  expect(f.controller.getSnapshot().shortLog).toBe(epoch + ":project");
  expect(await f.replica.read("SELECT run_key FROM timer_log_claims")).toEqual([]);
  expect((await f.replica.readSnapshot((tx) => readOutbox(tx))).map(({ command }) => command.type)).toEqual(["timer.stop"]);
});

it("retains the saved phase toggle rule on servers without tracking", () => {
  const before = { ...running, mode: "pomodoro" as const };
  const optimistic = { ...snapshot, server: before, state: { ...before, phase: "short" as const }, pending: ["state-command"] };
  expect(canToggleTimer(optimistic, false)).toBe(false);
  expect(canToggleTimer(optimistic, true)).toBe(true);
});

it("RECHECK A restores the opportunity to log when a browser pause and resume moves the countdown end", async () => {
  const f = await fixture("editor", false, { elapsed: 1.25 * MINUTE });
  await f.controller.setForeground(true);
  expect((await f.outbox()).map(({ command }) => command.type)).toEqual(["timer.stop", "timer.log"]);

  const paused = { ...pause(f.initial.state, epoch + 20_000), rev: 1 };
  const resumed = { ...resume(paused, epoch + 40_000), rev: 2 };
  await f.ack(await f.plan(), resumed);
  expect((await f.readClock()).state.status).toBe("running");
  const [held] = (await f.engine.readNotSent()).filter(({ command }) => command.type === "timer.log");
  expect(held?.reason).toBe("dependency_failed");
  expect(describeNotSent(held!, emptyCatalog, (key) => key)).toMatchObject({ canRetry: false, message: "mobileTracker.logBoundaryUnconfirmed" });
  expect(await f.claims()).toEqual([]);

  f.clock.elapsed = 1.5 * MINUTE;
  await f.controller.refresh();
  const corrected = await f.plan();
  expect(corrected[0]?.command).toMatchObject({ type: "timer.stop", payload: { input: { state: { updatedAt: epoch + 80_000 } } } });
  await f.ack(corrected);
  const batch = await f.plan();
  expect(batch.map(({ command }) => command)).toEqual([
    expect.objectContaining({
      type: "timer.log",
      payload: expect.objectContaining({
        input: expect.objectContaining({
          runKey: epoch + ":project",
          start: localTimerTime(epoch),
          now: localTimerTime(epoch + 80_000),
          end: localTimerTime(epoch + 2 * MINUTE),
          focusMs: MINUTE,
        }),
      }),
    }),
  ]);
  await f.ack(batch);
  expect(await f.plan()).toEqual([]);
  expect(await f.claims()).toEqual([{ run_key: epoch + ":project", command_id: batch[0]!.command.id }]);
});

it("RECHECK B keeps completed and manually stopped focus rounds until the tracker shape is known", async () => {
  const f = await fixture("editor", false, { focus: true, cached: false, elapsed: 2.5 * MINUTE });
  await f.controller.setForeground(true); // the full first focus and half of focus two
  await f.controller.command("stop");
  await f.ack(await f.plan());
  await f.ack(await f.plan());
  expect(await f.plan()).toEqual([]);
  expect(await f.claims()).toEqual([]);
  const raw = (await f.engine.readNotSent()).filter(({ command }) => command.type === "timer.log");
  expect(raw.map(({ reason, timerLog }) => [reason, timerLog?.candidate?.state.round, timerLog?.candidate?.kind])).toEqual([
    ["timer_tracker_needs_refresh", 1, "focus"],
    ["timer_tracker_needs_refresh", 2, "stop"],
  ]);
  vi.spyOn(f.engine, "sync").mockResolvedValue({ phase: "idle" });
  await f.refresh();
  for (const [index, duration] of [MINUTE, MINUTE / 2].entries()) {
    const batch = await f.plan();
    expect(batch[0]?.command).toMatchObject({
      type: "timer.log",
      id: raw[index]?.command.id,
      payload: { input: { runKey: epoch + ":project:focus:" + (index + 1), focusMs: duration, databaseId: "db" } },
    });
    await f.ack(batch);
  }
  expect(await f.plan()).toEqual([]);
});

it("RECHECK C holds a long stopwatch entry for review after the tracker cache returns", async () => {
  const f = await fixture("editor", false, { mode: "stopwatch", cached: false, maxHours: 1, elapsed: 180 * MINUTE });
  await f.controller.setForeground(true);
  await f.controller.command("stop");
  await f.ack(await f.plan());
  expect((await f.engine.readNotSent())[0]).toMatchObject({ reason: "timer_tracker_needs_refresh" });
  await f.refresh();
  expect(await f.plan()).toEqual([]);
  const [log] = await f.engine.readNotSent();
  expect(log).toMatchObject({ reason: "timer_log_review", timerLog: { trackerName: "Project", review: true } });
  const shown = describeNotSent(log!, emptyCatalog, (key, values) => String((values && Object.values(values)[0]) || key));
  expect(shown).toMatchObject({ title: "Project", canRetry: true });
  for (const part of [localTimerTime(epoch).replace("T", " "), localTimerTime(epoch + 180 * MINUTE).replace("T", " "), "180"]) {
    expect(shown.intent).toContain(part);
    expect(shown.copyText).toContain(part);
  }
  await f.setRole("viewer");
  await expect(f.engine.resubmitNotSent(log!.command.id)).rejects.toThrow("no_permission");
  expect(await f.plan()).toEqual([]);
  await f.setRole("editor");
  await f.engine.resubmitNotSent(log!.command.id);
  expect((await f.plan())[0]?.command.id).toBe(log!.command.id);
});

it.each(["send", "discard"] as const)("RECHECK D allows explicit %s of a known-unsent log after a restore", async (action) => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const restored = { ...context, generation: "restored" };
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET watermark = ?", [JSON.stringify({ incarnation: restored.generation })]);
  });
  expect(await f.plan(restored)).toEqual([]);
  const [held] = await f.engine.readNotSent();
  expect(held).toMatchObject({ reason: "timer_log_generation_changed" });
  const id = held!.command.id;
  expect(describeNotSent(held!, emptyCatalog, (key) => key).canRetry).toBe(true);
  if (action === "discard") {
    expect(await f.engine.discardNotSent(id)).toBe(true);
    expect(await f.claims()).toEqual([]);
    return;
  }
  await expect(f.engine.resubmitNotSent(id)).rejects.toThrow("timer_tracker_needs_refresh");
  await f.refresh();
  expect(await f.plan(restored)).toEqual([]);
  await f.engine.resubmitNotSent(id);
  expect(await f.replica.read("SELECT generation, command_id FROM timer_log_claims")).toEqual([{ generation: restored.generation, command_id: id }]);
  const batch = await f.plan(restored);
  expect(batch[0]?.command).toEqual(held!.command);
  expect(batch[0]?.entry.effect.timer?.log).not.toHaveProperty("prerequisite");
  await f.ack(batch, undefined, restored);
  expect(await f.plan(restored)).toEqual([]);
});

it("rechecks tracker access if the grant changes between planning a start and its journal write", async () => {
  const f = await fixture("editor", false, { elapsed: 0 });
  const idle = initialState(f.initial.prefs.durations);
  await f.replica.write((tx) => saveTimer(tx, { ...f.initial, state: idle, server: idle }));
  await f.controller.setForeground(true);
  const enqueue = f.engine.enqueueTimer.bind(f.engine);
  vi.spyOn(f.engine, "enqueueTimer").mockImplementationOnce(async (...args) => {
    await f.setRole("viewer");
    return enqueue(...args);
  });
  await expect(f.controller.command({ startTracker: { id: f.localTracker.id, fields: {}, comment: "" } })).rejects.toThrow("Tracker unavailable for starting");
  expect(await f.outbox()).toEqual([]);
});

it("claims received completions only if the server actually reached the same boundary", async () => {
  const f = await fixture("editor", false, { focus: true, elapsed: 0 });
  const claim = vi.fn(function* (tx: WriteTransaction) {
    yield* tx.all("SELECT 1");
    return undefined;
  });
  const { state, prefs } = f.initial;
  const next = advance(state, epoch + MINUTE, prefs).state;
  const apply = (server: TimerState) =>
    f.replica.write((tx) =>
      applyTimerFrame(
        tx,
        {
          kind: "timer",
          id: "timer",
          pageId: null,
          fingerprint: "frame",
          target: { id: "timer", revision: "signed2", fields: { prefs: { value: prefs, revision: "signed2" } } },
          value: { state: server, prefs },
        },
        context,
        timerObservation(epoch + MINUTE, at),
        claim,
      ),
    );
  await apply({ ...stop(state, epoch + MINUTE + 1), rev: 1 });
  expect(claim).not.toHaveBeenCalled();
  await f.replica.write((tx) => saveTimer(tx, f.initial));
  await apply({ ...next, updatedAt: epoch + MINUTE + 2000, phaseStartedAt: epoch + MINUTE + 2000, rev: 1 });
  expect(claim).not.toHaveBeenCalled();
  await f.replica.write((tx) => saveTimer(tx, f.initial));
  await apply({ ...next, trackerId: "another-tracker", rev: 1 });
  expect(claim).not.toHaveBeenCalled();
  await f.replica.write((tx) => saveTimer(tx, f.initial));
  await apply({ ...next, rev: 1 });
  expect(claim).toHaveBeenCalledTimes(1);
});

const trackerLogs = (entries: Awaited<ReturnType<SyncEngine["readNotSent"]>>) => entries.filter(({ command }) => command.type === "timer.log");
const restoredContext = { ...context, generation: "restored" };
function changeGeneration(tx: WriteTransaction) {
  return tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET watermark = ?", [JSON.stringify({ incarnation: restoredContext.generation })]);
}

it.each([
  ["R2-1", "countdown"],
  ["R2-1b", "stopwatch"],
] as const)("%s resolves an accepted %s whose tracker was absent from the cached list", async (_, mode) => {
  const f = await fixture("editor", false, { cacheTrackers: [], mode, minMinutes: 0, elapsed: mode === "countdown" ? MINUTE : 30_000 });
  await f.controller.setForeground(true);
  if (mode === "stopwatch") await f.controller.command("stop");
  await f.ack(await f.plan());
  const [held] = trackerLogs(await f.engine.readNotSent());
  expect(held?.reason).toBe("timer_tracker_needs_refresh");
  expect(describeNotSent(held!, emptyCatalog, (key) => key)).toMatchObject({
    title: "mobileTimer.timer",
    message: "mobileTracker.logRefresh",
    canRetry: false,
  });
  vi.spyOn(f.engine, "sync").mockResolvedValue({ phase: "idle" });
  await f.refresh();
  const id = held!.command.id;
  expect(await f.claims()).toEqual([{ run_key: epoch + ":project", command_id: id }]);
  const batch = await f.plan();
  expect(batch[0]?.command).toMatchObject({ type: "timer.log", id, payload: { input: { runKey: epoch + ":project" } } });
  await f.ack(batch);
  await f.refresh();
  expect(await f.plan()).toEqual([]);
});

it("revisits an unresolved entry already marked deleted and shows its tracker name when found", async () => {
  const f = await fixture("editor", false, { cacheTrackers: [], review: true });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  f.server.trackers = [];
  await f.refresh();
  const [missing] = trackerLogs(await f.engine.readNotSent());
  expect(missing?.reason).toBe("target_deleted");
  f.server.trackers = [f.localTracker];
  await f.refresh();
  const [held] = trackerLogs(await f.engine.readNotSent());
  expect(held).toMatchObject({ reason: "timer_log_review", command: { id: missing!.command.id } });
  expect(describeNotSent(held!, emptyCatalog, (key) => key)).toMatchObject({ title: "Project", canRetry: true });
  expect(await f.plan()).toEqual([]);
});

it("only confirms a missing tracker from a fetch started after the observation (R2-7)", async () => {
  const f = await fixture("editor", false, { cacheTrackers: [] });
  const oldResult = Promise.withResolvers<TimerTracker[]>();
  const freshResult = Promise.withResolvers<TimerTracker[]>();
  f.fetchTrackers.mockReturnValueOnce(oldResult.promise).mockReturnValueOnce(freshResult.promise);
  const oldRefresh = f.refresh();
  await vi.waitFor(() => expect(f.fetchTrackers).toHaveBeenCalledTimes(1));
  cleanup.push(f.remote.watchPendingLogs());
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  f.server.trackers = [];
  oldResult.resolve([]);
  await oldRefresh;
  await vi.waitFor(() => expect(f.fetchTrackers).toHaveBeenCalledTimes(2));
  const [stillUnknown] = trackerLogs(await f.engine.readNotSent());
  expect(stillUnknown?.reason).toBe("timer_tracker_needs_refresh");
  freshResult.resolve([]);
  for (let i = 0; i < 2; i++) {
    await f.refresh();
    const [gone] = trackerLogs(await f.engine.readNotSent());
    expect(gone).toMatchObject({ reason: "target_deleted", timerLog: { candidate: expect.anything() } });
    expect(describeNotSent(gone!, emptyCatalog, (key) => key)).toMatchObject({
      intent: expect.any(String),
      message: "mobileTracker.logDeleted",
      canRetry: false,
    });
    expect(await f.plan()).toEqual([]);
    expect(await f.claims()).toEqual([]);
  }
});

it("R2-4 logs an accepted end again after restore rewinds to the same running session", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const first = await f.plan();
  await f.ack(first);
  await f.replica.write(function* (tx) {
    yield* changeGeneration(tx);
    yield* writeTrackingCache(tx, restoredContext, listKey, { trackers: [f.localTracker], databases: [{ id: "db", title: "Work" }] }, epoch);
    yield* saveTimer(tx, { ...f.initial, sync: { ...f.initial.sync, context: restoredContext } });
  });
  await f.controller.refresh();
  const boundary = await f.plan(restoredContext);
  expect(boundary[0]?.command.type).toBe("timer.stop");
  await f.ack(boundary, undefined, restoredContext);
  const batch = await f.plan(restoredContext);
  expect(batch[0]?.command).toMatchObject({ type: "timer.log", payload: { input: { runKey: epoch + ":project" } } });
  expect(batch[0]?.command.id).not.toBe(first[0]?.command.id);
  const [claim] = await f.replica.read("SELECT generation, command_id FROM timer_log_claims");
  expect(claim).toEqual({ generation: restoredContext.generation, command_id: batch[0]?.command.id });
  await f.ack(batch, undefined, restoredContext);
  expect(await f.plan(restoredContext)).toEqual([]);
});

it("R2-11 resolves a restored observation and holds it for explicit review", async () => {
  const f = await fixture("editor", false, { cached: false });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  await f.replica.write(changeGeneration);
  await f.refresh(); // still recorded as an ordinary stale-cache hold from the previous generation
  const [old] = trackerLogs(await f.engine.readNotSent());
  expect(old).toMatchObject({ reason: "timer_tracker_needs_refresh", timerLog: { candidate: expect.anything() } });
  expect(await f.claims()).toEqual([]);
  expect(await f.plan(restoredContext)).toEqual([]);
  const [held] = trackerLogs(await f.engine.readNotSent());
  expect(held).toMatchObject({ reason: "timer_log_generation_changed", timerLog: { candidate: expect.anything() } });
  expect(describeNotSent(held!, emptyCatalog, (key) => key).canRetry).toBe(false);
  await expect(f.engine.resubmitNotSent(held!.command.id)).rejects.toThrow("This Timer entry cannot be retried.");
  const wake = vi.spyOn(f.engine, "sync").mockResolvedValue({ phase: "idle" });
  await f.refresh();
  const [resolved] = trackerLogs(await f.engine.readNotSent());
  expect(resolved).toMatchObject({ reason: "timer_log_generation_changed", timerLog: { trackerName: "Project" } });
  expect(resolved!.timerLog).not.toHaveProperty("candidate");
  expect(wake).not.toHaveBeenCalled();
  expect(await f.plan(restoredContext)).toEqual([]);
  expect(describeNotSent(resolved!, emptyCatalog, (key) => key).canRetry).toBe(true);
  await f.engine.resubmitNotSent(held!.command.id);
  expect((await f.plan(restoredContext))[0]?.command).toMatchObject({ id: held!.command.id, payload: { input: { runKey: epoch + ":project" } } });
});

it("cannot replace a current claim by resolving an older restored observation", async () => {
  const f = await fixture("editor", false, { cached: false });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  await f.replica.write(changeGeneration);
  expect(await f.plan(restoredContext)).toEqual([]);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "timer_log_generation_changed" }]);
  await f.replica.write(function* (tx) {
    yield* writeTrackingCache(tx, restoredContext, listKey, { trackers: [f.localTracker], databases: [{ id: "db", title: "Work" }] }, epoch);
    yield* saveTimer(tx, { ...f.initial, sync: { ...f.initial.sync, context: restoredContext } });
  });
  await f.controller.refresh();
  await f.ack(await f.plan(restoredContext), undefined, restoredContext);
  const [current] = await f.claims();
  expect(current).toMatchObject({ run_key: epoch + ":project" });
  await f.refresh();
  expect(await f.claims()).toEqual([current]);
  const batch = await f.plan(restoredContext);
  expect(batch[0]?.command).toMatchObject({ type: "timer.log", id: current!.command_id });
  await f.ack(batch, undefined, restoredContext);
  expect(await f.plan(restoredContext)).toEqual([]);
});

it("keeps the claim when a possibly delivered log shares a refused prerequisite", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  const boundary = await f.plan();
  await f.ack(boundary);
  const [sent] = await f.plan();
  expect(sent!.command.type).toBe("timer.log");
  await f.replica.write(changeGeneration);
  expect(await f.plan(restoredContext)).toEqual([]);
  await f.replica.write((tx) => holdLogsForFailedTimerWrites(tx, [boundary[0]!.entry.id]));
  expect(await f.claims()).toEqual([{ run_key: epoch + ":project", command_id: sent!.command.id }]);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "delivery_unconfirmed_after_reset" }]);
});

it("releases a claim when the batch planner finds a locally failed prerequisite", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  const [boundary] = await f.outbox();
  expect(boundary!.command.type).toBe("timer.stop");
  await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'expired' WHERE id = ?", [boundary!.id]));
  expect(await f.plan()).toEqual([]);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "dependency_failed" }]);
  expect(await f.claims()).toEqual([]);
});

it("replans when a Timer log changes before the send transaction", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const write = f.replica.write.bind(f.replica);
  vi.spyOn(f.replica, "write").mockImplementationOnce(async (recordPlan) => {
    await write((tx) =>
      tx.run(
        { table: "sync_outbox" },
        "UPDATE sync_outbox SET command = json_set(command, '$.payload.input.comment', 'Updated') WHERE json_extract(command, '$.type') = 'timer.log'",
      ),
    );
    return write(recordPlan);
  });
  expect((await f.plan())[0]?.command).toMatchObject({ type: "timer.log", payload: { input: { comment: "Updated" } } });
});

it("keeps an unresolved Timer observation off the wire even if its journal state is queued", async () => {
  const f = await fixture("editor", false, { cached: false });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [held] = trackerLogs(await f.engine.readNotSent());
  await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'queued', reason = NULL WHERE id = ?", [held!.command.id]));
  expect(await f.plan()).toEqual([]);
  expect((await f.outbox()).find(({ id }) => id === held!.command.id)?.wire_command).toBeNull();
});

it("requires the draft to still own its run claim before review (E1)", async () => {
  const f = await fixture("editor", false, { review: true });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [record] = trackerLogs(await f.engine.readNotSent());
  expect(record?.reason).toBe("timer_log_review");
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "timer_log_claims" }, "UPDATE timer_log_claims SET command_id = 'another-draft'");
  });
  await expect(f.engine.reviewTimerLog(record!.command.id)).rejects.toThrow("no longer available for review");
  expect(await f.plan()).toEqual([]);
});

it("refuses a review after an editable tracker is retargeted to a different database (E4)", async () => {
  const f = await fixture("editor", false, { review: true });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [record] = trackerLogs(await f.engine.readNotSent());
  expect(record?.reason).toBe("timer_log_review");
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", [
      "page:other", JSON.stringify({ type: "page", id: "other", workspaceId: "space", kind: "database", role: "editor" }),
    ]);
    yield* writeTrackingCache(tx, context, listKey, {
      trackers: [{ ...f.localTracker, databaseId: "other" }], databases: [{ id: "other", title: "Other" }],
    }, epoch);
  });
  await expect(f.engine.reviewTimerLog(record!.command.id)).rejects.toThrow("definition_edited");
  expect(await f.plan()).toEqual([]);
});

it.each([false, true])("retries a known refusal with the right command ID and retry flag (edited: %s, E3/E8)", async (edited) => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const batch = await f.plan();
  const first = batch[0]!;
  if (first.command.type !== "timer.log") throw new Error("Expected a Timer log");
  await acknowledge(f.replica, batch, context, {
    incarnation: context.generation,
    outcomes: [{ outcome: "refused", id: first.command.id, reason: "validation", message: "Invalid entry" }],
  }, new Set(), epoch + MINUTE);
  const { start, end, focusMs, fields } = first.command.payload.input as { start: string; end: string; focusMs: number; fields: Record<string, string> };
  await f.engine.reviewTimerLog(first.entry.id, edited ? { start, end, minutes: String(focusMs / MINUTE), fields, comment: "Revised" } : undefined);
  const [retry] = await f.plan();
  expect(retry?.command.type).toBe("timer.log");
  if (edited) {
    expect(retry?.command.id).not.toBe(first.command.id);
    expect(retry?.entry.effect.timer?.log?.retry).toBeUndefined();
  } else {
    expect(retry?.command).toEqual(first.command);
    expect(retry?.entry.effect.timer?.log?.retry).toBe(true);
  }
  expect(await f.claims()).toEqual([{ run_key: epoch + ":project", command_id: first.entry.id }]);
});

it("preserves range review after accepting the maximum and requires edited values (J3/E9)", async () => {
  const f = await fixture("editor", false, { mode: "stopwatch", maxHours: 0.01, elapsed: 10_000 });
  const state = { ...f.initial.state, phaseElapsed: 2 * MINUTE };
  // Model a wall-clock range made shorter than the elapsed stopwatch time by a clock change.
  await f.replica.write((tx) => saveTimer(tx, { ...f.initial, state, server: state }, "controller"));
  await f.controller.setForeground(true);
  const { prompt } = f.controller.getSnapshot();
  expect(prompt?.kind).toBe("max");
  await f.controller.resolvePrompt(prompt!, "keep");
  await f.controller.command("stop");
  await f.ack(await f.plan());
  const [record] = trackerLogs(await f.engine.readNotSent());
  expect(record?.reason).toBe("timer_log_range");
  await expect(f.engine.reviewTimerLog(record!.command.id)).rejects.toThrow("requires review");
  expect(await f.plan()).toEqual([]);
});

it("preserves the claim when its missing prerequisite and the log have both expired (O1)", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.controller.setForeground(false);
  const [boundary] = await f.plan();
  expect(boundary?.command.type).toBe("timer.stop");
  const before = await f.claims();
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [boundary!.entry.id]);
  });
  f.clock.elapsed += 31 * 24 * 60 * MINUTE;
  expect(await f.plan()).toEqual([]);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "timer_log_expired" }]);
  expect(await f.claims()).toEqual(before);
});

it("keeps a sent, expired Timer log unconfirmed across a server restore (O6)", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const batch = await f.plan();
  const [sent] = batch;
  expect(sent?.command.type).toBe("timer.log");
  await acknowledge(f.replica, batch, context, {
    incarnation: context.generation,
    outcomes: [{ outcome: "refused", id: sent!.command.id, reason: "expired", message: "Expired command" }],
  }, new Set(), epoch + MINUTE);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "timer_log_expired" }]);
  await f.replica.write(changeGeneration);
  expect(await f.plan(restoredContext)).toEqual([]);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "delivery_unconfirmed_after_reset" }]);
  await expect(f.engine.reviewTimerLog(sent!.entry.id)).rejects.toThrow("original delivery could not be confirmed");
});

it("keeps an expired observation expired after the tracker cache comes back (J4)", async () => {
  const f = await fixture("editor", false, { cached: false });
  await f.controller.setForeground(true);
  await f.controller.setForeground(false);
  const batch = await f.plan();
  expect(batch[0]?.command.type).toBe("timer.stop");
  await acknowledge(f.replica, batch, context, {
    incarnation: context.generation,
    outcomes: [{ outcome: "refused", id: batch[0]!.command.id, reason: "expired", message: "Expired command" }],
  }, new Set(), epoch + MINUTE);
  expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "timer_log_expired", timerLog: { candidate: expect.anything() } }]);
  await f.refresh();
  const [record] = trackerLogs(await f.engine.readNotSent());
  expect(record?.reason).toBe("timer_log_expired");
  expect(record?.timerLog?.candidate).toBeUndefined();
  expect(await f.plan()).toEqual([]);
});

it.each(["tracking unavailable", "capability withdrawn", "refused boundary"])(
  "releases an independent prompt-held log for explicit review after %s (J2/P6/P9/P10)",
  async (change) => {
    const f = await fixture("editor", false, { maxHours: 0.01 });
    await f.controller.setForeground(true);
    await f.controller.setForeground(false);
    const [log] = (await f.outbox()).filter(({ command }) => command.type === "timer.log");
    const prompt = f.controller.getSnapshot().prompt;
    expect(log?.effect.timer?.log?.promptSession).toBe(prompt?.session);
    expect(prompt?.kind).toBe("max");
    expect(trackerLogs(await f.engine.readNotSent())).toEqual([]);
    const batch = await f.plan();
    if (change === "refused boundary") {
      // This held observation already has an independent, confirmed boundary.
      await f.replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.timer.log.prerequisite') WHERE id = ?", [log!.id]);
      });
      await f.ack(batch, { ...initialState(f.initial.prefs.durations), rev: 1, updatedAt: epoch + 10_000 });
    } else {
      await f.ack(batch);
      if (change === "capability withdrawn") await f.controller.setEnabled(false);
      else {
        f.capabilities.timerTracking = false;
        await f.controller.setForeground(true);
      }
    }
    await f.controller.refresh();
    expect(f.controller.getSnapshot().prompt).toBeUndefined();
    expect(trackerLogs(await f.engine.readNotSent())).toMatchObject([{ reason: "timer_log_review", timerLog: { review: true } }]);
    expect(await f.plan()).toEqual([]);
    expect(await f.claims()).toEqual([{ run_key: epoch + ":project", command_id: log!.id }]);
  },
);

it("discards at the chosen time without completing a now-due boundary (P4)", () => {
  const prompt = { kind: "max", session: epoch, at: epoch + 30_000, duration: 30_000 } as const;
  const now = epoch + 2 * MINUTE;
  const plan = planSyncedTimer({ ...snapshot, prompt }, now, { prompt, choice: "discard" }, { tracker, editable: true });
  expect(plan?.logs).toEqual([]);
  expect(plan?.next.completions).toEqual([]);
  expect(plan?.next.state).toMatchObject({ status: "idle", updatedAt: now });
});

it("uses recent in-memory activity within the write interval and evaluates a due idle prompt before recording a touch (P7)", async () => {
  const f = await fixture("editor", false, { mode: "stopwatch", idleMinutes: 1, elapsed: 0 });
  await f.controller.setForeground(true);
  f.clock.elapsed = 45_000;
  f.controller.noteActivity();
  await f.controller.refresh();
  expect((await f.readClock()).activity?.at).toBe(epoch + 45_000);
  f.clock.elapsed = 55_000;
  f.controller.noteActivity();
  await f.controller.refresh();
  expect((await f.readClock()).activity?.at).toBe(epoch + 45_000);
  f.clock.elapsed = 107_000;
  await f.controller.refresh();
  expect(f.controller.getSnapshot().prompt).toBeUndefined();
  f.clock.elapsed = 115_000;
  f.controller.noteActivity();
  await f.controller.refresh();
  expect(f.controller.getSnapshot().prompt).toEqual({ kind: "idle", session: epoch, at: epoch + 55_000 });
});

it("rechecks a saved-entry notice on server restore and keeps the review draft (N7)", async () => {
  const f = await fixture("editor", false, { review: true });
  await f.controller.setForeground(true);
  await f.ack(await f.plan());
  const [held] = trackerLogs(await f.engine.readNotSent());
  if (held?.command.type !== "timer.log") throw new Error("Missing Timer review");
  const { start, end, focusMs, fields } = held.command.payload.input as { start: string; end: string; focusMs: number; fields: Record<string, string> };
  await f.engine.reviewTimerLog(held.command.id, { start, end, minutes: String(focusMs / MINUTE), fields, comment: "Retain this review" });
  const batch = await f.plan();
  const [sent] = batch;
  expect(sent?.command.type).toBe("timer.log");
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  await acknowledge(f.replica, batch, context, {
    incarnation: context.generation,
    outcomes: [{
      outcome: "applied", id: sent!.command.id, target: { id: sent!.command.id, revision, fields: {
        rowId: { value: "old-row", revision },
        databaseId: { value: "db", revision },
        reused: { value: true, revision },
      } },
    }],
  }, new Set(), epoch + MINUTE);
  const [notice] = trackerLogs(await f.engine.readNotSent());
  expect(savedTimerEntry(notice!)).toEqual({ databaseId: "db", rowId: "old-row" });
  await f.replica.write(changeGeneration);
  expect(await f.plan(restoredContext)).toEqual([]);
  const [restored] = trackerLogs(await f.engine.readNotSent());
  expect(restored).toMatchObject({
    reason: "timer_log_generation_changed",
    command: { payload: { input: { comment: "Retain this review" } } },
  });
  expect(savedTimerEntry(restored!)).toBeUndefined();
});
