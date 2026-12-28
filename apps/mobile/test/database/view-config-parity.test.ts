import { expect, it } from "vitest";
import { orderingColumns, ViewLayout, viewColumns, type Fact } from "../../src/database/model/layout";
import { makeLayout } from "../../src/database/table/window";
import {
  applyView,
  BLOCKED_FILTER_ID,
  calcFunctionsFor,
  computeCalc,
  FILTER_OPERATORS_BY_KIND,
  groupRows,
  NUMBER_OPERATORS,
  PAGE_TYPE_FILTER_ID,
  VALUELESS_OPERATORS,
  type CellValue,
  type FilterKind,
  type ViewConfig,
  type ViewContext,
  type ViewFilter,
} from "../../src/reuse/database";
import { at, property, row } from "./fixture";

const options = {
  options: [
    { id: "red", name: "Red", color: "red" as const },
    { id: "blue", name: "Blue", color: "blue" as const },
  ],
};
const columns = {
  text: property("text", "text"),
  number: property("number", "number"),
  date: property("date", "date"),
  select: property("select", "select", "Select", options),
  multi_select: property("tags", "multi_select", "Tags", options),
  people: property("people", "person"),
  list: property("file", "file"),
  checkbox: property("checkbox", "checkbox"),
  key: property("key", "unique_id", "ID", { numberBy: { relationPropertyId: "project", keyPropertyId: "short" } }),
};
const keys = ["WEB-10", "WEB-2", "APP-2", undefined, "APP-10"];
const properties = Object.values(columns);
const fixtures: { pageType: string; cells: CellValue[] }[] = [
  { pageType: "document", cells: ["Élan", 3, { start: "2026-03-29" }, "red", ["blue", "red"], ["ada"], [{ id: "file-1", name: "Scan.pdf" }], true, 10] },
  { pageType: "notebook", cells: ["Alpine", 4, { start: "2026-03-31" }, "blue", ["blue"], ["ada", "ben"], [{ id: "file-2", name: "Other.pdf" }], false, 2] },
  { pageType: "notebook", cells: ["Élan", 2, { start: "2026-03-24" }, "red", ["red"], ["ben"], [], true, 2] },
  { pageType: "whiteboard", cells: [null, null, null, null, [], [], null, null, 7] },
  { pageType: "document", cells: ["Other", 3, { start: "2026-03-28" }, "red", ["red"], ["ben"], [], false, 10] },
];
const ctx: ViewContext = {
  rows: fixtures.map(({ pageType, cells }, index) => ({
    ...row("row-" + index, null, Object.fromEntries(properties.map(({ id }, i) => [id, cells[i]!]))).row,
    pageType,
    ...(keys[index] && { keys: { key: keys[index] } }),
  })),
  properties,
  people: { ada: "Ada", ben: "Ben" },
  related: {},
  rollupTargets: {},
  locale: "en",
  timeZone: "Europe/Amsterdam",
  weekStartsOn: 1,
  me: "ada",
};
const now = at + 60 * 60 * 1000;
const ids = ctx.rows.map(({ id }) => id);
const facts = new Map<string, Fact>(ctx.rows.map((row) => [row.id, { row, partial: new Set<string>() }]));
function device(config: ViewConfig) {
  const view = new ViewLayout({ id: "view", type: "table", name: "Table", position: 0, config });
  view.update(ctx, ids, facts, new Set(ids), now, true);
  const layout = view.materialize(ctx, facts, new Set());
  return { layout, rows: (group?: string) => view.window(layout, 0, ids.length, group).map(({ id }) => id) };
}
/** Of a column. "Is blocked" is about the rows of a database with dependencies: below. */
const inputs: Record<Exclude<FilterKind, "blocked">, ViewFilter["value"]> = {
  text: "elan",
  number: 3,
  date: "today",
  select: "red",
  multi_select: "red",
  people: "me",
  list: "scan",
  checkbox: null,
  page_type: "notebook",
  key: "web-2",
};
const filters = Object.entries(FILTER_OPERATORS_BY_KIND).flatMap(([name, operators]) => {
  if (name === "blocked") return [];
  const kind = name as Exclude<FilterKind, "blocked">;
  const propertyId = kind === "page_type" ? PAGE_TYPE_FILTER_ID : columns[kind].id;
  return operators.map((operator) => ({
    kind,
    operator,
    propertyId,
    value: VALUELESS_OPERATORS.includes(operator)
      ? null
      : operator === "between"
        ? "2026-03-29/2026-03-30"
        : operator === "within"
          ? "this:week"
          : NUMBER_OPERATORS.includes(operator)
            ? 3
            : inputs[kind],
  }));
});
it.each(filters)("matches the browser's $kind $operator filter", ({ propertyId, operator, value }) => {
  const config: ViewConfig = { filters: [{ propertyId, operator, value }] };
  expect(device(config).rows()).toEqual(applyView(ctx, config, new Date(now)).map(({ id }) => id));
});

