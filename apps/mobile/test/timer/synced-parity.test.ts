import { expect, it } from "vitest";
// @ts-expect-error plain JS
import * as web from "../../../server/plugins/timer/assets/engine.js";
import { defaults, initialState, MINUTE, start, type TimerState } from "../../src/plugins/timer/core/clock";
import { emptyTimer, type TimerSnapshot } from "../../src/plugins/timer/core/store";
import { planSyncedTimer, type TimerAction } from "../../src/plugins/timer/core/synced";

const epoch = Date.parse("2026-03-29T00:59:30Z"); // Europe DST change at 01:00Z
const observation = { elapsedMs: 0, wallMs: epoch, bootId: "b", serverMs: epoch };

function snapshot(state: TimerState, prefs = defaults): TimerSnapshot {
  return {
    ...emptyTimer,
    enabled: true,
    synced: true,
    state,
    server: state,
    prefs,
    sync: { context: { generation: "g", session: "s" }, clock: observation, prefs, prefsRevision: "r" },
  };
}

/** S14 server rules from apps/server/plugins/timer/server.js, applied to the queued drafts. */
function serve(state: TimerState, drafts: NonNullable<ReturnType<typeof planSyncedTimer>>["drafts"]) {
  let current: TimerState = state;
  for (const draft of drafts) {
    if (draft.type === "timer.prefs.set") continue;
    const input = draft.payload.input as { baseRev: number; state?: TimerState; runningMs?: number; pausedMs?: number };
    if (input.baseRev !== current.rev) return { refused: "conflict" as const, at: draft.type };
    if (draft.type === "timer.start" || draft.type === "timer.stop") {
      current = { ...input.state!, rev: current.rev + 1 };
      continue;
    }
    const pause = draft.type === "timer.pause";
    if (pause ? current.status !== "running" : current.status !== "paused") return { refused: "validation" as const, at: draft.type };
    const anchor = pause ? current.runningSince! : Math.max(current.sessionStart!, current.pausedAt ?? current.updatedAt);
    const at = anchor + (pause ? input.runningMs! : input.pausedMs!);
    if (pause && current.mode !== "stopwatch" && web.remaining(current, at) === 0) return { refused: "validation" as const, at: draft.type };
    current = { ...(pause ? web.pause(current, at) : web.resume(current, at)), rev: current.rev + 1 };
  }
  return { state: current };
}

/** The browser's command() for toggle/stop/skip without trackers. */
function browser(state: TimerState, now: number, action: TimerAction) {
  let next = web.advance(state, now, defaults).state as TimerState;
  if (action === "toggle") {
    if (state.status === "running") next = web.pause(next, now);
    else if (next.status === "paused") next = web.resume(next, now);
    else next = web.start(next, now);
  } else if (action === "stop") next = web.stop(next, now).state;
  else if (action === "skip") next = web.skip(next, now, defaults).state;
  return next;
}

const strip = ({ rev: _r, writeId: _w, ...rest }: TimerState) => rest;
const short = { ...defaults.durations, focus: 1, short: 1, long: 2, rounds: 2, countdown: 1 };
const running = start(initialState(short), epoch);
const paused = web.pause(running, epoch + 20_000) as TimerState;
const legacyPaused = (() => {
  const { pausedAt: _p, ...rest } = paused;
  return { ...rest, updatedAt: epoch - 5_000 } as TimerState;
})();
const browserAhead = start(initialState(short), epoch + 90_000); // a browser clock 90 s ahead
const cases: [string, TimerState, number, TimerAction][] = [
  ["pause mid-phase", running, epoch + 12_345, "toggle"],
  ["pause 1 ms before the boundary", running, epoch + MINUTE - 1, "toggle"],
  ["pause exactly at the boundary", running, epoch + MINUTE, "toggle"],
  ["pause after two phases", running, epoch + 2 * MINUTE + 7, "toggle"],
  ["toggle long after the cycle ended", running, epoch + 30 * MINUTE, "toggle"],
  ["resume", paused, epoch + 50_000, "toggle"],
  ["resume a legacy paused state", legacyPaused, epoch + 50_000, "toggle"],
  ["pause a state started by a browser clock that is ahead", browserAhead, epoch + 1_000, "toggle"],
  ["stop past the countdown end", { ...start({ ...initialState(short), mode: "countdown" }, epoch) }, epoch + 2 * MINUTE, "stop"],
  ["skip mid-focus", running, epoch + 10_000, "skip"],
  ["stopwatch pause", start({ ...initialState(short), mode: "stopwatch" }, epoch), epoch + 3 * 24 * 60 * MINUTE, "toggle"],
];

it.each(cases)("%s saves the iPad projection and matches the browser", (_name, state, now, action) => {
  const plan = planSyncedTimer(snapshot({ ...state, rev: 7 }), now, action);
  const ipad = plan?.next.state ?? { ...state, rev: 7 };
  const served = plan ? serve({ ...state, rev: 7 }, plan.drafts) : { state: { ...state, rev: 7 } };
  expect(served).toHaveProperty("state");
  expect(strip(served.state!)).toEqual(strip(ipad));
  expect(served.state!.rev).toBe(ipad.rev);
  const expected = browser(state, state === browserAhead ? browserAhead.runningSince! : now, action);
  // S14 represents a waiting phase as a start followed by a zero-length pause.
  if (expected.status === "paused" && expected.phaseStartedAt === null) expected.phaseStartedAt = expected.pausedAt;
  expect(strip(ipad)).toEqual(strip(expected));
});
