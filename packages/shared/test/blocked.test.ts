import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty, DatabaseRow } from "../src/databases.js";
import { filterConditionSchema } from "../src/filter-tree.js";
import { blockedInputs, openBlockers } from "../src/subitems.js";
import { applyView, BLOCKED_FILTER_ID, isActiveFilter, newRowValues, viewFilterSchema, type ViewContext, type ViewFilter } from "../src/views.js";

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  type,
  name: id,
  config,
  position: 0,
});
const status = column("status", "status", {
  options: [
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "doing", name: "Doing", color: "blue", group: "in_progress" },
    { id: "done", name: "Done", color: "green", group: "done" },
  ],
});
const links = [
  column("blockedBy", "relation", { databaseId: "db", role: "blockedBy", twinPropertyId: "blocks" }),
  column("blocks", "relation", { databaseId: "db", role: "blocks", twinPropertyId: "blockedBy" }),
];
const properties = [column("title", "title"), status, ...links];
const row = (id: string, state: string | null, blockedBy: string[] | null = null, more: DatabaseRow["values"] = {}) =>
  ({ id, title: id, values: { status: state, blockedBy, ...more } }) as unknown as DatabaseRow;
const context = (rows: DatabaseRow[], columns = properties): ViewContext => ({ properties: columns, rows, people: {}, related: {}, rollupTargets: {} });
const isBlocked: ViewFilter = { propertyId: BLOCKED_FILTER_ID, operator: "checked", value: null };
const isNotBlocked: ViewFilter = { ...isBlocked, operator: "unchecked" };
const shown = (ctx: ViewContext, filter: ViewFilter) => applyView(ctx, { filters: [filter] }).map(({ id }) => id);
/** What the filter lets through, after checking that its opposite is the exact rest. */
function blocked(rows: DatabaseRow[], columns = properties): string[] {
  const ctx = context(rows, columns);
  const [yes, no] = [shown(ctx, isBlocked), shown(ctx, isNotBlocked)];
  assert.deepEqual([...yes, ...no].sort(), rows.map(({ id }) => id).sort());
  assert.deepEqual(yes, [...openBlockers(columns, rows).keys()]);
  return yes;
}

test("a row is blocked until the last row it waits for is done", () => {
  const rows = (one: string | null, two: string | null) => [row("one", one), row("two", two), row("waits", "open", ["one", "two"]), row("free", "open", [])];
  assert.deepEqual(blocked(rows("open", "done")), ["waits"]);
  assert.deepEqual(blocked(rows("done", "doing")), ["waits"]);
  assert.deepEqual(blocked(rows("done", "done")), []);
  // No status yet, or one whose option is gone: not done.
  assert.deepEqual(blocked(rows("done", null)), ["waits"]);
  assert.deepEqual(blocked(rows("done", "deleted option")), ["waits"]);
  // The open ones are named, in the order of the cell.
  assert.deepEqual(
    openBlockers(properties, rows("open", "doing"))
      .get("waits")!
      .map(({ id }) => id),
    ["one", "two"],
  );
  assert.deepEqual(
    openBlockers(properties, rows("done", "doing"))
      .get("waits")!
      .map(({ id }) => id),
    ["two"],
  );
});

test("a cell that isn't there reads as an empty one", () => {
  const bare = (id: string, values: DatabaseRow["values"] = {}) => ({ id, title: id, values }) as unknown as DatabaseRow;
  const rows = [bare("one"), bare("two", { status: "done" }), bare("waits", { blockedBy: ["one", "two"] }), bare("free")];
  assert.deepEqual(blocked(rows), ["waits"]);
  assert.deepEqual(
    openBlockers(properties, rows)
      .get("waits")!
      .map(({ id }) => id),
    ["one"],
  );
  // The same with a checkbox, which nobody has ticked yet.
  assert.deepEqual(blocked([bare("one"), bare("waits", { blockedBy: ["one"] })], [column("title", "title"), column("box", "checkbox"), ...links]), ["waits"]);
});

test("a blocker that isn't among the reader's rows, in the trash or hidden, blocks nothing", () => {
  assert.deepEqual(blocked([row("waits", "open", ["gone"]), row("other", "open")]), []);
  // Nor does a row itself, in a link stored before those were refused.
  assert.deepEqual(blocked([row("self", "open", ["self"])]), []);
});

test("a done row that waits for an open one is still blocked", () => {
  assert.deepEqual(blocked([row("open", "open"), row("waits", "done", ["open"])]), ["waits"]);
});

test("the first status column says what is done, else the first checkbox, else nothing is blocked", () => {
  const box = column("box", "checkbox");
  const second = { ...status, id: "second" };
  const rows = [row("one", "done", null, { second: "open", box: false }), row("waits", "open", ["one"])];
  assert.deepEqual(blocked(rows, [box, status, second, ...links]), []);
  assert.deepEqual(blocked(rows, [box, second, status, ...links]), ["waits"]);
  assert.deepEqual(blocked(rows, [box, ...links]), ["waits"]);
  assert.deepEqual(blocked([row("one", null, null, { box: true }), row("waits", null, ["one"])], [box, ...links]), []);
  assert.deepEqual(blocked(rows, links), []);
  assert.deepEqual(blockedInputs([box, second, status, ...links]), ["blockedBy", "second"]);
  assert.deepEqual(blockedInputs(links), ["blockedBy"]);
});

test("without dependencies the condition is skipped, like one on a deleted column", () => {
  const rows = [row("one", "open"), row("waits", "open", ["one"])];
  const plain = links.map((p) => ({ ...p, config: { databaseId: "db" } }));
  for (const columns of [[status], [status, ...plain], [status, links[0]!]]) {
    const ctx = context(rows, columns);
    assert.deepEqual(blockedInputs(columns), []);
    assert.equal(openBlockers(columns, rows).size, 0);
    for (const filter of [isBlocked, isNotBlocked, { ...isBlocked, propertyId: "deleted" }]) {
      assert(!isActiveFilter(filter, ctx));
      assert.deepEqual(shown(ctx, filter), ["one", "waits"]);
    }
  }
  // So is one with a condition that doesn't fit.
  assert.deepEqual(shown(context(rows), { ...isBlocked, operator: "is", value: "x" }), ["one", "waits"]);
});

test("it goes with other conditions, in both lists", () => {
  const rows = [row("one", "open"), row("waits", "open", ["one"]), row("late", "doing", ["one"])];
  const ids = (config: Parameters<typeof applyView>[1]) => applyView(context(rows), config).map(({ id }) => id);
  const doing: ViewFilter = { propertyId: "status", operator: "is", value: "doing" };
  assert.deepEqual(ids({ filters: [isBlocked, doing] }), ["late"]);
  assert.deepEqual(ids({ filters: [isNotBlocked, doing], filterMode: "or" }), ["one", "late"]);
  assert.deepEqual(ids({ simpleFilters: [isBlocked], filters: [doing] }), ["late"]);
});

test("a new row in such a view gets no link", () => {
  const ctx = context([row("one", "open"), row("waits", "open", ["one"])]);
  for (const filter of [isBlocked, isNotBlocked]) assert.deepEqual(newRowValues(ctx, { filters: [filter] }), { values: {}, links: {} });
});

test("it is stored in today's lists as in the filter tree", () => {
  for (const filter of [isBlocked, isNotBlocked]) {
    assert.deepEqual(viewFilterSchema.parse(filter), filter);
    assert.deepEqual(filterConditionSchema.parse(filter), filter);
  }
});
