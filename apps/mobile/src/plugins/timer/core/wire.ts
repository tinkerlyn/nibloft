import { mobilePersonalCommandSchema, type MobilePersonalCommand } from "../../../reuse/contracts";
import { durationLimits, modes, type TimerState } from "./clock";
import type { LogCandidate } from "../tracking/model";
import type { TimerPreferences } from "./clock";
import type { DraftBinding } from "../../../teams/recovery/client";

export const timerRoutes = {
  "timer.start": "start",
  "timer.stop": "stop",
  "timer.log": "log",
  "timer.pause": "pause",
  "timer.resume": "resume",
  "timer.prefs.set": "prefs",
} as const;

export type TimerCommand = Extract<MobilePersonalCommand, { type: keyof typeof timerRoutes }>;
export type TimerDraft = TimerCommand extends infer C ? (C extends TimerCommand ? Omit<C, "id"> : never) : never;
export type TimerPreferencesPatch = Extract<TimerCommand, { type: "timer.prefs.set" }>["payload"]["input"];
export type TimerIntent = Pick<TimerState, "sessionStart" | "phase" | "round">;
export type TimerEffect = {
  prefsBase?: TimerPreferences;
  intent?: TimerIntent;
  trackedState?: boolean;
  log?: {
    prerequisite?: string;
    promptSession?: number;
    retry?: boolean;
    renewed?: boolean;
    reviewEdited?: boolean;
    unsupportedReviewShown?: boolean;
    deliveryUnconfirmed?: boolean;
    review?: boolean;
    candidate?: LogCandidate;
    sessionStart?: number;
    trackerName?: string;
    endedElsewhere?: boolean;
    workspaceGrant?: boolean;
    originUnverified?: boolean;
    recovery?: DraftBinding;
    recovered?: true;
  };
};
export type PlannedTimerDraft = TimerDraft & { local?: TimerEffect };

export function isTimerCommand(command: { type: string }): command is TimerCommand {
  return Object.hasOwn(timerRoutes, command.type);
}

export function usesTimerSync(command: TimerCommand) {
  return command.type !== "timer.start" && command.type !== "timer.stop";
}

export function parseTimerCommand(value: TimerCommand): TimerCommand {
  const command = mobilePersonalCommandSchema.parse(value.type === "timer.prefs.set" ? value : { ...value, payload: { ...value.payload, id: value.id } });
  if (!isTimerCommand(command)) throw new Error("Invalid Timer command.");
  return command;
}

/** The device API returns the browser's persisted state, including optional fields from older instances. */
export function readTimerState(value: unknown): TimerState {
  const state = value as Partial<TimerState> | null;
  const instant = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  const nullable = (x: unknown) => x === null || instant(x);
  if (
    !state ||
    !["idle", "paused", "running"].includes(state.status ?? "") ||
    !state.mode ||
    !modes.includes(state.mode) ||
    !["focus", "short", "long"].includes(state.phase ?? "") ||
    ![state.rev, state.round, state.phaseElapsed, state.focusMs, state.updatedAt].every(instant) ||
    !state.round ||
    ![state.sessionStart, state.runningSince].every(nullable) ||
    (state.phaseStartedAt !== undefined && !nullable(state.phaseStartedAt)) ||
    (state.pausedAt !== undefined && !nullable(state.pausedAt)) ||
    (state.status === "running") !== (state.runningSince !== null) ||
    (state.status === "idle") !== (state.sessionStart === null) ||
    (state.trackerId !== null && typeof state.trackerId !== "string") ||
    !state.fields ||
    typeof state.fields !== "object" ||
    Array.isArray(state.fields) ||
    typeof state.comment !== "string" ||
    !state.durations ||
    Object.entries(durationLimits).some(([key, limit]) => {
      const amount = state.durations?.[key as keyof TimerState["durations"]];
      return !amount || !instant(amount) || amount > limit;
    })
  ) {
    throw new Error("Invalid server Timer state.");
  }
  return state as TimerState;
}
