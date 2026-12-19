import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseRow } from "../src/databases.js";
import {
  dependencyPath,
  dependencyRoute,
  isTimelineTick,
  timelineDays,
  timelineDependencies,
  timelineDragRange,
  timelineEditValue,
  timelineStart,
  timelineStep,
  timelineToday,
} from "../src/timeline.js";

test("moving a bar or one of its ends saves what the web timeline saved", () => {
  const range = { start: "2026-12-03", end: "2026-12-05" };
  assert.deepEqual(timelineEditValue(range, "move", 2), { start: "2026-12-05", end: "2026-12-07" });
  assert.deepEqual(timelineEditValue({ start: "2026-12-03T09:30", end: null }, "move", -1), { start: "2026-12-02T09:30", end: null });
  assert.deepEqual(timelineEditValue(range, "end", 3), { start: "2026-12-03", end: "2026-12-08" });
  // An end moved onto the start leaves a one-day date.
  assert.deepEqual(timelineEditValue(range, "end", -2), { start: "2026-12-03", end: null });
  assert.deepEqual(timelineEditValue(range, "start", 1), { start: "2026-12-04", end: "2026-12-05" });
  assert.deepEqual(timelineEditValue(range, "start", 2), { start: "2026-12-05", end: null });
  // A start moved past the end, no move at all, or no date: nothing to save.
  assert.equal(timelineEditValue(range, "start", 3), null);
  assert.equal(timelineEditValue(range, "move", 0), null);
  assert.equal(timelineEditValue(null, "move", 2), null);
});

test("a dragged bar is drawn where it will land, never inside out", () => {
  const range: [string, string] = ["2026-12-03", "2026-12-05"];
  assert.deepEqual(timelineDragRange(range, "move", 1), ["2026-12-04", "2026-12-06"]);
  assert.deepEqual(timelineDragRange(range, "end", -5), ["2026-12-03", "2026-12-03"]);
  assert.deepEqual(timelineDragRange(range, "start", 5), ["2026-12-05", "2026-12-05"]);
  assert.equal(timelineDragRange(range, "move", 0), range);
});

test("scales, stepping and labelled days", () => {
  assert.equal(timelineStart("2026-12-19"), "2026-12-12");
  assert.equal(timelineStep("2026-12-12", "week", 1), "2027-02-20");
  assert.equal(timelineStep("2026-12-12", "day", -1), "2026-11-21");
  assert.equal(timelineToday("2026-12-19", "month"), "2026-10-13");
  assert.equal(timelineDays("2026-12-12", "day").length, 42);
  assert.equal(timelineDays("2026-12-12", "month").at(-1), "2028-01-15");
  assert.equal(isTimelineTick("2026-12-21", "week", 1), true);
  assert.equal(isTimelineTick("2026-12-20", "week", 1), false);
  assert.equal(isTimelineTick("2026-12-20", "week", 0), true);
  assert.equal(isTimelineTick("2027-01-01", "month", 1), true);
});

test("dependency arrows keep the web's routes and lateness", () => {
  const room = dependencyRoute(100, 17, 140, 51);
  assert.equal(dependencyPath(room.points), "M100,17 H108 V51 H139");
  assert.equal(room.late, false);
  const tight = dependencyRoute(100, 17, 90, 85);
  assert.equal(dependencyPath(tight.points), "M100,17 H108 V51 H80 V85 H89");
  assert.equal(tight.late, true);
  const rows = [
    { id: "a", values: { b: ["c", "d"] } },
    { id: "c", values: { b: [] } },
  ] as unknown as DatabaseRow[];
  assert.deepEqual(timelineDependencies(rows, "b"), [
    { from: "a", to: "c" },
    { from: "a", to: "d" },
  ]);
});
