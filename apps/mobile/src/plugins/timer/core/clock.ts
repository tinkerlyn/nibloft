// Ported from apps/server/plugins/timer/assets/engine.js (Nibloft, AGPL-3.0-only).
// The workspace notices cover this first-party code. Keep the clock and transition rules in sync.
import type { ClockReading } from "../../../connection/credentials";

export const MINUTE = 60_000;
export const SECOND = 1_000;
export const modes = ["pomodoro", "countdown", "stopwatch"] as const;
export type TimerMode = (typeof modes)[number];
export type TimerPhase = "focus" | "short" | "long";
export type AlertKind = TimerPhase | "countdown";
export type Durations = Record<AlertKind | "rounds", number>;
export const durationLimits: Durations = { focus: 240, short: 120, long: 240, rounds: 12, countdown: 1440 };
export const defaults = {
  sound: true,
  notify: true,
  autoStartBreaks: true,
  autoStartFocus: false,
  askBeforeSaving: false,
  idleMinutes: 0,
  durations: { focus: 25, short: 5, long: 15, rounds: 4, countdown: 10 },
};
export type TimerPreferences = typeof defaults;
export type TimerObservation = ClockReading & { serverMs: number };

export function timerObservation(date: number, reading: ClockReading): TimerObservation {
  return { ...reading, serverMs: Number.isFinite(date) ? date : reading.wallMs };
}

export function timerNow(observation: TimerObservation, reading: ClockReading) {
  const continuous = reading.bootId === observation.bootId && reading.elapsedMs >= observation.elapsedMs;
  const elapsed = continuous ? reading.elapsedMs - observation.elapsedMs : Math.max(0, reading.wallMs - observation.wallMs);
  return Math.min(8_640_000_000_000_000, Math.max(0, Math.floor(observation.serverMs + elapsed)));
}

export function timerAnchor(state: TimerState) {
  return state.runningSince ?? Math.max(state.sessionStart ?? 0, state.pausedAt ?? state.updatedAt);
}

export function transitionTime(state: TimerState, now: number) {
  const anchor = timerAnchor(state);
  return { at: Math.max(anchor, now), interval: Math.max(0, now - anchor) };
}

export function followsUpdatedDurations(state: TimerState, previous: Durations, next: Durations) {
  const keys = Object.keys(durationLimits) as (keyof Durations)[];
  return state.status === "idle" && keys.every((key) => state.durations[key] === previous[key]) && keys.some((key) => state.durations[key] !== next[key]);
}
export type TimerState = {
  rev: number;
  status: "idle" | "running" | "paused";
  mode: TimerMode;
  sessionStart: number | null;
  phaseStartedAt?: number | null;
  runningSince: number | null;
  pausedAt?: number | null;
  phaseElapsed: number;
  focusMs: number;
  phase: TimerPhase;
  round: number;
  durations: Durations;
  trackerId: string | null;
  fields: Record<string, null | boolean | number | string | string[]>;
  comment: string;
  writeId?: string;
  updatedAt: number;
};

export function initialState(durations: Durations = defaults.durations): TimerState {
  return {
    rev: 0,
    status: "idle",
    mode: "pomodoro",
    sessionStart: null,
    phaseStartedAt: null,
    runningSince: null,
    pausedAt: null,
    phaseElapsed: 0,
    focusMs: 0,
    phase: "focus",
    round: 1,
    durations: { ...durations },
    trackerId: null,
    fields: {},
    comment: "",
    updatedAt: 0,
  };
}

export function elapsed(state: TimerState, now: number) {
  return state.phaseElapsed + (state.runningSince === null ? 0 : Math.max(0, now - state.runningSince));
}

function phaseLength(state: TimerState) {
  return (state.mode === "pomodoro" ? state.durations[state.phase] : state.durations.countdown) * MINUTE;
}

export function remaining(state: TimerState, now: number) {
  return Math.max(0, phaseLength(state) - elapsed(state, now));
}

export function start(state: TimerState, now: number): TimerState {
  if (state.status !== "idle") return state;
  return { ...state, status: "running", sessionStart: now, phaseStartedAt: now, runningSince: now, updatedAt: now };
}

