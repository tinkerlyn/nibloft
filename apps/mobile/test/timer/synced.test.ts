import { expect, it } from "vitest";
// @ts-expect-error plain JS
import * as web from "../../../server/plugins/timer/assets/engine.js";
import {
  clock,
  defaults,
  initialState,
  MINUTE,
  pause,
  remaining,
  start,
  timerNow,
  timerObservation,
  transitionTime,
  type TimerState,
} from "../../src/plugins/timer/core/clock";
import { emptyTimer } from "../../src/plugins/timer/core/store";
import { planSyncedTimer } from "../../src/plugins/timer/core/synced";

const epoch = 1_800_000_000_000;
const receipt = { elapsedMs: 200_000, wallMs: epoch + 7 * 3_600_000, bootId: "boot" };
const observation = timerObservation(epoch, receipt);

function snapshot(state: TimerState, prefs = defaults) {
  return {
    ...emptyTimer,
    enabled: true,
    synced: true,
    state,
    server: state,
    prefs,
    sync: { context: { generation: "generation", session: "session" }, clock: observation, prefs, prefsRevision: "signed" },
  };
}

it("uses the same browser clock while the iPad wall clock changes and the continuous clock includes suspension", () => {
  const running = start(initialState({ ...defaults.durations, focus: 1 }), epoch - 4_000);
  const resumedReading = { ...receipt, elapsedMs: receipt.elapsedMs + 19_347, wallMs: receipt.wallMs - 10 * 3_600_000 };
  const time = timerNow(observation, JSON.parse(JSON.stringify(resumedReading)));
  const expected = epoch + 19_347;
  expect(time).toBe(expected);
  expect(clock(running, time)).toBe(web.clock(running, expected));
  expect(remaining(running, time)).toBe(web.remaining(running, expected));
  const result = planSyncedTimer(snapshot(running), time, "toggle")!;
  expect(result.drafts[0]).toMatchObject({ type: "timer.pause", payload: { input: { baseRev: 0, runningMs: 23_347 } } });
  expect(result.next.state).toEqual({ ...web.pause(running, expected), rev: 1 });
});

it("resumes a legacy paused state from updatedAt floored at sessionStart", () => {
  const original = start(initialState(), epoch);
  const { pausedAt: _, ...legacy } = pause(original, epoch + 1_234);
  const paused = { ...legacy, updatedAt: epoch - 10, rev: 41 };
  expect(transitionTime(paused, epoch - 2)).toEqual({ at: epoch, interval: 0 });
  const result = planSyncedTimer(snapshot(paused), epoch + 5_678, "toggle")!;
  expect(result.drafts).toMatchObject([{ type: "timer.resume", payload: { input: { baseRev: 41, pausedMs: 5_678 } } }]);
  expect(result.next.state).toEqual({ ...web.resume(paused, epoch + 5_678), rev: 42 });
});

it("clamps the server estimate to valid instants and uses wall elapsed when the device rebooted", () => {
  const nextBoot = { elapsedMs: 50, wallMs: receipt.wallMs + 60_000, bootId: "other-boot" };
  expect(timerNow(observation, nextBoot)).toBe(epoch + 60_000);
  expect(timerNow(observation, { ...nextBoot, wallMs: receipt.wallMs - 1 })).toBe(epoch);
  expect(timerNow({ ...observation, serverMs: 8_640_000_000_000_000 }, { ...receipt, elapsedMs: receipt.elapsedMs + 5_000 })).toBe(8_640_000_000_000_000);
  expect(timerNow({ ...observation, serverMs: -10 }, receipt)).toBe(0);
});

it("finishes a countdown with stop instead of pausing at its phase end", () => {
  const running = start({ ...initialState({ ...defaults.durations, countdown: 1 }), mode: "countdown" }, epoch);
  const result = planSyncedTimer(snapshot(running), epoch + MINUTE, "toggle")!;
  expect(result.drafts).toMatchObject([{ type: "timer.stop", payload: { input: { state: { status: "idle" } } } }]);
  expect(result.next.state).toEqual({ ...web.advance(running, epoch + MINUTE, defaults).state, rev: 1 });
  expect(result.next.completions.map(({ kind }) => kind)).toEqual(["countdown"]);
});

it("transitions to the next running Pomodoro phase before pausing past the boundary", () => {
  const running = start(initialState({ ...defaults.durations, focus: 1 }), epoch);
  const result = planSyncedTimer(snapshot(running), epoch + MINUTE + 145, "toggle")!;
  expect(result.drafts).toMatchObject([
    { type: "timer.start", payload: { input: { baseRev: 0, state: { phase: "short", status: "running" } } } },
    { type: "timer.pause", payload: { input: { baseRev: 1, runningMs: 145 } } },
  ]);
  const browser = web.pause(web.advance(running, epoch + MINUTE + 145, defaults).state, epoch + MINUTE + 145);
  expect(result.next.state).toEqual({ ...browser, rev: 2 });
});

it("rejects fractional and out-of-range preferences and keeps run durations when changing defaults", () => {
  const idle = snapshot(initialState());
  for (const minutes of [0, -1, 1.5, 241, Number.NaN]) {
    expect(planSyncedTimer(idle, epoch, { duration: "focus", minutes })).toBeUndefined();
  }
  expect(planSyncedTimer(snapshot(start(initialState(), epoch)), epoch + 12, { duration: "focus", minutes: 50 })).toBeUndefined();
  expect(planSyncedTimer(idle, epoch, { duration: "focus", minutes: 240 })?.drafts).toMatchObject([
    { type: "timer.prefs.set", payload: { input: { durations: { focus: 240 } } } },
  ]);
});
