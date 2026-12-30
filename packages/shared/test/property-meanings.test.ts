import assert from "node:assert/strict";
import { test } from "node:test";
import { type DatabaseProperty, type PropertyConfig, propertyConfigSchema, STATUS_GROUPS } from "../src/databases.js";
import {
  canHoldOne,
  COLUMN_MEANINGS,
  featuresUsing,
  holdsOne,
  LINK_ROLES,
  type LinkRole,
  type PropertyMeaningSettings,
  propertyMeaningSettingsSchema,
  rolesOf,
  setPropertyMeaningInput,
  STATUS_CATEGORIES,
  withStoredMeaning,
} from "../src/property-meanings.js";
import { moveToGroup, newRowValues } from "../src/views.js";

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
  for (const value of [{ numberBy: null }, { single: false }, { meaning: [] }, { numberBy, single: true }]) assert(input(value));
  // A kind of link has its columns: it is switched on for the database (link-kinds.ts).
  assert(!input({ role: "parent" }));
});

test("the other side of a link's other side is the link itself", () => {
  for (const role of Object.keys(LINK_ROLES) as LinkRole[]) assert.equal(LINK_ROLES[LINK_ROLES[role].twin].twin, role);
});

test("there is one list of status categories, in workflow order", () => {
  assert.equal(STATUS_GROUPS, STATUS_CATEGORIES);
  assert.deepEqual([...STATUS_CATEGORIES], ["backlog", "todo", "in_progress", "done", "cancelled"]);
});

test("asking to keep the first entry is no change by itself", () => {
  assert(!input({ keep: "first" }));
  assert(!input({ single: true, keep: "last" }));
  assert(input({ single: true, keep: "first" }));
});

const column = (id: string, type: DatabaseProperty["type"], config: PropertyConfig = {}) => ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;

test("saved settings load as they were, with and without a meaning", () => {
  for (const config of [{}, { databaseId: "projects", twinPropertyId: "items" }, { single: true, meaning: ["task.assignee"] }]) {
    assert.deepEqual(propertyConfigSchema.parse(config), config);
  }
});

test("an ordinary change keeps the stored meaning, whatever it sends", () => {
  const saved: PropertyConfig = { single: true, meaning: ["task.assignee"] };
  assert.deepEqual(withStoredMeaning({}, saved), saved);
  assert.deepEqual(withStoredMeaning({ meaning: ["tracker.owner"] }, saved), saved);
  assert.deepEqual(withStoredMeaning({ single: true, meaning: ["task.due"], decimals: 2 }, {}), { decimals: 2 });
  assert.deepEqual(withStoredMeaning(saved), {});
});

test("one entry: chosen for people and plain relations, given by the kind of link, ignored elsewhere", () => {
  assert(canHoldOne(column("a", "person")) && canHoldOne(column("a", "relation")));
  assert(!canHoldOne(column("a", "relation", { role: "children" })) && !canHoldOne(column("a", "select")));
  assert(holdsOne(column("a", "person", { single: true })) && holdsOne(column("a", "relation", { role: "parent" })));
  assert(!holdsOne(column("a", "relation", { role: "children" })) && !holdsOne(column("a", "person")) && !holdsOne(column("a", "text", { single: true })));
});

test("a meaning that doesn't fit now counts as missing, with the reason", () => {
  const project = column("project", "relation", { databaseId: "projects", single: true, meaning: ["tracker.project"] });
  const read = (properties: DatabaseProperty[], space: string | undefined = "here") => {
    const { columns, unfit } = rolesOf({ workspaceId: "here", properties }, () => space);
    return [Object.keys(columns), unfit.map(({ problem }) => problem)];
  };
  assert.deepEqual(read([project]), [["tracker.project"], []]);
  assert.deepEqual(read([{ ...project, name: "Anything" }]), [["tracker.project"], []]);
  assert.deepEqual(read([project], "elsewhere"), [[], ["database"]]);
  assert.deepEqual(rolesOf({ workspaceId: "here", properties: [project] }, () => null).unfit[0]?.problem, "database");
  assert.deepEqual(read([{ ...project, config: { ...project.config, single: undefined } }]), [[], ["single"]]);
  assert.deepEqual(read([{ ...project, type: "text" }]), [[], ["type"]]);
  assert.deepEqual(read([project, { ...project, id: "second" }]), [[], ["twice", "twice"]]);
  assert.deepEqual(featuresUsing(column("a", "person", { meaning: ["task.assignee", "tracker.owner", "tracker.lead"] })), ["task", "tracker"]);
});

test("a card moved to another person replaces the one in a column with one entry", () => {
  const several = column("who", "person");
  const one = column("who", "person", { single: true });
  assert.deepEqual(moveToGroup(several, ["ada", "bob"], "ada", "cleo"), ["bob", "cleo"]);
  assert.deepEqual(moveToGroup(one, ["ada"], "ada", "cleo"), ["cleo"]);
  assert.deepEqual(moveToGroup(one, ["ada"], "bob", "cleo"), ["cleo"]);
});

test("a new row from a view filtered on two people starts with one, where one is all there is", () => {
  const start = (prop: DatabaseProperty) =>
    newRowValues(
      { properties: [prop], rows: [], me: "ada" },
      { filters: ["me", "bob"].map((value) => ({ propertyId: prop.id, operator: "contains" as const, value })) },
    ).values.who;
  assert.deepEqual(start(column("who", "person")), ["ada", "bob"]);
  assert.deepEqual(start(column("who", "person", { single: true })), ["ada"]);
});
