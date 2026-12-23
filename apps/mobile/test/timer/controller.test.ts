import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { ConnectionClient } from "../../src/connection/client";
import { scopeTimerAlerts } from "../../src/plugins/timer/core/alerts";
import { defaults, initialState, MINUTE, nextClockUpdate, pause, phaseAlert, skip, start, type TimerState } from "../../src/plugins/timer/core/clock";
import { TimerController } from "../../src/plugins/timer/core/controller";
import { refreshAccountTimer } from "../../src/plugins/timer/core/remote";
import { discardTimerTail, emptyTimer, readTimer, receiveTimerOutcome, saveTimer, type TimerSnapshot } from "../../src/plugins/timer/core/store";
import { readTimerState } from "../../src/plugins/timer/core/wire";
import { ReplicaManager } from "../../src/storage/manager";
import type { SyncEngine } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const now = Date.parse("2026-03-29T00:55:00Z");
const connectionIdentity = { issuer: "https://timer.example", instanceId: "a".repeat(32), userId: "account" };
const initial = initialState({ ...defaults.durations, focus: 1, short: 1 });
const running = start(initial, now);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.useRealTimers();
});

async function fixture(state: TimerState | null = initial, patch: Partial<TimerSnapshot> = {}) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-timer-guards-"));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  cleanup.push(() => removeTestTempDir(root));
  const replica = await manager.open({
    canonicalOrigin: connectionIdentity.issuer,
    instanceId: connectionIdentity.instanceId,
    accountId: connectionIdentity.userId,
  });
  cleanup.push(() => replica.close());
  const seed = { ...emptyTimer, enabled: true, state: state ?? initial, server: state, ...patch };
  const save = (value: TimerSnapshot) => replica.write((tx) => saveTimer(tx, value, "controller"));
  const get = () => replica.readSnapshot(readTimer);
  await save(seed);
  let time = now;
  const setTime = (at: number) => {
    time = at;
  };
  const alerts = {
    scheduleTimerAlert: vi.fn(async (_value: ReturnType<typeof phaseAlert>) => {}),
    cancelTimerAlert: vi.fn(async (_id: string) => {}),
    completeTimerAlert: vi.fn(async () => true),
  };
  const phaseEnded = vi.fn();
  let sequence = 0;
  let beforeEnqueue: (() => Promise<unknown>) | undefined;
  const enqueue = vi.fn<SyncEngine["enqueue"]>(async (_draft, _effect, _context, project) => {
    const id = "command-" + ++sequence;
    await beforeEnqueue?.();
    await replica.write((tx) => project!(tx, id));
    return id;
  });
  const controller = new TimerController(replica, { enqueue }, { alerts, now: () => time, phaseEnded });
  cleanup.push(() => controller.dispose());
  return {
    replica,
    controller,
    save,
    get,
    setTime,
    enqueue,
    beforeEnqueue: (callback: () => Promise<unknown>) => {
      beforeEnqueue = callback;
    },
    alerts,
    phaseEnded,
    seed,
  };
}

it("keeps an optimistic state when a concurrent GET runs with its original server observation", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  await f.controller.command("toggle");
  await f.controller.acceptRemote({ ...initial, rev: 12, mode: "stopwatch" }, initial);
  expect(await f.get()).toMatchObject({ server: initial, state: { rev: 1, mode: "pomodoro", status: "running" }, pending: ["command-1"] });
});

it("keeps a local pause and mode choice on a read of the same revision and write ID", async () => {
  const server = { ...initial, rev: 2, writeId: "stop-for-pause" };
  const kept = { ...pause(running, now + 1000), rev: 2, writeId: server.writeId, mode: "countdown" } as const;
  const f = await fixture(server, { state: kept });
  await f.controller.setForeground(true);
  await f.controller.acceptRemote(server, server);
  expect((await f.get()).state).toEqual(kept);
});

it("ignores commands in the background and before the first server observation", async () => {
  const f = await fixture(null);
  await f.controller.command({ mode: "stopwatch" });
  expect((await f.get()).state.mode).toBe("pomodoro");
  await f.controller.setForeground(true);
  await f.controller.command({ mode: "stopwatch" });
  await f.controller.command("toggle");
  expect((await f.get()).state.mode).toBe("pomodoro");
  await f.controller.acceptRemote(initial, null);
  await f.controller.setForeground(false);
  await f.controller.command("toggle");
  expect(f.enqueue).not.toHaveBeenCalled();
  expect((await f.get()).state.status).toBe("idle");
});

