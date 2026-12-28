import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty, DatabaseRow } from "../src/databases.js";
import { evaluateDatabaseRows } from "../src/database-evaluation.js";
import { applyView, FILTER_OPERATORS_BY_KIND, firstOperator, type ViewConfig, type ViewContext, withFilterOperator } from "../src/views.js";
import { projectKeySchema, rowKeySchema, rowKeysSchema, rowKeyText } from "../src/row-keys.js";

test("a project's key is typed in any case and kept in capitals", () => {
  assert.equal(projectKeySchema.parse(" web "), "WEB");
  assert.equal(projectKeySchema.parse("a1b2c3d4e5"), "A1B2C3D4E5");
  for (const key of ["", "1A", "A-B", "A B", "É", "ABCDEFGHIJK", "A\nB"]) assert(!projectKeySchema.safeParse(key).success, key);
});

test("a row's key is a project key and a number", () => {
  for (const key of ["WEB-1", "A-9007199254740991"]) assert.equal(rowKeySchema.parse(key), key);
  for (const key of ["WEB", "WEB-", "WEB-0", "WEB-01", "WEB--1", "web-1", "12", "WEB-1 ", "WEB-1.5", "A-9007199254740992"])
    assert(!rowKeySchema.safeParse(key).success, key);
});

test("keys are held by column, and come back as they were", () => {
  assert.deepEqual(rowKeysSchema.parse(JSON.parse('{"id":"WEB-12"}')), { id: "WEB-12" });
  for (const keys of [{ id: 12 }, { "": "WEB-1" }, { id: null }]) assert(!rowKeysSchema.safeParse(keys).success);
});

test("a column numbered by project shows the key, or the bare number", () => {
  const config = { prefix: "OLD", numberBy: { relationPropertyId: "project", keyPropertyId: "key" } };
  assert.equal(rowKeyText(config, 12, "WEB-12"), "WEB-12");
  assert.equal(rowKeyText(config, 12), "12");
  assert.equal(rowKeyText(config, undefined), "");
});

test("a key is shown without the settings too, as on public pages", () => {
  assert.equal(rowKeyText({}, 12, "WEB-12"), "WEB-12");
  assert.equal(rowKeyText({ prefix: "OLD" }, 12, "WEB-12"), "WEB-12");
});

test("a finished text stays as it is, as in the list of a rollup", () => {
  assert.equal(rowKeyText({ prefix: "OLD" }, "WEB-12"), "WEB-12");
});

test("without a key, any other column shows what it shows today", () => {
  for (const [prefix, text] of [
    [undefined, "12"],
    ["", "12"],
    ["TASK", "TASK-12"],
    ["Tâche", "Tâche-12"],
  ] as const) {
    assert.equal(rowKeyText({ prefix }, 12), text);
    for (const value of [null, undefined]) assert.equal(rowKeyText({ prefix }, value), "");
  }
});

const column = (config: DatabaseProperty["config"]): DatabaseProperty => ({ id: "id", name: "ID", type: "unique_id", config, position: 0 });
const byProject = column({ numberBy: { relationPropertyId: "project", keyPropertyId: "key" } });
const rowOf = (id: string, number: number | null, key?: string) =>
  ({ id, title: id, values: { id: number }, ...(key && { keys: { id: key } }) }) as unknown as DatabaseRow;
const shown = (prop: DatabaseProperty, rows: DatabaseRow[], config: ViewConfig) =>
  applyView({ properties: [prop], rows, people: {}, related: {}, rollupTargets: {} } as unknown as ViewContext, config).map((r) => r.id);

test("a view compares the number or the key, and sorts by project and then by number", () => {
  const rows = [rowOf("web10", 10, "WEB-10"), rowOf("app2", 2, "APP-2"), rowOf("bare", 5), rowOf("web2", 2, "WEB-2"), rowOf("empty", null)];
  const by = (operator: (typeof FILTER_OPERATORS_BY_KIND)["key"][number], value: string | number | null = null) =>
    shown(byProject, rows, { filters: [{ propertyId: "id", operator, value }] });
  assert.deepEqual(by("eq", 2), ["app2", "web2"]);
  assert.deepEqual(by("gt", "2"), ["web10", "bare"]);
  assert.deepEqual(by("is", "web-2"), ["web2"]);
  assert.deepEqual(by("is_not", "WEB-2"), ["web10", "app2", "bare", "empty"]);
  assert.deepEqual(by("starts_with", "WEB-"), ["web10", "web2"]);
  assert.deepEqual(by("is_empty"), ["empty"]);
  assert.deepEqual(shown(byProject, rows, { sorts: [{ propertyId: "id", direction: "asc" }] }), ["bare", "app2", "web2", "web10", "empty"]);
});

test("a filter saved on the number of a plain ID column gives the rows it gave, and a text finds its prefix", () => {
  const plain = column({ prefix: "TASK" });
  const rows = Array.from({ length: 12 }, (_, i) => rowOf(`r${i + 1}`, i + 1));
  const by = (operator: "eq" | "lt" | "gte" | "neq" | "is" | "ends_with", value: string | number) =>
    shown(plain, rows, { filters: [{ propertyId: "id", operator, value }] });
  assert.deepEqual(by("eq", 12), ["r12"]);
  assert.deepEqual(by("lt", "3"), ["r1", "r2"]);
  assert.deepEqual(by("gte", 11), ["r11", "r12"]);
  assert.equal(by("neq", 1).length, 11);
  assert.deepEqual(by("is", "TASK-3"), ["r3"]);
  assert.deepEqual(by("ends_with", "2"), ["r2", "r12"]);
  assert.equal(shown(plain, rows, { sorts: [{ propertyId: "id", direction: "desc" }] })[0], "r12");
});

test("a new filter starts with the key where projects count, and a value doesn't pass from number to key", () => {
  assert.equal(firstOperator("key", byProject), "is");
  assert.equal(firstOperator("key", column({})), "eq");
  const filter = { propertyId: "id", operator: "eq", value: 12 } as const;
  assert.equal(withFilterOperator(filter, "key", "gt").value, 12);
  assert.equal(withFilterOperator(filter, "key", "is").value, null);
});

test("formulas get the key as a text, and the number of a plain column without a prefix", () => {
  const formula: DatabaseProperty = { id: "f", name: "F", type: "formula", config: { expression: 'prop("ID")' }, position: 1 };
  const value = (prop: DatabaseProperty, row: DatabaseRow) =>
    evaluateDatabaseRows({
      databaseId: "d",
      properties: [prop, formula],
      rows: [row],
      locale: "en",
      timeZone: "UTC",
      now: () => 0,
      functions: () => undefined,
      personName: () => "",
      relatedDatabase: () => ({ kind: "empty" }),
      visibleRelationLabel: () => ({ kind: "empty" }),
    } as unknown as Parameters<typeof evaluateDatabaseRows>[0]).rows.get(row.id)!.values.f;
  assert.deepEqual(value(byProject, rowOf("a", 2, "WEB-2")), { kind: "text", value: "WEB-2" });
  assert.deepEqual(value(column({}), rowOf("a", 2)), { kind: "number", value: 2 });
});
