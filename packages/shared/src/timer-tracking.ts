import { z } from "zod";
import type { DatabaseProperty } from "./databases.js";

const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const trackerModes = ["pomodoro", "countdown", "stopwatch"] as const;
export const trackerPickerTypes = ["select", "multi_select", "status", "relation", "person", "checkbox", "text", "number"] as const;
export const trackerPresetExclusions = ["title", "file", "created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id", "rollup", "formula"];
export const trackerInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  icon: z.string().trim().max(24).default("⏱️"),
  databaseId: key,
  whenProperty: key,
  durationProperty: key.nullable().default(null),
  durationUnit: z.enum(["minutes", "hours"]).default("minutes"),
  commentProperty: key.nullable().default("title"),
  modeProperty: key.nullable().default(null),
  pickers: z
    .array(z.object({ propertyId: key, required: z.boolean().default(false) }))
    .max(4)
    .default([]),
  presets: z.record(key, z.string().max(2000)).default({}),
  pomodoroLog: z.enum(["session", "focus"]).default("session"),
  defaultMode: z.enum(trackerModes).default("pomodoro"),
  minMinutes: z.number().min(0).max(1440).default(1),
  maxHours: z.number().min(0.1).max(168).default(8),
});
export const trackerSchema = trackerInputSchema.extend({ id: key });
export type TimerTracker = z.infer<typeof trackerSchema>;
export const trackerFieldsSchema = z
  .record(key, z.union([z.null(), z.boolean(), z.number(), z.string().max(2000), z.array(z.string().max(100)).max(30)]))
  .refine((value) => Object.keys(value).length <= 4);
export type TrackerFields = z.infer<typeof trackerFieldsSchema>;

export function trackerColumnsValid(tracker: TimerTracker, properties: Pick<DatabaseProperty, "id" | "type" | "config">[], checkPresets = true) {
  const has = (id: string, types: readonly string[]) => properties.some((property) => property.id === id && types.includes(property.type));
  const mapped = [
    tracker.whenProperty,
    tracker.durationProperty,
    tracker.commentProperty === "title" ? null : tracker.commentProperty,
    tracker.modeProperty,
    ...tracker.pickers.map(({ propertyId }) => propertyId),
  ].filter(Boolean);
  return (
    new Set(mapped).size === mapped.length &&
    properties.some((p) => p.id === tracker.whenProperty && p.type === "date" && p.config.includeTime === true) &&
    (!tracker.durationProperty || has(tracker.durationProperty, ["number"])) &&
    (!tracker.commentProperty || tracker.commentProperty === "title" || has(tracker.commentProperty, ["text"])) &&
    (!tracker.modeProperty || has(tracker.modeProperty, ["select"])) &&
    tracker.pickers.every(({ propertyId }) => has(propertyId, trackerPickerTypes)) &&
    (!checkPresets || Object.keys(tracker.presets).every((id) => properties.some((p) => p.id === id && !trackerPresetExclusions.includes(p.type))))
  );
}

export function trackerFieldsReady(tracker: TimerTracker, fields: TrackerFields) {
  return tracker.pickers.every(({ propertyId, required }) => {
    if (!required) return true;
    if (!Object.hasOwn(fields, propertyId)) return Boolean(tracker.presets[propertyId]);
    const value = fields[propertyId];
    return value != null && (Array.isArray(value) ? value.length > 0 : typeof value !== "string" || value.trim() !== "");
  });
}

export function timerRunKey(session: number, trackerId: string, focusRound?: number) {
  return focusRound === undefined ? `${session}:${trackerId}` : `${session}:${trackerId}:focus:${focusRound}`;
}

// Browser entries append the state-write ID. That ID differs between competing clients.
export function readTimerRunKey(value: unknown, trackerId: unknown, browser = false) {
  if (typeof value !== "string" || typeof trackerId !== "string" || !key.safeParse(trackerId).success) return;
  const [session, tracker, phase, round, writeId, extra] = value.split(":");
  if (tracker !== trackerId || !session || !/^\d{1,16}$/.test(session) || !Number.isSafeInteger(Number(session)) || extra !== undefined) return;
  if (
    phase === "focus" &&
    round &&
    /^[1-9]\d{0,15}$/.test(round) &&
    Number.isSafeInteger(Number(round)) &&
    (writeId === undefined || (browser && key.safeParse(writeId).success))
  )
    return timerRunKey(Number(session), tracker, Number(round));
  if (round === undefined && (phase === undefined || (browser && key.safeParse(phase).success))) return timerRunKey(Number(session), tracker);
}