it("sorts an ID column by project, then by number, as the browser does", () => {
  const config: ViewConfig = { sorts: [{ propertyId: "key", direction: "asc" }] };
  const sorted = applyView(ctx, config, new Date(now));
  expect(sorted.map(({ keys, values }) => keys?.key ?? values.key)).toEqual([7, "APP-2", "APP-10", "WEB-2", "WEB-10"]);
  expect(device(config).rows()).toEqual(sorted.map(({ id }) => id));
});

it("matches the browser's filters on exact rows and on this page", () => {
  const sprint = property("sprint", "relation", "Sprint", { databaseId: "sprints" });
  const cells = [["a"], ["b"], ["a", "b"], ["c"], null];
  const rows = cells.map((cell, i) => row("row-" + i, null, { sprint: cell }).row);
  const linked: ViewContext = {
    ...ctx,
    properties: [sprint],
    rows,
    related: { a: { title: "Sprint 1", icon: null, databaseId: "sprints" }, b: { title: "Sprint 12", icon: null, databaseId: "sprints" } },
    page: "b",
  };
  const facts = new Map<string, Fact>(rows.map((row) => [row.id, { row, partial: new Set<string>() }]));
  const shown = (page: string | undefined, filter: Partial<ViewFilter>) => {
    const config: ViewConfig = { filters: [{ propertyId: "sprint", operator: "contains", ...filter }] };
    const view = new ViewLayout({ id: "view", type: "table", name: "Table", position: 0, config });
    const all = rows.map(({ id }) => id);
    view.update({ ...linked, page }, all, facts, new Set(all), now, true);
    const ids = view.window(view.materialize({ ...linked, page }, facts, new Set()), 0, 10).map(({ id }) => id);
    expect(ids).toEqual(applyView({ ...linked, page }, config, new Date(now)).map(({ id }) => id));
    return ids.map((id) => Number(id.slice(4)));
  };
  expect(shown("b", { rowIds: ["a"] })).toEqual([0, 2]);
  expect(shown("b", { value: "Sprint 1" })).toEqual([0, 1, 2]);
  expect(shown("b", { rowIds: ["@page", "c"] })).toEqual([1, 2, 3]);
  expect(shown("b", { operator: "not_contains", rowIds: ["@page"] })).toEqual([0, 3, 4]);
  expect(shown(undefined, { operator: "not_contains", rowIds: ["@page"] })).toEqual([]);
});

