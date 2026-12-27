import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS_GROUPS } from "../src/databases.js";
import {
  COLUMN_MEANINGS,
  LINK_ROLES,
  type LinkRole,
  type PropertyMeaningSettings,
  propertyMeaningSettingsSchema,
  setPropertyMeaningInput,
  STATUS_CATEGORIES,
} from "../src/property-meanings.js";

const stored = (value: unknown) => propertyMeaningSettingsSchema.safeParse(value).success;
const input = (value: unknown) => setPropertyMeaningInput.safeParse(value).success;
const numberBy = { relationPropertyId: "project", keyPropertyId: "key" };

test("settings come back from JSON and parsing as they were", () => {
  const settings: PropertyMeaningSettings[] = [
    {},
    { numberBy },
    { numberBy: { ...numberBy, prefix: "TASK" } },
    { single: true, meaning: ["tracker.project"] },
    { role: "duplicates" },
    { meaning: Object.keys(COLUMN_MEANINGS).slice(0, 8) as PropertyMeaningSettings["meaning"] },
  ];
  for (const value of settings) assert.deepEqual(propertyMeaningSettingsSchema.parse(JSON.parse(JSON.stringify(value))), value);
});

test("what isn't set is absent in the stored form", () => {
  for (const value of [{ single: false }, { meaning: [] }, { numberBy: null }, { role: null }]) assert(!stored(value));
});

test("unknown keys, meanings and roles are refused", () => {
  for (const value of [
    { extra: 1 },
    { numberBy: { ...numberBy, extra: 1 } },
    { numberBy: { relationPropertyId: "project" } },
    { numberBy: { ...numberBy, prefix: "1A" } },
    { role: "sibling" },
    { meaning: ["tracker.mood"] },
    { meaning: ["task.due", "task.due"] },
    { meaning: Object.keys(COLUMN_MEANINGS).slice(0, 9) },
  ]) {
    assert(!stored(value));
    assert(!input(value));
  }
});

test("the input changes something, and can take each setting away", () => {
  assert(!input({}));
  assert(!input({ single: undefined }));
  for (const value of [{ numberBy: null }, { single: false }, { role: null }, { meaning: [] }, { numberBy, single: true }]) assert(input(value));
});

test("the other side of a link's other side is the link itself", () => {
  for (const role of Object.keys(LINK_ROLES) as LinkRole[]) assert.equal(LINK_ROLES[LINK_ROLES[role].twin].twin, role);
});

test("the categories hold today's status groups, in their order", () => {
  assert.deepEqual(
    STATUS_CATEGORIES.filter((category) => (STATUS_GROUPS as readonly string[]).includes(category)),
    [...STATUS_GROUPS],
  );
});
