/** @param {number} at */
export function localTimerTime(at: number): string;
/** @param {string} value */
export function validTimerTime(value: string): boolean;
/** @param {string} start @param {string} end */
export function localSpan(start: string, end: string): number;
/** @param {TimerRange} range */
export function timerLogRangeInvalid({ start, end, focusMs }: TimerRange): boolean;
/** @param {Pick<TimerRange, "focusMs">} log @param {{ minMinutes: number }} tracker */
export function timerLogLongEnough({ focusMs }: Pick<TimerRange, "focusMs">, { minMinutes }: {
    minMinutes: number;
}): boolean;
/** @param {TimerRange & { durationMs: number }} log @param {boolean} askBeforeSaving @param {PromptTracker} [tracker] */
export function timerLogNeedsReview(log: TimerRange & {
    durationMs: number;
}, askBeforeSaving: boolean, tracker?: PromptTracker): boolean;
/** @param {TimerMode} mode @param {number} start @param {number} end @param {number} focusMs */
export function timerReviewDuration(mode: TimerMode, start: number, end: number, focusMs: number): number;
/** @param {number} focusMs */
export function timerReviewMinutes(focusMs: number): string;
/** @param {string} start @param {string} end @param {string} minutes
 * @returns {{ error: "endBeforeStart" | "logRange" } | { focusMs: number }}
 */
export function validateTimerReview(start: string, end: string, minutes: string): {
    error: "endBeforeStart" | "logRange";
} | {
    focusMs: number;
};
/** @param {PromptState} state @param {PromptTracker | undefined} tracker @param {PromptPreferences} prefs
 * @param {number} activity @param {number | null} [checkedSession]
 */
export function timerPromptSchedule(state: PromptState, tracker: PromptTracker | undefined, prefs: PromptPreferences, activity: number, checkedSession?: number | null): {
    maxAt?: undefined;
    idleSince?: undefined;
    idleAt?: undefined;
} | {
    maxAt: number | undefined;
    idleSince: number | undefined;
    idleAt: number | undefined;
};
/** @param {PromptState} state @param {number} now @param {PromptTracker | undefined} tracker
 * @param {PromptPreferences} prefs @param {number} activity @param {number | null} [checkedSession]
 * @returns {TimerSessionPrompt | null}
 */
export function reviewLimit(state: PromptState, now: number, tracker: PromptTracker | undefined, prefs: PromptPreferences, activity: number, checkedSession?: number | null): TimerSessionPrompt | null;
/** @param {number} minutes @param {string} [locale] */
export function formatTimerMinutes(minutes: number, locale?: string): string;
/** @typedef {{ start: string, end: string, focusMs: number }} TimerRange */
/** @typedef {"stopwatch" | "countdown" | "pomodoro"} TimerMode */
/** @typedef {{ status: "idle" | "running" | "paused", mode: TimerMode, sessionStart: number | null,
 * runningSince: number | null, phaseElapsed: number, pausedAt?: number | null, updatedAt: number }} PromptState
 */
/** @typedef {{ maxHours: number }} PromptTracker */
/** @typedef {{ idleMinutes: number }} PromptPreferences */
/** @typedef {{ session: number, at: number } & ({ kind: "idle" } | { kind: "max", duration: number })} TimerSessionPrompt */
export const TIMER_MINUTE: 60000;
export const TIMER_COMMENT_LIMIT: 2000;
export type TimerRange = {
    start: string;
    end: string;
    focusMs: number;
};
export type TimerMode = "stopwatch" | "countdown" | "pomodoro";
export type PromptState = {
    status: "idle" | "running" | "paused";
    mode: TimerMode;
    sessionStart: number | null;
    runningSince: number | null;
    phaseElapsed: number;
    pausedAt?: number | null;
    updatedAt: number;
};
export type PromptTracker = {
    maxHours: number;
};
export type PromptPreferences = {
    idleMinutes: number;
};
export type TimerSessionPrompt = {
    session: number;
    at: number;
} & ({
    kind: "idle";
} | {
    kind: "max";
    duration: number;
});
