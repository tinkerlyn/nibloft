import { z } from "zod";

const destinationKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const mobileTimerLogDestination = z.strictObject({ accountId: destinationKey, databaseId: destinationKey, workspaceId: destinationKey });
export type MobileTimerLogDestination = z.infer<typeof mobileTimerLogDestination>;

export const mobileTimerDurations = z.strictObject({
  focus: z.int(),
  short: z.int(),
  long: z.int(),
  rounds: z.int(),
  countdown: z.int(),
});

export const mobileTimerPreferences = z.strictObject({
  sound: z.boolean(),
  notify: z.boolean(),
  autoStartBreaks: z.boolean(),
  autoStartFocus: z.boolean(),
  askBeforeSaving: z.boolean(),
  idleMinutes: z.int(),
  durations: mobileTimerDurations,
});

export const mobileTimerPreferencesPatch = mobileTimerPreferences.partial().extend({ durations: mobileTimerDurations.partial().optional() });
export type MobileTimerPreferences = z.infer<typeof mobileTimerPreferences>;

const instant = z.int().nonnegative();
export const mobileTimerState = z.object({
  rev: instant,
  status: z.enum(["idle", "running", "paused"]),
  mode: z.enum(["pomodoro", "countdown", "stopwatch"]),
  sessionStart: instant.nullable(),
  phaseStartedAt: instant.nullable().optional(),
  pausedAt: instant.nullable().optional(),
  runningSince: instant.nullable(),
  phaseElapsed: instant,
  focusMs: instant,
  phase: z.enum(["focus", "short", "long"]),
  round: z.int().positive(),
  durations: mobileTimerDurations,
  trackerId: z.string().nullable(),
  fields: z.record(z.string(), z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(z.string())])),
  comment: z.string(),
  writeId: z.string().optional(),
  updatedAt: instant,
});
export type MobileTimerState = z.infer<typeof mobileTimerState>;
