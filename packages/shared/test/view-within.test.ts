import assert from "node:assert/strict";
import { test } from "node:test";
import { applyView, newRowValues, offersOfView, THIS_PAGE, type DatabaseProperty, type DatabaseRow, type ViewContext, type ViewFilter } from "../src/index.js";

const column = (id: string, type: string, config = {}) => ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const properties = [
  column("title", "title"),
  column("project", "relation", { databaseId: "projects" }),
  column("done", "checkbox"),
  column("version", "select", { options: [] }),
];
const row = (id: string, project: string[] | null, done = false) => ({ id, title: id, values: { title: id, project, done } }) as unknown as DatabaseRow;
const rows = [row("a", ["web"]), row("b", ["shop"], true), row("c", ["shop", "web"], true), row("d", null, true)];
const context = (page: string | null, within: string | undefined): ViewContext => ({
  properties,
  rows,
  people: {},
  related: {},
  rollupTargets: {},
  page,
  within,
});
const shown = (ctx: ViewContext, config: Parameters<typeof applyView>[1] = {}) => applyView(ctx, config).map(({ id }) => id);
const done: ViewFilter = { propertyId: "done", operator: "checked" };

test("a view on a page shows the rows that name the page, beside its own filters", () => {
  assert.deepEqual(shown(context("web", undefined)), ["a", "b", "c", "d"]);
  assert.deepEqual(shown(context("web", "project")), ["a", "c"]);
  assert.deepEqual(shown(context("shop", "project")), ["b", "c"]);
  assert.deepEqual(shown(context("web", "project"), { simpleFilters: [done] }), ["c"]);
  // "Or" is about its own filters only.
  const either: ViewFilter[] = [done, { propertyId: "title", operator: "is", value: "a" }];
  assert.deepEqual(shown(context("shop", "project"), { filters: either, filterMode: "or" }), ["b", "c"]);
});

test("no row is shown when the page or the column is missing", () => {
  assert.deepEqual(shown(context(null, "project")), []);
  assert.deepEqual(shown(context("web", "deleted")), []);
  assert.deepEqual(shown(context("web", "done")), []);
});

test("a new row names the page, and is offered what the page is", () => {
  assert.deepEqual(newRowValues(context("web", "project"), { filters: [done, done], filterMode: "or" }).links, { project: ["web"] });
  assert.deepEqual(newRowValues(context("web", "project"), { simpleFilters: [{ propertyId: "project", operator: "contains", rowIds: [THIS_PAGE] }] }).links, {
    project: ["web"],
  });
  assert.deepEqual(newRowValues(context("web", "deleted"), {}).links, {});
  assert.deepEqual(offersOfView(context("web", "project"), {}).only("project"), ["web"]);
  assert.equal(offersOfView(context("web", undefined), {}).only("project"), null);
});
