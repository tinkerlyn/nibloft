import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES, tIn } from "../src/i18n/index.js";
import { COLUMN_MEANINGS } from "../src/property-meanings.js";
import { usesOfColumn } from "../src/task-columns.js";
import {
  createTrackerInput,
  endsInTracker,
  isWorthSaying,
  pauseText,
  setTrackerColumnInput,
  TRACKER_MEANINGS,
  TRACKER_PARTS,
  updateTrackerInput,
  type PauseReason,
  type TrackerDatabaseInfo,
} from "../src/trackers.js";

const en: Parameters<typeof pauseText>[1] = (key, params) => tIn("en", key, params);

test("relations of a tracker point to one of its databases, and nothing else does", () => {
  for (const part of TRACKER_PARTS)
    for (const { meaning, to } of TRACKER_MEANINGS[part])
      assert.equal((COLUMN_MEANINGS[meaning].types as readonly string[]).includes("relation"), !!to, meaning);
});

test("a tracker needs work items and projects, and is changed part by part", () => {
  const fits = (schema: typeof createTrackerInput | typeof updateTrackerInput, value: unknown) => schema.safeParse(value).success;
  assert(fits(createTrackerInput, { items: "a", projects: "b" }));
  assert(fits(createTrackerInput, { items: "a", projects: "b", sprints: null, releases: "c" }));
  for (const value of [{ items: "a" }, { items: "a", projects: null }, { items: "a", projects: "b", goals: "c" }]) assert(!fits(createTrackerInput, value));
  assert(fits(updateTrackerInput, { sprints: null }));
  for (const value of [{}, { projects: null }]) assert(!fits(updateTrackerInput, value));
});

test("a meaning is chosen in the database it belongs to", () => {
  const fits = (part: string, meaning: string) => setTrackerColumnInput.safeParse({ part, meaning, propertyId: null }).success;
  assert(fits("items", "tracker.sprint") && fits("releases", "tracker.owner") && fits("initiatives", "tracker.owner"));
  assert(!fits("projects", "tracker.sprint") && !fits("items", "task.status") && !fits("goals", "tracker.owner"));
});

test("a pause says what is missing and what rests, in every language", () => {
  const sprint = { part: "items", meaning: "tracker.sprint" } as const;
  assert.equal(
    pauseText({ ...sprint, reason: "deleted", name: "Sprint" }, en),
    "The column “Sprint” was deleted. Choose another. Sprints are paused until then.",
  );
  assert.equal(pauseText({ part: "items", meaning: "tracker.estimate", reason: "retyped", name: "Points" }, en).includes("paused"), false);
  const reasons: PauseReason[] = ["no_database", "trashed", "moved", "none", "deleted", "retyped", "outside", "type", "single", "database", "twice"];
  for (const locale of LOCALES)
    for (const reason of reasons)
      assert.match(
        pauseText({ ...sprint, reason, name: "X" }, (key, params) => tIn(locale, key, params)),
        /^[^{}]+\. [^{}]+\.$/,
        `${locale} ${reason}`,
      );
});

test("a column that nobody chose is said only if something else rests without it", () => {
  const said = (part: "items" | "sprints", meaning: "tracker.sprint" | "tracker.estimate" | "tracker.sprint_dates", reason: PauseReason) =>
    isWorthSaying({ part, meaning, reason });
  assert(said("items", "tracker.sprint", "none") && said("sprints", "tracker.sprint_dates", "none") && said("items", "tracker.estimate", "deleted"));
  assert(!said("items", "tracker.estimate", "none"));
});

test("what ends with a column names its tracker, and nothing where it is known to be in none", () => {
  const tracker: TrackerDatabaseInfo = {
    part: "items",
    title: "Web",
    columns: [{ meaning: "tracker.sprint", column: { id: "s", name: "Cycle" }, fitting: [] }],
  };
  const ends = endsInTracker(tracker, "s", en);
  assert.deepEqual(ends, ["The tracker “Web” uses this column as “Sprint”. That stops until another column is chosen. Sprints are paused until then."]);
  assert.deepEqual(endsInTracker(tracker, "other", en), []);
  const column = { config: { meaning: ["tracker.sprint" as const] } };
  assert.deepEqual(usesOfColumn(column, en, ends), ends);
  assert.deepEqual(usesOfColumn(column, en, []), []);
  assert.equal(usesOfColumn(column, en).length, 1);
});
