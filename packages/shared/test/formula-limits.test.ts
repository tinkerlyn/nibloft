import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateServerDatabaseRows, evaluateServerRelatedFormulas } from "../src/database-evaluation.js";
import {
  applyView,
  evaluateDatabaseRows,
  isLimitError,
  snapshotDatabaseEvaluation,
  updateDatabaseEvaluation,
  type DatabaseProperty,
  type EvaluationRow,
  type FormulaResult,
  type IncrementalDatabaseEvaluationInput,
  type ViewContext,
} from "../src/index.js";

const property = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });
const formula = (id: string, expression: string) => property(id, "formula", { expression });
const environment = { locale: "en", timeZone: "UTC", now: () => 0, functions: () => undefined, personName: () => "", contextRevision: 0 } as const;

// Longer than a pattern may be: refused in every row with a text, whatever the text.
const LIMITED = `if(empty(prop("text")), "none", if(test(prop("text"), "${"a".repeat(201)}"), "yes", "no"))`;
const targetProperties = [property("text", "text"), property("other", "number"), formula("limited", LIMITED), formula("ordinary", 'if(prop("other") > 0, 1 / 0, 1)')];
const target = (id: string, text: string | null, other = 0): EvaluationRow => ({ id, title: id, values: { text, other } });

const properties = [
  property("link", "relation", { databaseId: "target" }),
  property("text", "text"),
  formula("own", LIMITED),
  formula("compared", 'prop("own") == "yes"'),
  formula("chosen", 'if(prop("own") == "yes", "a", "b")'),
  formula("unread", 'if(true, "fixed", prop("own"))'),
  property("all", "rollup", { relationPropertyId: "link", targetPropertyId: "limited", rollupFunction: "show_original" }),
  property("count", "rollup", { relationPropertyId: "link", targetPropertyId: "limited", rollupFunction: "count_values" }),
  formula("afterRollup", 'prop("count") > 1'),
  formula("afterRelation", 'prop("link").prop("limited").includes("yes")'),
  property("ordinary", "rollup", { relationPropertyId: "link", targetPropertyId: "ordinary", rollupFunction: "count_values" }),
  formula("afterOrdinary", 'prop("ordinary") + 1'),
];
const row = (id: string, link: string[], text: string | null = null): EvaluationRow => ({ id, title: id, values: { link, text } });

function input(rows: EvaluationRow[], targets: Map<string, EvaluationRow>): IncrementalDatabaseEvaluationInput {
  return {
    ...environment,
    databaseId: "source",
    properties,
    rows,
    relatedDatabase: () => ({
      kind: "available",
      value: {
        properties: targetProperties,
        row: (id) => {
          const found = targets.get(id);
          return found ? { kind: "available", value: { label: found.title, raw: { kind: "available", value: found } } } : { kind: "empty" };
        },
      },
    }),
  };
}
const targetsOf = (...rows: EvaluationRow[]) => new Map(rows.map((r) => [r.id, r]));
/** Which cells of a row are in the error of a limit. */
const limits = (values: Record<string, unknown>) =>
  Object.keys(values)
    .filter((id) => isLimitError(values[id] as FormulaResult))
    .sort();
const DEPENDENT = ["afterRelation", "afterRollup", "chosen", "compared", "own"];

test("a limit is passed on by whatever reads the cell, and ordinary errors aren't one", () => {
  const targets = targetsOf(target("long", "some text"), target("empty", null, 5));
  const [reached, free] = [row("reached", ["long", "empty"], "some text"), row("free", ["empty"])];
  const results = evaluateDatabaseRows(input([reached, free], targets));
  assert.deepEqual(limits(results.rows.get("reached")!.values), DEPENDENT);
  // A formula that doesn't get as far as the cell has its value.
  assert.deepEqual(results.rows.get("reached")!.values.unread, { kind: "text", value: "fixed" });
  assert.deepEqual(limits(results.rows.get("free")!.values), []);
  // 1 / 0: an error without the mark of a limit, which a rollup counts as no value.
  assert.deepEqual(evaluateDatabaseRows({ ...environment, databaseId: "t", properties: [formula("x", "1 / 0")], rows: [row("r", [])], relatedDatabase: () => ({ kind: "empty" }) }).rows.get("r")!.values.x, {
    kind: "error",
    value: "Division by zero.",
  });
  assert.equal(limits(results.rows.get("free")!.values).includes("afterOrdinary"), false);
});

test("the server has the same limits in the same cells", () => {
  const rows = () => [row("reached", ["long", "empty"], "some text"), row("free", ["empty"])];
  const make = () => targetsOf(target("long", "some text"), target("empty", null, 5));
  const local = evaluateDatabaseRows(input(rows(), make()));
  const [served, targets] = [rows(), make()];
  evaluateServerRelatedFormulas({ ...environment, properties: targetProperties, rows: [...targets.values()], columns: new Set(["limited", "ordinary"]) });
  evaluateServerDatabaseRows({ ...input(served, targets), databaseId: "" }, (id) => targets.get(id)?.title);
  for (const { id, values } of served) assert.deepEqual(limits(values), limits(local.rows.get(id)!.values), id);
});

test("a changed cell brings the limit, or takes it away, in all that read it", () => {
  let targets = targetsOf(target("one", null));
  const rows = [row("a", ["one"])];
  const before = snapshotDatabaseEvaluation(input(rows, targets));
  assert.deepEqual(limits(before.rows.get("a")!.values), []);
  const change = [{ databaseId: "target", rowId: "one", propertyId: "text" }];

  targets = targetsOf(target("one", "some text"));
  const during = updateDatabaseEvaluation(input(rows, targets), before, change);
  assert.deepEqual(limits(during.rows.get("a")!.values), ["afterRelation", "afterRollup"]);
  assert.deepEqual(during.rows.get("a")!.values, evaluateDatabaseRows(input(rows, targets)).rows.get("a")!.values);

  targets = targetsOf(target("one", null));
  const after = updateDatabaseEvaluation(input(rows, targets), during, change);
  assert.deepEqual(after.rows.get("a")!.values, before.rows.get("a")!.values);
});

test("a condition on a cell whose value isn't known lets no row through, unless another one does", () => {
  const rows = [
    { id: "known", title: "", values: { state: { kind: "text", value: "no" }, public: false } },
    { id: "limited", title: "", values: { state: { kind: "error", value: "…", limit: true }, public: false } },
    { id: "public", title: "", values: { state: { kind: "error", value: "…", limit: true }, public: true } },
    { id: "ordinary", title: "", values: { state: { kind: "error", value: "…" }, public: false } },
  ];
  const context = {
    properties: [formula("state", '"no"'), property("public", "checkbox")],
    rows,
    people: {},
    related: {},
    rollupTargets: {},
    me: null,
  } as unknown as ViewContext;
  const undecided = (r: { values: Record<string, unknown> }, id: string) => isLimitError(r.values[id] as FormulaResult);
  const state = { propertyId: "state", operator: "is_not", value: "yes" };
  const isPublic = { propertyId: "public", operator: "checked" };
  const shown = (filters: object, ctx: ViewContext = { ...context, undecided } as ViewContext) => applyView(ctx, filters).map((r) => r.id);
  assert.deepEqual(shown({ filters: [state] }), ["known", "ordinary"]);
  assert.deepEqual(shown({ filters: [state, isPublic], filterMode: "or" }), ["known", "public", "ordinary"]);
  assert.deepEqual(shown({ filters: [state] }, context), ["known", "limited", "public", "ordinary"]);
});
