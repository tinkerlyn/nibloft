import { describe, expect, it } from "vitest";
// @ts-expect-error The served browser engine deliberately ships as plain JavaScript.
import * as web from "../../../server/plugins/timer/assets/engine.js";
import {
  advance,
  clock,
  defaults,
  elapsed,
  initialState,
  MINUTE,
  nextClockUpdate,
  pause,
  phaseAlert,
  remaining,
  reset,
  resume,
  skip,
  start,
  stop,
  type TimerState,
} from "../../src/plugins/timer/core/clock";
import { applyTimerBadge, badgeCount } from "../../src/plugins/timer/core/alerts";

const beginning = Date.parse("2026-03-29T00:55:00.000Z");
const durations = { focus: 2, short: 1, long: 3, rounds: 2, countdown: 2 };
const prefs = { ...defaults, autoStartFocus: true };

function checkParity(state: TimerState, now: number, preferences = prefs) {
  const rehydrated: TimerState = JSON.parse(JSON.stringify(state));
  const result = advance(rehydrated, now, preferences);
  const browser = web.advance(state, now, preferences);
  expect(result.state).toEqual(browser.state);
  expect(remaining(result.state, now)).toBe(web.remaining(browser.state, now));
  expect(clock(result.state, now)).toBe(web.clock(browser.state, now));
  expect(result.events.map(({ kind, fireAt }) => ({ phase: kind, at: fireAt, type: "phaseEnd" }))).toEqual(browser.events);
  return result;
}

describe("Timer browser parity", () => {
  it("uses the browser defaults", () => {
    expect(initialState()).toEqual(web.initialState());
    expect(web.defaults).toMatchObject(defaults);
  });

  it.each([
    [0, "focus", "running", 1, "02:00"],
    [2, "short", "running", 1, "01:00"],
    [3, "focus", "running", 2, "02:00"],
    [5, "long", "running", 2, "03:00"],
    [25, "focus", "paused", 3, "02:00"],
  ] as const)("relaunches after %i minutes at the browser phase", (minutes, phase, status, round, time) => {
    const now = beginning + minutes * MINUTE;
    const run = start(initialState(durations), beginning);
    const { state } = checkParity(run, now);
    expect(state).toMatchObject({ phase, status, round });
    expect(clock(state, now)).toBe(time);
    const resumedLater = checkParity(state, now + 45_000);
    expect(resumedLater.state.phase).toBe(phase);
  });

  it("distinguishes a live long-break boundary from a catch-up boundary", () => {
    const run = start(initialState(durations), beginning);
    const end = beginning + 8 * MINUTE;
    const long = checkParity(run, end - 1).state;
    expect(checkParity(long, end + 999).state.status).toBe("running");
    expect(checkParity(long, end + 1000).state.status).toBe("paused");
    expect(checkParity(run, end).state.status).toBe("paused");
  });

  it("respects each auto-start preference and applies the round rule when skipping", () => {
    const run = start(initialState(durations), beginning);
    const next = beginning + 2 * MINUTE;
    expect(checkParity(run, next, { ...prefs, autoStartBreaks: false }).state).toMatchObject({ phase: "short", status: "paused" });
    const short = checkParity(run, next, defaults).state;
    expect(checkParity(short, next + MINUTE, defaults).state).toMatchObject({ phase: "focus", status: "paused", round: 2 });
    expect(skip(short, next, prefs)).toEqual(web.skip(short, next, prefs).state);
    expect(skip(initialState(durations), next, prefs)).toEqual(initialState(durations));
  });

  it("catches up a countdown once and rounds remaining time up", () => {
    const run = start({ ...initialState(durations), mode: "countdown" }, beginning);
    const end = beginning + 2 * MINUTE;
    expect(clock(run, end - 1)).toBe("00:01");
    const result = checkParity(run, end + MINUTE);
    expect(result.state.status).toBe("idle");
    expect(result.events).toHaveLength(1);
    expect(checkParity(result.state, end + MINUTE).events).toEqual([]);
  });

  it("keeps stopwatch elapsed time across pause, suspend and resume", () => {
    const run = start({ ...initialState(durations), mode: "stopwatch" }, beginning);
    const paused = pause(run, beginning + 71_851);
    expect(paused).toEqual(web.pause(run, beginning + 71_851));
    const later = beginning + MINUTE * 100;
    expect(clock(checkParity(paused, later).state, later)).toBe("01:11");
    const resumed = resume(paused, later);
    expect(resumed).toEqual(web.resume(paused, later));
    expect(clock(checkParity(resumed, later + 10_148).state, later + 10_148)).toBe("01:21");
    expect(phaseAlert(resumed)).toBeNull();
    expect(stop(resumed, later)).toEqual(web.stop(resumed, later).state);
    expect(reset(resumed, later)).toEqual(web.reset(resumed, later));
  });

  it("derives time after forward and backward clock moves and a time-zone change", () => {
    const state = start(initialState(durations), beginning);
    const forward = beginning + 140_000;
    expect(checkParity(state, forward).state.phase).toBe("short");
    expect(remaining(state, beginning - 8 * MINUTE)).toBe(2 * MINUTE);
    expect(elapsed(state, beginning - 1)).toBe(0);
    const localChange = Date.parse("2026-03-29T03:56:00+03:00");
    const utc = Date.parse("2026-03-29T00:56:00Z");
    expect(clock(state, localChange)).toBe(clock(state, utc));
    expect(clock(state, localChange)).toBe("01:00");
    const paused = pause(state, beginning - 2000);
    expect(paused.pausedAt).toBe(beginning);
    expect(resume(paused, beginning - 1000).runningSince).toBe(beginning);
  });

  it("wakes at the next displayed second and keeps a phase ID stable through pause", () => {
    const run = start(initialState(durations), beginning);
    const paused = pause(run, beginning + 2499);
    const resumed = resume(paused, beginning + 8000);
    expect(nextClockUpdate(run, beginning + 2499)).toBe(501);
    expect(nextClockUpdate({ ...run, mode: "stopwatch" }, beginning + 2499)).toBe(501);
    expect(phaseAlert(paused)).toBeNull();
    expect(phaseAlert(resumed)?.id).toBe(phaseAlert(run)?.id);
    expect(phaseAlert(resumed)?.fireAt).toBe(beginning + 125_501);
  });

  it("publishes a badge only while the enabled timer is running", () => {
    const state = start(initialState(), beginning);
    const values: number[] = [];
    applyTimerBadge(state, true, (value) => {
      values.push(value);
    });
    applyTimerBadge(state, false, (value) => {
      values.push(value);
    });
    expect(values).toEqual([1, 0]);
    expect(badgeCount(pause(state, beginning), true)).toBe(0);
  });
});
