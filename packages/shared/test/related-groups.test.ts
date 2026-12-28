import assert from "node:assert/strict";
import test from "node:test";
import {
  canMoveBetweenGroups,
  groupRows,
  moveToGroup,
  newRowValues,
  relatedGroupsOf,
  relatedGroupsSchema,
  takesDroppedRows,
  viewConfigSchema,
  type DatabaseProperty,
  type DatabaseRow,
  type RelatedGroupRows,
  type ViewContext,
} from "../src/index.js";

const relation = (id: string, config = {}): DatabaseProperty => ({ id, name: id, type: "relation", position: 0, config: { databaseId: "sprints", ...config } });
const sprint = relation("sprint");
const single = relation("single", { single: true });
const parent = relation("parent", { databaseId: "tasks", role: "parent" });
const row = (title: string, values: DatabaseRow["values"] = {}) => ({ id: title, title, icon: null, pageType: "document", values }) as DatabaseRow;
const named = (title: string, databaseId = "sprints") => ({ title, icon: null, databaseId });
const target = (id: string, title: string) => ({ id, title, icon: null });
const ctx = (rows: DatabaseRow[], related: ViewContext["related"] = {}): ViewContext => ({
  properties: [sprint, single, parent],
  rows,
  people: {},
  related,
  rollupTargets: {},
  locale: "en",
});
const shown = (groups: ReturnType<typeof groupRows>) => groups.map((g) => [g.key, g.label, g.rows.map(({ title }) => title)]);

const rows = [row("A", { sprint: ["one"] }), row("B", { sprint: ["one", "two"] }), row("C")];
const cells = ctx(rows, { one: named("Sprint 1"), two: named("Autumn") });
const targets = [target("three", "Sprint 3"), target("one", "Sprint 1"), target("two", "Autumn"), target("four", "")];

test("without the related rows, the groups are those of the cells, as before", () => {
  assert.deepEqual(groupRows(sprint, rows, cells), [
    { key: "two", label: "Autumn", rows: [rows[1]] },
    { key: "one", label: "Sprint 1", rows: [rows[0], rows[1]] },
    { key: "", label: "No sprint", rows: [rows[2]] },
  ]);
});

test("groups follow the related rows: with empty ones, without them, or only those listed", () => {
  const groups = (related: Partial<RelatedGroupRows>, order?: string[]) => shown(groupRows(sprint, rows, cells, order, { rows: targets, ...related }));
  const [one, two, none] = [
    ["one", "Sprint 1", ["A", "B"]],
    ["two", "Autumn", ["B"]],
    ["", "No sprint", ["C"]],
  ];
  assert.deepEqual(groups({ empty: true }), [["three", "Sprint 3", []], one, two, ["four", "Untitled", []], none]);
  assert.deepEqual(groups({}), [one, two, none]);
  // Those beyond the ones asked for so far come after them; with a filter they aren't shown.
  assert.deepEqual(groups({ rows: [targets[0]!, targets[2]!], empty: true }), [["three", "Sprint 3", []], two, one, none]);
  assert.deepEqual(groups({ rows: [targets[0]!, targets[2]!], empty: true, only: true }), [["three", "Sprint 3", []], two, none]);
  // The order of the view comes first; a new row keeps its place among the others.
  assert.deepEqual(
    groups({ empty: true }, ["", "two", "one"]).map(([key]) => key),
    ["three", "", "two", "four", "one"],
  );
});

test("a hidden or trashed related row is no group: its card has no value", () => {
  // The server takes both out of the cells; an empty cell and a cell emptied so are the same.
  const cut = [row("A", { sprint: null }), row("B", { sprint: ["two"] }), row("C")];
  assert.deepEqual(shown(groupRows(sprint, cut, ctx(cut, cells.related), ["one", "two"], { rows: [targets[2]!], empty: true })), [
    ["two", "Autumn", ["B"]],
    ["", "No sprint", ["A", "C"]],
  ]);
});

test("rows of the same database are groups too", () => {
  const items = [row("Epic"), row("Task", { parent: ["Epic"] })];
  const own = ctx(items, { Epic: named("Epic", "tasks") });
  assert.deepEqual(shown(groupRows(parent, items, own, null, { rows: items })), [
    ["Epic", "Epic", ["Task"]],
    ["", "No parent", ["Epic"]],
  ]);
  assert.deepEqual(
    shown(groupRows(parent, items, own, null, { rows: items, empty: true })).map(([key]) => key),
    ["Epic", "Task", ""],
  );
});