it("advances a due phase once if the person presses skip on the boundary", async () => {
  const f = await fixture(running);
  await f.controller.setForeground(true);
  f.setTime(now + MINUTE);
  await f.controller.command("skip");
  expect((await f.get()).state).toMatchObject({ phase: "short", status: "running" });
  expect(f.enqueue).not.toHaveBeenCalled();
});

it("rejects fractional and out-of-range durations and leaves valid idle changes local", async () => {
  const f = await fixture();
  await f.controller.setForeground(true);
  for (const minutes of [0, -1, 1.5, 241, Number.NaN]) await f.controller.command({ duration: "focus", minutes });
  expect((await f.get()).durations).toEqual({});
  await f.controller.command({ duration: "focus", minutes: 3 });
  await f.controller.command({ mode: "countdown" });
  expect(await f.get()).toMatchObject({ durations: { focus: 3 }, state: { mode: "countdown" } });
  expect(f.enqueue).not.toHaveBeenCalled();
});

it("encodes pause as an idle server write while preserving its phase clock locally", async () => {
  const f = await fixture(running);
  await f.controller.setForeground(true);
  f.setTime(now + 3210);
  await f.controller.command("toggle");
  expect(f.enqueue.mock.calls[0]?.[0]).toMatchObject({ type: "timer.stop", payload: { input: { baseRev: 0, state: { status: "idle", sessionStart: null } } } });
  expect((await f.get()).state).toMatchObject({ status: "paused", phaseElapsed: 3210 });
});

it("recomputes the enqueue projection when another writer changed its observation", async () => {
  const f = await fixture();
  let raced = false;
  f.beforeEnqueue(async () => {
    if (raced) return;
    raced = true;
    const value = await f.get();
    await f.save({ ...value, state: { ...initial, durations: { ...initial.durations, focus: 6 } } });
  });
  await f.controller.setForeground(true);
  await f.controller.command("toggle");
  expect(f.enqueue).toHaveBeenCalledTimes(2);
  expect(await f.get()).toMatchObject({ state: { status: "running", durations: { focus: 6 } }, pending: ["command-2"] });
});

it("uses no tick timer for idle or paused snapshots with mounted clock listeners", async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await f.controller.setForeground(true);
  const unsubscribe = f.controller.subscribeClock(() => undefined);
  try {
    expect(vi.getTimerCount()).toBe(0);
    await f.controller.command("toggle");
    expect(vi.getTimerCount()).toBe(1);
    f.setTime(now + 1200);
    await f.controller.command("toggle");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    unsubscribe();
  }
});

it("keeps a completed phase claimed even if a clock correction makes its old deadline future again", async () => {
  const phase = phaseAlert(running)!;
  const f = await fixture(running, { completions: [phase] });
  await f.controller.setForeground(true);
  expect(f.alerts.scheduleTimerAlert).not.toHaveBeenCalled();
  f.setTime(now + MINUTE);
  await f.controller.refresh();
  expect((await f.get()).completions).toEqual([phase]);
  expect(f.phaseEnded).not.toHaveBeenCalled();
});

it("keeps the delivered notification when its phase is completed", async () => {
  const f = await fixture(running);
  await f.controller.setForeground(true);
  const phase = phaseAlert(running)!;
  expect(f.alerts.scheduleTimerAlert).toHaveBeenCalledWith(phase);
  f.setTime(now + MINUTE);
  await f.controller.refresh();
  expect(f.alerts.cancelTimerAlert).not.toHaveBeenCalled();
  expect(f.phaseEnded).toHaveBeenCalledExactlyOnceWith(phase);
});

it("skips delivery when a competing claimant consumes the persisted completion", async () => {
  const f = await fixture(running);
  await f.controller.setForeground(true);
  f.alerts.scheduleTimerAlert.mockImplementationOnce(async () => {
    const claimed = await f.get();
    expect(claimed.signal).toMatchObject({ kind: "focus" });
    await f.save({ ...claimed, signal: null });
  });
  f.setTime(now + MINUTE);
  await f.controller.refresh();
  expect(f.alerts.completeTimerAlert).not.toHaveBeenCalled();
  expect(f.phaseEnded).not.toHaveBeenCalled();
});

it("cancels only queued and sent entries in a Timer tail", async () => {
  const f = await fixture();
  const ids = ["queued", "sent", "applied", "not_sent"];
  await f.replica.write(function* (tx) {
    for (const state of ids)
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox (id, command, effect, generation, session, state) VALUES (?, '{}', '{}', 'generation', 'session', ?)",
        [state, state],
      );
    yield* discardTimerTail(tx, ids);
  });
  expect(await f.replica.read("SELECT id FROM sync_outbox ORDER BY sequence")).toEqual([{ id: "applied" }, { id: "not_sent" }]);
});