export function pause(state: TimerState, now: number): TimerState {
  if (state.status !== "running") return state;
  const phaseElapsed = elapsed(state, now);
  // A backward adjustment can put now before the original session. Keep the wire state valid.
  return {
    ...state,
    status: "paused",
    runningSince: null,
    pausedAt: Math.max(now, state.sessionStart ?? now),
    phaseElapsed,
    focusMs: state.mode === "pomodoro" ? state.focusMs : phaseElapsed,
    updatedAt: now,
  };
}

export function resume(state: TimerState, now: number): TimerState {
  if (state.status !== "paused") return state;
  const runningSince = Math.max(now, state.sessionStart ?? now);
  return { ...state, status: "running", phaseStartedAt: state.phaseStartedAt ?? runningSince, runningSince, pausedAt: null, updatedAt: now };
}

export function reset(state: TimerState, now: number): TimerState {
  return {
    ...initialState(state.durations),
    rev: state.rev,
    mode: state.mode,
    trackerId: state.trackerId,
    fields: state.fields,
    updatedAt: now,
  };
}

export function stop(state: TimerState, now: number) {
  return state.status === "idle" ? state : reset(state, now);
}

export function skip(state: TimerState, now: number, prefs: TimerPreferences): TimerState {
  if (state.mode !== "pomodoro" || state.status === "idle") return state;
  const focusing = state.phase === "focus";
  const phase = focusing ? (state.round % state.durations.rounds === 0 ? "long" : "short") : "focus";
  const running = focusing ? prefs.autoStartBreaks : prefs.autoStartFocus;
  const at = Math.max(now, state.sessionStart ?? now);
  return {
    ...state,
    phase,
    round: state.round + (focusing ? 0 : 1),
    status: running ? "running" : "paused",
    phaseStartedAt: running ? at : null,
    runningSince: running ? at : null,
    pausedAt: running ? null : at,
    phaseElapsed: 0,
    focusMs: state.focusMs + (focusing ? Math.min(elapsed(state, now), phaseLength(state)) : 0),
    updatedAt: now,
  };
}

export type TimerAlert = { id: string; fireAt: number; kind: AlertKind; round: number; sessionStart: number; focusMs?: number };

export function phaseAlert(state: TimerState): TimerAlert | null {
  if (state.mode === "stopwatch" || state.runningSince === null || state.sessionStart === null) return null;
  const kind = state.mode === "countdown" ? "countdown" : state.phase;
  const fireAt = state.runningSince + Math.max(0, phaseLength(state) - state.phaseElapsed);
  return {
    id: `${state.sessionStart}:${state.round}:${kind}`,
    fireAt,
    kind,
    ...(kind === "focus" && { focusMs: phaseLength(state) }),
    round: state.round,
    sessionStart: state.sessionStart,
  };
}

export function advance(state: TimerState, now: number, prefs: TimerPreferences) {
  const events: TimerAlert[] = [];
  for (let alert = phaseAlert(state); alert && remaining(state, now) === 0; alert = phaseAlert(state)) {
    events.push(alert);
    const { fireAt, kind } = alert;
    // Catch-up waits for the person at the end of the cycle, as the browser does.
    const cycleEnded = kind === "long" && (events.length > 1 || now - fireAt >= SECOND);
    state = kind === "countdown" ? stop(state, fireAt) : skip(state, fireAt, cycleEnded ? { ...prefs, autoStartFocus: false } : prefs);
  }
  return { state, events };
}

export function clock(state: TimerState, now: number) {
  const seconds = state.mode === "stopwatch" ? Math.floor(elapsed(state, now) / SECOND) : Math.ceil(remaining(state, now) / SECOND);
  const hh = Math.floor(seconds / 3600);
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Align display updates with the next change of the displayed second. */
export function nextClockUpdate(state: TimerState, now: number) {
  if (state.runningSince === null) return SECOND;
  if (state.runningSince > now) return SECOND;
  const amount = state.mode === "stopwatch" ? elapsed(state, now) : remaining(state, now);
  return state.mode === "stopwatch" ? SECOND - (amount % SECOND) : amount % SECOND || SECOND;
}