it("matches the browser's filter on blocked rows, and moves the others when a blocker changes", () => {
  const status = property("status", "status", "Status", {
    options: [
      { id: "todo", name: "To do", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ],
  });
  const link = (role: "blockedBy" | "blocks", twinPropertyId: string) => property(role, "relation", role, { databaseId: "db", role, twinPropertyId });
  const properties = [status, link("blockedBy", "blocks"), link("blocks", "blockedBy")];
  const ids = ["one", "waits", "free"];
  const fact = (id: string, state: string, blockedBy: string[] = []): [string, Fact] => [
    id,
    { row: row(id, null, { status: state, blockedBy }).row, partial: new Set() },
  ];
  for (const [operator, before, after] of [
    ["checked", ["waits"], []],
    ["unchecked", ["one", "free"], ["one", "waits", "free"]],
  ] as const) {
    const config: ViewConfig = { filters: [{ propertyId: BLOCKED_FILTER_ID, operator, value: null }] };
    const saved = { id: "view", type: "table" as const, name: "Table", position: 0, config };
    // The columns it reads are kept for it, and a value not known yet stops the view from being ordered here.
    expect([...viewColumns(saved, properties)].sort()).toEqual(["blockedBy", "status"]);
    expect([...orderingColumns(saved, properties)].sort()).toEqual(["blockedBy", "status"]);
    const facts = new Map([fact("one", "todo"), fact("waits", "todo", ["one"]), fact("free", "todo")]);
    const view = new ViewLayout(saved);
    const shown = (dirty: string[], first = false) => {
      const context: ViewContext = { ...ctx, properties, rows: ids.map((id) => facts.get(id)!.row) };
      view.update(context, ids, facts, new Set(dirty), now, first);
      const rows = view.window(view.materialize(context, facts, new Set()), 0, 10).map(({ id }) => id);
      expect(rows).toEqual(applyView(context, config, new Date(now)).map(({ id }) => id));
      return rows;
    };
    expect(shown(ids, true)).toEqual(before);
    facts.set(...fact("one", "done"));
    // Only the blocker changed.
    expect(shown(["one"])).toEqual(after);
    facts.set(...fact("one", "todo"));
    expect(shown(["one"])).toEqual(before);
  }
});

it.each(["and", "or"] as const)("combines simple filters, %s rules, and ordered sorts as the browser does", (filterMode) => {
  const config: ViewConfig = {
    simpleFilters: [{ propertyId: columns.select.id, operator: "is", value: "red" }],
    filters: [
      { propertyId: columns.number.id, operator: "gte", value: 3 },
      { propertyId: columns.text.id, operator: "contains", value: "elan" },
    ],
    filterMode,
    sorts: [
      { propertyId: columns.number.id, direction: "desc" },
      { propertyId: columns.text.id, direction: "asc" },
    ],
  };
  expect(device(config).rows()).toEqual(applyView(ctx, config, new Date(now)).map(({ id }) => id));
});

it.each(properties.filter(({ type }) => type !== "file" && type !== "unique_id"))("matches browser groups and grouped totals for $type", (prop) => {
  const config: ViewConfig = { groupBy: prop.id, groupOrder: ["blue", "red"], calculations: { number: "sum" } };
  const expected = groupRows(prop, ctx.rows, ctx, config.groupOrder).filter(({ rows }) => rows.length > 0);
  const result = device(config);
  expect(result.layout.groups).toEqual(expected.map(({ key, label, rows }) => ({ key, label, count: rows.length })));
  for (const { key, rows } of expected) {
    expect(result.rows(key)).toEqual(rows.map(({ id }) => id));
    expect(result.layout.groupSummaries?.[key]?.number?.value).toEqual(
      computeCalc(
        "sum",
        rows.map(({ values }) => values.number ?? null),
        "number",
      ),
    );
  }
});

const summaries = properties.flatMap(({ id, type }) => calcFunctionsFor(type).map((fn) => ({ id, type, fn })));
it.each(summaries)("matches the browser's $fn summary for $type", ({ id, type, fn }) => {
  const config: ViewConfig = { calculations: { [id]: fn }, filters: [{ propertyId: columns.number.id, operator: "is_not_empty" }] };
  const rows = applyView(ctx, config, new Date(now));
  expect(device(config).layout.summaries[id]).toEqual({
    partial: false,
    value: computeCalc(
      fn,
      rows.map(({ values }) => values[id] ?? null),
      type,
    ),
  });
});

it("places grouped table summaries after each visible group's rows", () => {
  const config: ViewConfig = { groupBy: "select", calculations: { number: "sum" } };
  const { layout } = device(config);
  const window = makeLayout(
    {
      view: { id: "table", type: "table", name: "Table", position: 0, config },
      count: layout.count,
      groups: layout.groups,
      summaries: layout.summaries,
      groupSummaries: layout.groupSummaries,
    },
    new Map([["blue", true]]),
  );
  expect(window.slotAt(4)).toEqual({ kind: "summary", group: "red" });
  expect(window.slotAt(5)).toMatchObject({ kind: "group", group: { key: "blue" }, folded: true });
  expect(window.slotAt(8)).toEqual({ kind: "summary", group: "" });
});