it("ignores late Timer outcomes for an ID outside the active journal tail", async () => {
  const f = await fixture(initial, { state: running, pending: ["current"] });
  await f.replica.write((tx) => receiveTimerOutcome(tx, "obsolete", now));
  expect(await f.get()).toEqual(f.seed);
});

it("retains a pause and optimistic revision until the final journal receipt", async () => {
  const paused = { ...pause(running, now + 900), rev: 2 };
  const f = await fixture(initial, { state: paused, pending: ["head", "tail"] });
  await f.replica.write((tx) =>
    receiveTimerOutcome(tx, "head", now, {
      id: "head",
      outcome: "applied",
      target: { id: "head", revision: "head", fields: { state: { revision: "head", value: { ...running, rev: 1, writeId: "head" } } } },
    }),
  );
  expect(await f.get()).toMatchObject({ state: paused, pending: ["tail"], server: { rev: 1 } });
  await f.replica.write((tx) =>
    receiveTimerOutcome(tx, "tail", now, {
      id: "tail",
      outcome: "applied",
      target: { id: "tail", revision: "tail", fields: { state: { revision: "tail", value: { ...initial, rev: 2, writeId: "tail" } } } },
    }),
  );
  expect(await f.get()).toMatchObject({ state: { ...paused, writeId: "tail" }, pending: [], server: { rev: 2 } });
});

it("rejects a Timer wire state that disagrees with its running timestamp", () => {
  expect(() => readTimerState({ ...running, runningSince: null })).toThrow("Invalid server Timer state");
  expect(() => readTimerState({ ...initial, runningSince: now })).toThrow("Invalid server Timer state");
});

it("keeps manual skip and display ticks valid when the clock is before the session", () => {
  expect(skip(running, now - 1, defaults)).toMatchObject({ runningSince: now, phaseStartedAt: now });
  expect(skip(running, now - 1, { ...defaults, autoStartBreaks: false })).toMatchObject({ pausedAt: now });
  expect(nextClockUpdate({ ...running, mode: "stopwatch", phaseElapsed: 450 }, now - 1)).toBe(1_000);
});

it("rediscovers a capability after a missing Timer route, and propagates other failures", async () => {
  const f = await fixture(running);
  await f.controller.setForeground(true);
  const absent = new ConnectionError("api_error", { status: 404 });
  const busy = new ConnectionError("api_error", { status: 503 });
  const checkServerProfile = vi.fn();
  const request = vi.fn();
  const connection = { checkServerProfile, forAccount: () => ({ request }) } as unknown as ConnectionClient;
  const profile = (timer: boolean) => ({ descriptor: { operations: { personal: { timer } } } });
  checkServerProfile.mockResolvedValueOnce(profile(true));
  request.mockRejectedValueOnce(busy);
  await expect(refreshAccountTimer(f.controller, connection, connectionIdentity)).rejects.toBe(busy);
  expect(checkServerProfile).toHaveBeenCalledTimes(1);
  checkServerProfile.mockResolvedValueOnce(profile(true)).mockResolvedValueOnce(profile(false));
  request.mockRejectedValueOnce(absent);
  await refreshAccountTimer(f.controller, connection, connectionIdentity);
  expect(f.controller.getSnapshot()).toMatchObject({ enabled: false, notice: "disabled" });
});

it("uses different platform alert IDs for the same phase clock in different account partitions", async () => {
  const f = await fixture(running);
  const phase = phaseAlert(running)!;
  const a = scopeTimerAlerts("partitionA", f.alerts);
  const b = scopeTimerAlerts("partitionB", f.alerts);
  await a.scheduleTimerAlert(phase);
  await b.scheduleTimerAlert(phase);
  await a.cancelTimerAlert(phase.id);
  await b.completeTimerAlert(phase);
  expect(f.alerts.scheduleTimerAlert.mock.calls.map(([entry]) => entry?.id)).toEqual([`partitionA:${phase.id}`, `partitionB:${phase.id}`]);
  expect(f.alerts.cancelTimerAlert).toHaveBeenCalledWith(`partitionA:${phase.id}`);
  expect(f.alerts.completeTimerAlert).toHaveBeenCalledWith({ ...phase, id: `partitionB:${phase.id}` });
});

it("keeps a synced refusal if the capability changes before its receipt is routed", async () => {
  const f = await fixture();
  const id = "refused";
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox (id, command, effect, generation, session, state) VALUES (?, '{}', '{}', 'generation', 'session', 'not_sent')",
      [id],
    );
    yield* receiveTimerOutcome(tx, id, now, undefined, true);
  });
  expect(await f.replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
});
