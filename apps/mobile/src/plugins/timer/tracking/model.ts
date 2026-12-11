import { timerRunKey, trackerFieldsReady, trackerFieldsSchema, type TimerTracker, type TrackerFields } from "../../../reuse/timer";
import { elapsed, MINUTE, skip, stop, type TimerAlert, type TimerPreferences, type TimerState } from "../core/clock";

export type TrackerStart = { id: string; fields: TrackerFields; comment: string };
export type LogInput = {
  runKey: string;
  trackerId: string;
  databaseId?: string;
  start: string;
  end: string;
  now: string;
  focusMs: number;
  mode: TimerState["mode"];
  fields: TrackerFields;
  comment: string;
};

export function canStartTracker(tracker: TimerTracker | undefined, editable: boolean, start: TrackerStart) {
  return (
    !!tracker &&
    tracker.id === start.id &&
    editable &&
    trackerFieldsSchema.safeParse(start.fields).success &&
    trackerFieldsReady(tracker, start.fields) &&
    start.comment.length <= 2000 &&
    Object.keys(start.fields).every((id) => tracker.pickers.some(({ propertyId }) => id === propertyId))
  );
}

export function localTimerTime(at: number) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
}

export type LogCandidate = {
  state: TimerState & { sessionStart: number; trackerId: string };
  at: number;
  kind: "countdown" | "focus" | "stop" | "skip";
  askBeforeSaving: boolean;
};

function candidateFor(state: TimerState, at: number, kind: LogCandidate["kind"], prefs: TimerPreferences): LogCandidate | undefined {
  const { sessionStart, trackerId } = state;
  if (state.status === "idle" || sessionStart === null || !trackerId || (kind === "skip" && state.phase !== "focus")) return;
  return { state: { ...state, sessionStart, trackerId }, at, kind, askBeforeSaving: prefs.askBeforeSaving };
}

function interval(candidate: LogCandidate, phase: boolean) {
  const { state, at } = candidate;
  const { sessionStart, mode } = state;
  const end = state.status === "paused" ? (state.pausedAt ?? state.updatedAt) : at;
  const focusing = mode !== "pomodoro" || state.phase === "focus";
  if (phase && !focusing) return;
  const runningMs = elapsed(state, end);
  const spent = mode === "stopwatch" ? runningMs : Math.min(state.durations[mode === "pomodoro" ? state.phase : "countdown"] * MINUTE, runningMs);
  const focusMs = (mode === "pomodoro" && !phase ? state.focusMs : 0) + (focusing ? spent : 0);
  if (!focusMs) return;
  const start = phase ? (state.phaseStartedAt ?? Math.max(sessionStart, end - spent)) : sessionStart;
  return {
    start: localTimerTime(start),
    end: localTimerTime(Math.ceil(end / MINUTE) * MINUTE),
    now: localTimerTime(end),
    focusMs,
  };
}

export function previewLogCandidate(candidate: LogCandidate) {
  return interval(candidate, candidate.kind === "focus" || candidate.kind === "skip");
}

export function resolveLogCandidate(candidate: LogCandidate, tracker: TimerTracker): LogInput | undefined {
  const { state, kind } = candidate;
  const { sessionStart, trackerId, mode, fields, comment } = state;
  const perFocus = mode === "pomodoro" && tracker.pomodoroLog === "focus";
  if ((kind === "focus" || kind === "skip") && !perFocus) return;
  const times = interval(candidate, perFocus);
  if (!times) return;
  return {
    ...times,
    runKey: timerRunKey(sessionStart, trackerId, perFocus ? state.round : undefined),
    trackerId,
    databaseId: tracker.databaseId,
    mode,
    fields,
    comment,
  };
}

export function isShortTimerLog(log: LogInput, tracker: TimerTracker) {
  return log.focusMs < tracker.minMinutes * MINUTE;
}

export function timerLogNeedsReview(log: LogInput, askBeforeSaving: boolean, tracker: TimerTracker) {
  const fullDuration = Date.parse(log.end + "Z") - Date.parse(log.start + "Z");
  return askBeforeSaving || Math.max(fullDuration, log.focusMs) >= tracker.maxHours * 60 * MINUTE;
}

export function completedCandidates(before: TimerState, events: TimerAlert[], prefs: TimerPreferences) {
  const candidates: LogCandidate[] = [];
  if (!before.trackerId) return candidates;
  let state = before;
  for (const { fireAt, kind } of events) {
    const candidate = kind === "countdown" || kind === "focus" ? candidateFor(state, fireAt, kind, prefs) : undefined;
    if (candidate) candidates.push(candidate);
    state = kind === "countdown" ? stop(state, fireAt) : skip(state, fireAt, prefs);
  }
  return candidates;
}

export function manualCandidate(state: TimerState, now: number, action: "stop" | "skip", prefs: TimerPreferences) {
  if (action === "skip" && state.mode !== "pomodoro") return;
  return candidateFor(state, now, action, prefs);
}
