import type { TimerSessionPrompt } from "../../../reuse/timer";
import type { TimerTracker } from "../../../reuse/timer";
import { canStartTracker, completedCandidates, manualCandidate, type TrackerStart } from "../tracking/model";
import {
  advance,
  durationLimits,
  followsUpdatedDurations,
  pause,
  resume,
  skip,
  start,
  stop,
  transitionTime,
  type Durations,
  type TimerMode,
  type TimerState,
} from "./clock";
import { collectCompletions, type TimerSnapshot } from "./store";
import { mergeLegacyPatch, mergeTimerPrefs } from "./preferences";
import type { PlannedTimerDraft, TimerPreferencesPatch } from "./wire";

export type PromptChoice = "keep" | "trim" | "discard";

export type TimerAction =
  | "toggle"
  | "stop"
  | "skip"
  | { startTracker: TrackerStart }
  | { prompt: TimerSessionPrompt; choice: PromptChoice }
  | { mode: TimerMode }
  | { duration: keyof Durations; minutes: number }
  | { autoStart: "autoStartBreaks" | "autoStartFocus"; enabled: boolean };

export function planSyncedTimer(
  current: TimerSnapshot,
  now: number,
  action?: TimerAction,
  tracking?: { tracker?: TimerTracker; editable: boolean },
  prompt = current.prompt,
) {
  const { state: before, server, sync } = current;
  if (!server || !sync) return;
  const answer = action && typeof action === "object" && "prompt" in action ? action : undefined;
  if (answer && (!prompt || prompt.at !== answer.prompt.at || prompt.kind !== answer.prompt.kind || prompt.session !== answer.prompt.session)) return;
  if (
    answer?.choice === "trim" &&
    (prompt?.kind !== "idle" || before.mode !== "stopwatch" || before.status !== "running" || before.sessionStart !== prompt.session)
  )
    return;
  const moved = answer?.choice === "discard" ? { state: before, events: [] } : advance(before, now, current.prefs);
  const drafts: PlannedTimerDraft[] = [];
  const manual = typeof action === "string" || (action && ("startTracker" in action || "prompt" in action));
  const held = prompt && !answer && manual;
  let state = manual && current.phaseBase ? current.phaseBase : before;
  let prefs = current.prefs;

  function write(next: TimerState) {
    const baseRev = state.rev;
    drafts.push({
      type: next.status === "running" ? "timer.start" : "timer.stop",
      base: {},
      dependsOn: [],
      payload: { id: "", input: { baseRev, state: next } },
      ...(tracking &&
        next.trackerId && { local: { trackedState: true, intent: { sessionStart: state.sessionStart, phase: state.phase, round: state.round } } }),
    });
    state = { ...next, rev: baseRev + 1 };
  }
  function transition(at: number) {
    const baseRev = state.rev;
    const { at: instant, interval } = transitionTime(state, at);
    if (state.status === "running") {
      drafts.push({
        type: "timer.pause",
        base: {},
        dependsOn: [],
        payload: { id: "", input: { baseRev, runningMs: interval } },
        local: {
          intent: { sessionStart: state.sessionStart, phase: state.phase, round: state.round },
          ...(tracking && state.trackerId && { trackedState: true }),
        },
      });
      state = { ...pause(state, instant), rev: baseRev + 1 };
    } else {
      drafts.push({
        type: "timer.resume",
        base: {},
        dependsOn: [],
        payload: { id: "", input: { baseRev, pausedMs: interval } },
        local: {
          intent: { sessionStart: state.sessionStart, phase: state.phase, round: state.round },
          ...(tracking && state.trackerId && { trackedState: true }),
        },
      });
      state = { ...resume(state, instant), rev: baseRev + 1 };
    }
  }
  function moveTo(next: TimerState) {
    if (next === state) return;
    if (next.status === "paused") {
      // The state route accepts a running phase. At a waiting boundary its pause starts at zero.
      const at = next.pausedAt!;
      write({ ...next, status: "running", runningSince: at, phaseStartedAt: at, pausedAt: null });
      transition(at);
    } else write(next);
  }

  const tracked = tracking
    ? Boolean(before.trackerId && before.status !== "idle")
    : Boolean(server.trackerId && (server.status !== "idle" || before.status !== "idle"));
  if ((!tracking && tracked) || (!manual && !tracked)) state = moved.state;
  else moveTo(moved.state);
  const boundaryDraft = drafts.length - 1;
  const logs = tracking ? completedCandidates(before, moved.events, prefs) : [];
  let manualLog: ReturnType<typeof manualCandidate>;

  if (answer) {
    if (answer.choice === "discard" && state.sessionStart === prompt?.session) moveTo(stop(state, now));
    if (answer.choice === "trim") {
      transition(prompt!.at);
      transition(now);
    }
  } else if (held) {
    // The session choice takes priority over an ordinary Timer control.
  } else if (action === "toggle") {
    if (!tracked && before.status === "idle") write(start({ ...state, trackerId: null, fields: {}, comment: "" }, now));
    else if (
      state.status !== "idle" &&
      (before.status === "paused" || state.status === "running") &&
      (!tracked ||
        (state === before &&
          ((tracking && current.pending.length) ||
            (state.phase === server.phase && state.round === server.round && state.sessionStart === server.sessionStart))))
    ) {
      if (current.legacyPaused && current.server?.status === "idle" && before.status === "paused") write(resume(state, now));
      else transition(now);
    }
  } else if (action === "stop" && (!tracked || tracking)) {
    if (tracking) manualLog = manualCandidate(state, now, action, prefs);
    moveTo(stop(state, now));
  } else if (action === "skip" && (!tracked || tracking) && moved.state === before) {
    if (tracking) manualLog = manualCandidate(state, now, action, prefs);
    moveTo(skip(state, now, prefs));
  } else if (action && typeof action === "object" && "startTracker" in action && tracking && state.status === "idle") {
    const { tracker, editable } = tracking;
    if (!tracker || !canStartTracker(tracker, editable, action.startTracker)) throw new Error("Tracker unavailable for starting.");
    const { id, fields, comment } = action.startTracker;
    write(start({ ...state, trackerId: id, fields, comment, mode: tracker.defaultMode }, now));
  }

  const upgrade = current.upgradePatch && !current.pending.length ? mergeLegacyPatch(current.upgradePatch, sync.prefs) : undefined;
  let patch: TimerPreferencesPatch | undefined;
  if (action && typeof action === "object") {
    if ("autoStart" in action && prefs[action.autoStart] !== action.enabled) patch = { [action.autoStart]: action.enabled };
    if (state.status === "idle" && "mode" in action && state.mode !== action.mode) state = { ...state, mode: action.mode };
    if (
      state.status === "idle" &&
      "duration" in action &&
      Number.isInteger(action.minutes) &&
      action.minutes >= 1 &&
      action.minutes <= durationLimits[action.duration] &&
      prefs.durations[action.duration] !== action.minutes
    ) {
      patch = { durations: { [action.duration]: action.minutes } };
    }
  }

  if (upgrade?.patch)
    patch = {
      ...upgrade.patch,
      ...patch,
      ...((upgrade.patch.durations || patch?.durations) && { durations: { ...upgrade.patch.durations, ...patch?.durations } }),
    };
  if (patch) {
    const nextPrefs = mergeTimerPrefs(prefs, patch);
    if (followsUpdatedDurations(state, prefs.durations, nextPrefs.durations)) {
      // Revision zero is the default projection. The server has no saved idle row to rewrite.
      state = { ...state, durations: nextPrefs.durations, rev: state.rev ? state.rev + 1 : 0 };
    } else if (current.legacyPaused && !drafts.length && followsUpdatedDurations(server, prefs.durations, nextPrefs.durations)) {
      state = { ...state, rev: state.rev + 1 };
    }
    drafts.push({
      type: "timer.prefs.set",
      base: { prefs: current.pendingPrefs ? { commandId: current.pendingPrefs } : sync.prefsRevision },
      dependsOn: current.pendingPrefs ? [current.pendingPrefs] : [],
      payload: { id: "timer", input: patch },
      local: { prefsBase: prefs },
    });
    prefs = nextPrefs;
  }

  if (state === before && !patch && !drafts.length && !upgrade && !answer && prompt === current.prompt) return;
  const first = drafts[0];
  const previous = current.pending.at(-1);
  if (first && previous && !first.dependsOn.includes(previous)) first.dependsOn.push(previous);
  const completed = collectCompletions(current, moved.events);
  const phaseBase = !tracked && !manual && moved.state !== before ? (current.phaseBase ?? before) : manual && !tracked ? undefined : current.phaseBase;
  return {
    drafts,
    logs,
    boundaryDraft,
    manualLog,
    next: {
      ...completed,
      state,
      prefs,
      prompt: answer ? undefined : prompt,
      checkedPromptSession: answer && prompt?.kind === "max" ? prompt.session : current.checkedPromptSession,
      activity: answer ? { session: answer.prompt.session, at: now } : current.activity,
      phaseBase,
      upgradePatch: upgrade ? undefined : current.upgradePatch,
      legacyPaused: manual && drafts.length ? undefined : current.legacyPaused,
      shortLog: action ? undefined : current.shortLog,
      notice: upgrade?.overlap ? "conflict" : action ? undefined : current.notice,
    },
  };
}
