import type { AlertKind, TimerMode, TimerState } from "./clock";

export const phaseKey = {
  focus: "mobileTimer.focus",
  short: "mobileTimer.short",
  long: "mobileTimer.long",
  countdown: "mobileTimer.countdown",
} as const satisfies Record<AlertKind, string>;
export const modeKey = { pomodoro: "mobileTimer.pomodoro", countdown: "mobileTimer.countdown", stopwatch: "mobileTimer.stopwatch" } as const satisfies Record<
  TimerMode,
  string
>;

export function timerCaption(state: TimerState) {
  if (state.status === "paused") return "mobileTimer.paused";
  return state.mode === "pomodoro" && state.status !== "idle" ? phaseKey[state.phase] : modeKey[state.mode];
}

export const durationKey = {
  focus: phaseKey.focus,
  short: phaseKey.short,
  long: phaseKey.long,
  countdown: modeKey.countdown,
  rounds: "mobileTimer.roundsLabel",
} as const;

export function timerFeedbackKey(notice: string | undefined) {
  switch (notice) {
    case "conflict":
    case "updated":
      return "mobileTimer.conflict";
    case "disabled":
      return "mobileTimer.disabled";
    case "saveError":
      return "mobileTimer.saveError";
    default:
      return undefined;
  }
}
