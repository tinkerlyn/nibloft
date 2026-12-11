export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const MODES = ["pomodoro", "countdown", "stopwatch"];
export const PICKER_TYPES = ["select", "multi_select", "status", "relation", "person", "checkbox", "text", "number"];
export const durationLimits = { focus: 240, short: 120, long: 240, rounds: 12, countdown: 1440 };
export const defaults = {
  sound: true,
  notify: true,
  autoStartBreaks: true,
  autoStartFocus: false,
  askBeforeSaving: false,
  idleMinutes: 0,
  durations: { focus: 25, short: 5, long: 15, rounds: 4, countdown: 10 },
};

function sameDurations(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

export function followsUpdatedDurations(state, previous, next) {
  return state.status === "idle" && sameDurations(state.durations, previous) && !sameDurations(state.durations, next);
}

export function initialState(durations = defaults.durations) {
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

export function elapsed(state, now) {
  return state.phaseElapsed + (state.runningSince === null ? 0 : Math.max(0, now - state.runningSince));
}

function phaseLength(state) {
  return (state.mode === "pomodoro" ? state.durations[state.phase] : state.durations.countdown) * MINUTE;
}

export function remaining(state, now) {
  return Math.max(0, phaseLength(state) - elapsed(state, now));
}

export function start(state, now) {
  if (state.status !== "idle") return state;
  return { ...state, status: "running", sessionStart: now, phaseStartedAt: now, runningSince: now, updatedAt: now };
}

export function pause(state, now) {
  if (state.status !== "running") return state;
  const phaseElapsed = elapsed(state, now);
  return {
    ...state,
    status: "paused",
    runningSince: null,
    pausedAt: now,
    phaseElapsed,
    focusMs: state.mode === "pomodoro" ? state.focusMs : phaseElapsed,
    updatedAt: now,
  };
}

export function resume(state, now) {
  if (state.status !== "paused") return state;
  return { ...state, status: "running", phaseStartedAt: state.phaseStartedAt ?? now, runningSince: now, pausedAt: null, updatedAt: now };
}

export function reset(state, now) {
  return {
    ...initialState(state.durations),
    rev: state.rev,
    mode: state.mode,
    trackerId: state.trackerId,
    fields: state.fields,
    updatedAt: now,
  };
}

function stoppedAt(state, now) {
  return state.status === "paused" ? (state.pausedAt ?? state.updatedAt) : now;
}

export function entryFor(state, now, { phase = false } = {}) {
  if (!state.trackerId || state.sessionStart === null) return null;
  const end = stoppedAt(state, now);
  const spent = state.mode === "stopwatch" ? elapsed(state, end) : Math.min(phaseLength(state), elapsed(state, end));
  const focusing = state.mode !== "pomodoro" || state.phase === "focus";
  if (phase && !focusing) return null;
  const focusMs = (state.mode === "pomodoro" && !phase ? state.focusMs : 0) + (focusing ? spent : 0);
  if (!focusMs) return null;
  return {
    entryId: [state.sessionStart, state.trackerId, ...(phase ? ["focus", state.round] : [])].join(":"),
    trackerId: state.trackerId,
    start: phase ? (state.phaseStartedAt ?? Math.max(state.sessionStart, end - spent)) : state.sessionStart,
    end,
    focusMs,
    mode: state.mode,
    fields: { ...state.fields },
    comment: state.comment,
  };
}

export function isLongEnough(entry, tracker) {
  return entry.focusMs >= tracker.minMinutes * MINUTE;
}

export function stop(state, now, tracker) {
  if (state.status === "idle") return { state, entry: null };
  return { state: reset(state, now), entry: entryFor(state, now, { phase: state.mode === "pomodoro" && tracker?.pomodoroLog === "focus" }) };
}

export function skip(state, now, prefs, tracker) {
  if (state.mode !== "pomodoro" || state.status === "idle") return { state, entry: null };
  const focusing = state.phase === "focus";
  const phase = focusing ? (state.round % state.durations.rounds === 0 ? "long" : "short") : "focus";
  const running = focusing ? prefs.autoStartBreaks : prefs.autoStartFocus;
  const entry = focusing && tracker?.pomodoroLog === "focus" ? entryFor(state, now, { phase: true }) : null;
  return {
    entry,
    state: {
      ...state,
      phase,
      round: state.round + (focusing ? 0 : 1),
      status: running ? "running" : "paused",
      phaseStartedAt: running ? now : null,
      runningSince: running ? now : null,
      pausedAt: running ? null : now,
      phaseElapsed: 0,
      focusMs: state.focusMs + (focusing ? Math.min(elapsed(state, now), phaseLength(state)) : 0),
      updatedAt: now,
    },
  };
}

export function advance(state, now, prefs, tracker) {
  const events = [];
  const entries = [];
  if (state.mode === "stopwatch") return { state, events, entries };
  while (state.runningSince !== null && remaining(state, now) === 0) {
    const at = state.runningSince + Math.max(0, phaseLength(state) - state.phaseElapsed);
    const phase = state.mode === "countdown" ? "countdown" : state.phase;
    events.push({ type: "phaseEnd", phase, at });
    if (phase === "countdown") {
      const stopped = stop(state, at, tracker);
      if (stopped.entry) entries.push(stopped.entry);
      state = stopped.state;
    } else {
      // Allow the live clock a small scheduling margin. After catching up, wait at the cycle boundary.
      const cycleEnded = phase === "long" && (events.length > 1 || now - at >= 1000);
      const next = skip(state, at, cycleEnded ? { ...prefs, autoStartFocus: false } : prefs, tracker);
      if (next.entry) entries.push(next.entry);
      state = next.state;
    }
  }
  return { state, events, entries };
}

export function reviewLimit(state, now, tracker, prefs, activity, checkedSession) {
  if (!tracker || state.status === "idle" || state.sessionStart === null) return null;
  const duration = state.mode === "stopwatch" ? elapsed(state, now) : stoppedAt(state, now) - state.sessionStart;
  const max = tracker.maxHours * HOUR;
  if (max && duration >= max && checkedSession !== state.sessionStart) {
    return { session: state.sessionStart, at: now, kind: "max", duration };
  }
  if (state.mode !== "stopwatch" || state.status !== "running" || !prefs.idleMinutes) return null;
  const at = Math.max(state.runningSince, activity);
  return now - at >= prefs.idleMinutes * MINUTE ? { session: state.sessionStart, at, kind: "idle" } : null;
}

export function localSpan(start, end) {
  return Date.parse(end + "Z") - Date.parse(start + "Z");
}

export function clock(state, now) {
  const seconds = state.mode === "stopwatch" ? Math.floor(elapsed(state, now) / 1000) : Math.ceil(remaining(state, now) / 1000);
  const hh = Math.floor(seconds / 3600);
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatMinutes(minutes, locale) {
  const amount = Math.round(minutes);
  const unit = (value, name) => new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "short" }).format(value);
  const hours = Math.floor(amount / 60);
  const rest = amount % 60;
  if (!hours) return unit(rest, "minute");
  if (!rest) return unit(hours, "hour");
  return `${unit(hours, "hour")} ${unit(rest, "minute")}`;
}

export function localTime(at) {
  const date = new Date(at);
  return new Date(date.getTime() - date.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
}
