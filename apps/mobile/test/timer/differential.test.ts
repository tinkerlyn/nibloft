import { expect, it } from "vitest";
// @ts-expect-error plain JS
import * as web from "../../../server/plugins/timer/assets/engine.js";
import * as ipad from "../../src/plugins/timer/core/clock";

let seed = 0x5eed1234;
const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T>(xs: readonly T[]) => xs[int(0, xs.length - 1)]!;
const MIN = 60_000;

function randomState(): ipad.TimerState {
  const base = Date.parse("2026-03-29T00:55:00.000Z") + int(-1e9, 1e9);
  const durations = { focus: int(1, 240), short: int(1, 120), long: int(1, 240), rounds: int(1, 12), countdown: int(1, 1440) };
  if (rnd() < 0.3) Object.assign(durations, { focus: int(1, 3), short: int(1, 2), long: int(1, 3), rounds: int(1, 3), countdown: int(1, 3) });
  const mode = pick(ipad.modes);
  const status = pick(["idle", "running", "paused"] as const);
  const s = ipad.initialState(durations);
  if (status === "idle") return { ...s, mode, rev: int(0, 50), updatedAt: base };
  const sessionStart = base;
  const phase = mode === "pomodoro" ? pick(["focus", "short", "long"] as const) : "focus";
  const round = int(1, 30);
  const phaseElapsed = rnd() < 0.5 ? 0 : int(0, 3 * MIN);
  const focusMs = mode === "pomodoro" ? int(0, 100) * MIN : phaseElapsed;
  if (status === "running") {
    const runningSince = sessionStart + int(0, 10 * MIN);
    return {
      ...s,
      mode,
      status,
      rev: int(1, 50),
      sessionStart,
      phaseStartedAt: runningSince,
      runningSince,
      pausedAt: null,
      phaseElapsed,
      focusMs,
      phase,
      round,
      updatedAt: runningSince,
    };
  }
  const pausedAt = sessionStart + int(0, 10 * MIN);
  return {
    ...s,
    mode,
    status,
    rev: int(1, 50),
    sessionStart,
    phaseStartedAt: sessionStart,
    runningSince: null,
    pausedAt,
    phaseElapsed,
    focusMs,
    phase,
    round,
    updatedAt: pausedAt,
  };
}

function randomNow(state: ipad.TimerState) {
  const anchor = state.runningSince ?? state.pausedAt ?? state.updatedAt;
  return pick([
    () => anchor + int(0, 5 * MIN),
    () => anchor + int(0, 48 * 60 * MIN), // long away, catch-up
    () => anchor - int(1, 60 * MIN), // clock moved backwards before the run
    () => (state.sessionStart ?? anchor) - int(1, 10 * MIN), // before session start
    () => anchor + int(0, 3) * MIN + int(-1500, 1500), // near a boundary
  ])();
}

const prefsOf = () => ({ ...ipad.defaults, autoStartBreaks: rnd() < 0.7, autoStartFocus: rnd() < 0.4 });

it("matches the browser clock and transitions across 2,400 persisted states and clock readings", () => {
  for (let stateIndex = 0; stateIndex < 600; stateIndex++) {
    const state = randomState();
    const prefs = prefsOf();
    for (let reading = 0; reading < 4; reading++) {
      const now = randomNow(state);
      const context = `state ${stateIndex}, reading ${reading}, ${state.mode}/${state.status}`;
      const a = ipad.advance(state, now, prefs);
      const b = web.advance(state, now, prefs);
      expect(a.state, context).toEqual(b.state);
      expect(
        a.events.map(({ kind, fireAt }) => ({ type: "phaseEnd", phase: kind, at: fireAt })),
        context,
      ).toEqual(b.events);
      expect(ipad.remaining(a.state, now), context).toBe(web.remaining(b.state, now));
      expect(ipad.elapsed(a.state, now), context).toBe(web.elapsed(b.state, now));
      expect(ipad.clock(a.state, now), context).toBe(web.clock(b.state, now));
      const pa = ipad.pause(a.state, now);
      const pb = web.pause(b.state, now);
      // The server rejects pause/resume timestamps earlier than sessionStart.
      if (pb.pausedAt != null && pb.sessionStart != null) pb.pausedAt = Math.max(pb.pausedAt, pb.sessionStart);
      expect(pa, context).toEqual(pb);
      const later = now + int(-10 * MIN, 10 * MIN);
      const rb = web.resume(pb, later);
      if (pa.status === "paused" && pa.sessionStart != null && later < pa.sessionStart) {
        rb.runningSince = pa.sessionStart;
        rb.phaseStartedAt = pa.phaseStartedAt ?? pa.sessionStart;
      }
      expect(ipad.resume(pa, later), context).toEqual(rb);
      const sb = web.skip(b.state, now, prefs).state;
      if (sb !== b.state && sb.sessionStart != null && now < sb.sessionStart) {
        if (sb.phaseStartedAt != null) sb.phaseStartedAt = sb.sessionStart;
        if (sb.runningSince != null) sb.runningSince = sb.sessionStart;
        if (sb.pausedAt != null) sb.pausedAt = sb.sessionStart;
      }
      expect(ipad.skip(a.state, now, prefs), context).toEqual(sb);
      const stopped = ipad.stop(a.state, now);
      const webStopped = web.stop(b.state, now).state;
      expect(stopped, context).toEqual(webStopped);
      expect(ipad.start(stopped, now), context).toEqual(web.start(webStopped, now));
    }
  }
});