test("a row moved to another group changes the one entry it left", () => {
  assert.deepEqual(moveToGroup(sprint, ["one", "two"], "one", "three"), ["two", "three"]);
  assert.deepEqual(moveToGroup(sprint, ["one", "two"], "", "three"), ["one", "two", "three"]);
  assert.deepEqual(moveToGroup(sprint, ["one", "two"], "one", ""), ["two"]);
  assert.deepEqual(moveToGroup(sprint, ["one", "two"], "one", "two"), ["two"]);
  assert.deepEqual(moveToGroup(sprint, null, "", "three"), ["three"]);
  for (const prop of [single, parent]) {
    assert.deepEqual(moveToGroup(prop, ["one"], "one", "two"), ["two"]);
    // Also when it holds more than it should.
    assert.deepEqual(moveToGroup(prop, ["one", "two"], "one", "three"), ["three"]);
    assert.deepEqual(moveToGroup(prop, ["one"], "one", ""), []);
  }
});

test("a new row belongs to its column and its row of columns", () => {
  const filter = (propertyId: string) => ({ filters: [{ propertyId, operator: "contains" as const, rowIds: ["one"] }] });
  const place = [
    { prop: sprint, key: "two" },
    { prop: single, key: "three" },
  ];
  assert.deepEqual(newRowValues(cells, {}, place), { values: {}, links: { sprint: ["two"], single: ["three"] } });
  assert.deepEqual(newRowValues(cells, filter("sprint"), place).links, { sprint: ["one", "two"], single: ["three"] });
  // With "one entry only" the column counts, not another row the view is filtered on.
  assert.deepEqual(newRowValues(cells, filter("single"), place).links, { sprint: ["two"], single: ["three"] });
  assert.deepEqual(newRowValues(cells, filter("single"), { prop: single, key: "" }).links, { single: ["one"] });
  const state: DatabaseProperty = {
    id: "state",
    name: "state",
    type: "select",
    position: 0,
    config: { options: [{ id: "open", name: "Open", color: "gray" }] },
  };
  assert.deepEqual(newRowValues(cells, {}, [{ prop: state, key: "open" }, place[0]!]), { values: { state: "open" }, links: { sprint: ["two"] } });
});

test("a board has empty groups, but not of its own rows unless asked; other layouts have none", () => {
  const view = (type: "board" | "table", config = {}) => ({ type, config });
  assert.equal(relatedGroupsOf(view("board"), "groupBy", sprint, "tasks"), "all");
  assert.equal(relatedGroupsOf(view("board"), "groupBy", parent, "tasks"), "used");
  assert.equal(relatedGroupsOf(view("board", { relatedGroups: "all" }), "groupBy", parent, "tasks"), "all");
  assert.equal(relatedGroupsOf(view("board", { relatedGroups: "used" }), "subGroupBy", sprint, "tasks"), "all");
  assert.equal(relatedGroupsOf(view("table", { relatedGroups: "all" }), "groupBy", sprint, "tasks"), "used");
});

test("the setting takes conditions on the related database, and none on exact rows", () => {
  const filter = { propertyId: "state", operator: "is", value: "open" };
  for (const good of ["all", "used", { filters: [filter] }, { filters: [filter], filterMode: "or" }])
    assert.deepEqual(viewConfigSchema.parse({ relatedSubGroups: good }), { relatedSubGroups: good });
  for (const bad of ["none", {}, { filters: [] }, { filters: [filter], more: 1 }, { filters: [{ propertyId: "x", operator: "contains", rowIds: ["a"] }] }])
    assert.equal(relatedGroupsSchema.safeParse(bad).success, false);
});

test("which columns take a dropped row: relations where their groups are asked for, and nowhere else yet", () => {
  assert.deepEqual([takesDroppedRows("relation"), takesDroppedRows("select"), takesDroppedRows("formula")], [true, true, false]);
  // The iPad asks this one, and has no command for both cells of a move yet.
  assert.equal(canMoveBetweenGroups("relation"), false);
});
