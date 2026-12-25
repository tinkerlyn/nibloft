import {
  localTimerTime,
  TIMER_COMMENT_LIMIT,
  timerLogLongEnough,
  timerRunKey,
  timerReviewDuration,
  trackerFieldsReady,
  trackerFieldsSchema,
  type TimerTracker,
  type TrackerFields,
} from "../../../reuse/timer";
import { elapsed, MINUTE, skip, stop, type TimerAlert, type TimerPreferences, type TimerState } from "../core/clock";
import type { TrackedRun } from "./destination";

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
    start.comment.length <= TIMER_COMMENT_LIMIT &&
    Object.keys(start.fields).every((id) => tracker.pickers.some(({ propertyId }) => id === propertyId))
  );
}

export { localTimerTime };

export type TimerLogReview = Pick<LogInput, "start" | "end" | "fields" | "comment"> & { minutes: string };

export type LogCandidate = {
  state: TimerState & { sessionStart: number; trackerId: string };
  at: number;
  kind: "countdown" | "focus" | "stop" | "skip";
  askBeforeSaving: boolean;
  checkedPromptSession?: number;
  run?: TrackedRun;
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
    durationMs: timerReviewDuration(mode, start, end, focusMs),
  };
}

export function previewLogCandidate(candidate: LogCandidate) {
  return interval(candidate, candidate.kind === "focus" || candidate.kind === "skip");
}

export function resolveLogCandidate(candidate: LogCandidate, tracker: Pick<TimerTracker, "pomodoroLog" | "databaseId" | "minMinutes">): (LogInput & { durationMs: number }) | undefined {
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

export function isShortTimerLog(log: LogInput, tracker: Pick<TimerTracker, "minMinutes">) {
  return !timerLogLongEnough(log, tracker);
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
