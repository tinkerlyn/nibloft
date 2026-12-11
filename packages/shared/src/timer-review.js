// @ts-check

/** @typedef {{ start: string, end: string, focusMs: number }} TimerRange */
/** @typedef {"stopwatch" | "countdown" | "pomodoro"} TimerMode */
/** @typedef {{ status: "idle" | "running" | "paused", mode: TimerMode, sessionStart: number | null,
 * runningSince: number | null, phaseElapsed: number, pausedAt?: number | null, updatedAt: number }} PromptState
 */
/** @typedef {{ maxHours: number }} PromptTracker */
/** @typedef {{ idleMinutes: number }} PromptPreferences */
/** @typedef {{ session: number, at: number } & ({ kind: "idle" } | { kind: "max", duration: number })} TimerSessionPrompt */

export const TIMER_MINUTE = 60_000;
export const TIMER_COMMENT_LIMIT = 2000;

/** @param {number} at */
export function localTimerTime(at) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * TIMER_MINUTE).toISOString().slice(0, 16);
}

/** @param {string} value */
export function validTimerTime(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
  const date = new Date(value + "Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value;
}

/** @param {string} start @param {string} end */
export function localSpan(start, end) {
  return Date.parse(end + "Z") - Date.parse(start + "Z");
}

/** @param {TimerRange} range */
export function timerLogRangeInvalid({ start, end, focusMs }) {
  return localSpan(start, end) < focusMs;
}

/** @param {Pick<TimerRange, "focusMs">} log @param {{ minMinutes: number }} tracker */
export function timerLogLongEnough({ focusMs }, { minMinutes }) {
  return focusMs >= minMinutes * TIMER_MINUTE;
}

/** @param {TimerRange & { durationMs: number }} log @param {boolean} askBeforeSaving @param {PromptTracker} [tracker] */
export function timerLogNeedsReview(log, askBeforeSaving, tracker) {
  return askBeforeSaving || timerLogRangeInvalid(log) || (!!tracker && log.durationMs >= tracker.maxHours * 60 * TIMER_MINUTE);
}

/** @param {TimerMode} mode @param {number} start @param {number} end @param {number} focusMs */
export function timerReviewDuration(mode, start, end, focusMs) {
  return mode === "stopwatch" ? focusMs : end - start;
}

/** @param {number} focusMs */
export function timerReviewMinutes(focusMs) {
  return String(Number((focusMs / TIMER_MINUTE).toFixed(6)));
}

/** @param {string} start @param {string} end @param {string} minutes
 * @returns {{ error: "endBeforeStart" | "logRange" } | { focusMs: number }}
 */
export function validateTimerReview(start, end, minutes) {
  const span = localSpan(start, end);
  if (!validTimerTime(start) || !validTimerTime(end) || span < 0) return { error: "endBeforeStart" };
  const decimal = minutes.trim().replace(",", ".");
  const amount = Number(decimal);
  const focusMs = Math.round(amount * TIMER_MINUTE);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(decimal) || amount < 0 || focusMs > span) {
    return { error: "logRange" };
  }
  return { focusMs };
}

/** @param {PromptState} state @param {PromptTracker | undefined} tracker @param {PromptPreferences} prefs
 * @param {number} activity @param {number | null} [checkedSession]
 */
export function timerPromptSchedule(state, tracker, prefs, activity, checkedSession) {
  if (!tracker || state.status === "idle" || state.sessionStart === null) return {};
  const { sessionStart, runningSince, phaseElapsed } = state;
  const max = tracker.maxHours * 60 * TIMER_MINUTE;
  const stoppedAt = state.pausedAt ?? state.updatedAt;
  const maxAt =
    state.mode === "stopwatch"
      ? runningSince === null
        ? phaseElapsed >= max
          ? stoppedAt
          : undefined
        : runningSince + Math.max(0, max - phaseElapsed)
      : runningSince === null && stoppedAt - sessionStart < max
        ? undefined
        : sessionStart + max;
  const idleSince = state.mode === "stopwatch" && runningSince !== null && prefs.idleMinutes ? Math.max(runningSince, activity) : undefined;
  return {
    maxAt: max && checkedSession !== sessionStart ? maxAt : undefined,
    idleSince,
    idleAt: idleSince === undefined ? undefined : idleSince + prefs.idleMinutes * TIMER_MINUTE,
  };
}

/** @param {PromptState} state @param {number} now @param {PromptTracker | undefined} tracker
 * @param {PromptPreferences} prefs @param {number} activity @param {number | null} [checkedSession]
 * @returns {TimerSessionPrompt | null}
 */
export function reviewLimit(state, now, tracker, prefs, activity, checkedSession) {
  if (state.sessionStart === null) return null;
  const { maxAt, idleAt, idleSince } = timerPromptSchedule(state, tracker, prefs, activity, checkedSession);
  if (maxAt !== undefined && now >= maxAt) {
    const end = state.status === "paused" ? (state.pausedAt ?? state.updatedAt) : now;
    const active = state.phaseElapsed + (state.runningSince === null ? 0 : Math.max(0, now - state.runningSince));
    const duration = timerReviewDuration(state.mode, state.sessionStart, end, active);
    return { session: state.sessionStart, at: now, kind: "max", duration };
  }
  return idleSince !== undefined && idleAt !== undefined && now >= idleAt ? { session: state.sessionStart, at: idleSince, kind: "idle" } : null;
}

/** @param {number} minutes @param {string} [locale] */
export function formatTimerMinutes(minutes, locale) {
  const amount = Math.round(minutes);
  /** @param {number} value @param {string} name */
  const unit = (value, name) => new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "short" }).format(value);
  const hours = Math.floor(amount / 60);
  const rest = amount % 60;
  if (!hours) return unit(rest, "minute");
  if (!rest) return unit(hours, "hour");
  return `${unit(hours, "hour")} ${unit(rest, "minute")}`;
}
