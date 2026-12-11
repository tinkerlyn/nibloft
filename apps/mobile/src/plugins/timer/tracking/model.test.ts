import { readTimerRunKey, trackerColumnsValid, trackerSchema, type DatabaseProperty } from "../../../reuse/timer";
import { describe, expect, it } from "vitest";
import { advance, defaults, initialState, MINUTE, pause, start } from "../core/clock";
import { canStartTracker, completedCandidates, isShortTimerLog, manualCandidate, resolveLogCandidate } from "./model";

const at = Date.parse("2026-03-20T14:00:15Z");
const base = trackerSchema.parse({ id: "work", name: "Work", databaseId: "db", whenProperty: "when", durationProperty: "duration", minMinutes: 0 });
const columns: Pick<DatabaseProperty, "id" | "type" | "config">[] = [
  { id: "when", type: "date", config: { includeTime: true } },
  { id: "day", type: "date", config: {} },
  { id: "duration", type: "number", config: {} },
  { id: "text", type: "text", config: {} },
  { id: "mode", type: "select", config: {} },
  { id: "file", type: "file", config: {} },
];

describe("tracker mappings", () => {
  it("allows all distinct supported mappings and presets", () => {
    expect(trackerColumnsValid({ ...base, commentProperty: "text", modeProperty: "mode", presets: { duration: "1" } }, columns)).toBe(true);
  });

  it.each([
    ["date-only", { whenProperty: "day" }],
    ["duplicate", { durationProperty: null, commentProperty: "text", pickers: [{ propertyId: "text", required: false }] }],
    ["invalid duration", { durationProperty: "text" }],
    ["invalid comment", { commentProperty: "duration" }],
    ["invalid mode", { modeProperty: "duration" }],
    ["invalid picker", { pickers: [{ propertyId: "file", required: false }] }],
    ["excluded preset", { presets: { file: "x" } }],
  ])("rejects a %s mapping", (_, patch) => {
    expect(trackerColumnsValid(trackerSchema.parse({ ...base, ...patch }), columns)).toBe(false);
  });

  it("enforces input bounds and live edit access before the tracker starts", () => {
    const tracker = { ...base, pickers: [{ propertyId: "text", required: true }] };
    const start = { id: tracker.id, fields: { text: "work" }, comment: "" };
    expect(canStartTracker(tracker, true, start)).toBe(true);
    expect(canStartTracker(tracker, false, start)).toBe(false);
    expect(canStartTracker(undefined, true, start)).toBe(false);
    expect(canStartTracker(tracker, true, { ...start, id: "someone-elses" })).toBe(false);
    expect(canStartTracker(tracker, true, { ...start, fields: {} })).toBe(false);
    expect(canStartTracker(tracker, true, { ...start, fields: { text: "x".repeat(2001) } })).toBe(false);
    expect(canStartTracker(tracker, true, { ...start, fields: { text: "work", file: "another column" } })).toBe(false);
    expect(canStartTracker({ ...tracker, presets: { text: "work" } }, true, { ...start, fields: {} })).toBe(true);
    expect(canStartTracker({ ...tracker, presets: { text: "work" } }, true, { ...start, fields: { text: null } })).toBe(false);
    expect(trackerSchema.safeParse({ ...tracker, minMinutes: 1441 }).success).toBe(false);
    expect(trackerSchema.safeParse({ ...tracker, maxHours: 0 }).success).toBe(false);
  });
});

it("uses the same logical key for browser and iPad with or without a focus round", () => {
  for (const suffix of ["", ":focus:12"]) {
    expect(readTimerRunKey(at + ":work" + suffix + ":browser", "work", true)).toBe(at + ":work" + suffix);
    expect(readTimerRunKey(at + ":work" + suffix, "work")).toBe(at + ":work" + suffix);
    expect(readTimerRunKey(at + ":different" + suffix, "work")).toBeUndefined();
  }
});

it("logs the browser's focus interval once at its end, and observes the minimum duration", () => {
  const running = start({ ...initialState({ ...defaults.durations, focus: 1 }), trackerId: base.id }, at);
  const tracker = { ...base, pomodoroLog: "focus" as const };
  const advanced = advance(running, at + MINUTE, defaults);
  const [candidate] = completedCandidates(running, advanced.events, defaults);
  expect(resolveLogCandidate(candidate!, tracker)).toMatchObject({ runKey: at + ":work:focus:1", focusMs: MINUTE });
  const short = resolveLogCandidate(candidate!, { ...tracker, minMinutes: 2 });
  expect(isShortTimerLog(short!, { ...tracker, minMinutes: 2 })).toBe(true);
  expect(resolveLogCandidate(candidate!, base)).toBeUndefined();
  const stopped = manualCandidate(advanced.state, at + MINUTE, "stop", defaults)!;
  expect(resolveLogCandidate(stopped, tracker)).toBeUndefined();
  expect(resolveLogCandidate(stopped, base)).toMatchObject({ runKey: at + ":work", focusMs: MINUTE });
});

it("reuses the focus claim if a paused phase is skipped or stopped", () => {
  const running = start({ ...initialState(), trackerId: base.id }, at);
  const paused = pause(running, at + 42_345);
  const tracker = { ...base, pomodoroLog: "focus" as const };
  const skipped = resolveLogCandidate(manualCandidate(paused, at + 123_456, "skip", defaults)!, tracker);
  expect(skipped).toMatchObject({ runKey: at + ":work:focus:1", focusMs: 42_345 });
  expect(resolveLogCandidate(manualCandidate(paused, at + 234_567, "stop", defaults)!, tracker)).toEqual(skipped);
});
