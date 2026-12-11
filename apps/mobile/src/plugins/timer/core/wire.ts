import { mobilePersonalCommandSchema, type MobilePersonalCommand } from "../../../reuse/contracts";
import { durationLimits, modes, type TimerState } from "./clock";

export type TimerCommand = Extract<MobilePersonalCommand, { type: "timer.start" | "timer.stop" }>;

export function isTimerCommand(command: { type: string }): command is TimerCommand {
  return command.type === "timer.start" || command.type === "timer.stop";
}

export function parseTimerCommand(value: TimerCommand): TimerCommand {
  const command = mobilePersonalCommandSchema.parse({ ...value, payload: { ...value.payload, id: value.id } });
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
