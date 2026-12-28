import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isExactFilter,
  madeExact,
  onlyTitled,
  RELATION_OPERATORS,
  relationOperator,
  relationOperatorKey,
  searchableRow,
  searchRows,
  THIS_PAGE,
  viewConfigSchema,
  viewFilterSchema,
  withRelationOperator,
  withRowToggled,
  type ViewFilter,
} from "../src/index.js";

const fresh: ViewFilter = { propertyId: "sprint", operator: "contains", value: null };
const stored = (f: ViewFilter) => {
  assert.deepEqual(viewFilterSchema.parse(f), f);
  return JSON.stringify(f);
};

test("writes the conditions the browser has always written, to the byte", () => {
  const one = withRowToggled(fresh, "a");
  assert.equal(stored(one), '{"propertyId":"sprint","operator":"contains","rowIds":["a"]}');
  const two = withRowToggled(one, THIS_PAGE);
  assert.equal(stored(two), '{"propertyId":"sprint","operator":"contains","rowIds":["a","@page"]}');
  assert.equal(stored(withRelationOperator(two, "is_not")), '{"propertyId":"sprint","operator":"not_contains","rowIds":["a","@page"]}');
  assert.equal(stored(withRowToggled(one, "a")), '{"propertyId":"sprint","operator":"contains","value":null}');
  assert.equal(stored(withRelationOperator(one, "contains")), '{"propertyId":"sprint","operator":"contains","value":""}');
  assert.equal(stored(withRelationOperator(one, "is_empty")), '{"propertyId":"sprint","operator":"is_empty","value":null}');
  const text: ViewFilter = { propertyId: "sprint", operator: "not_contains", value: "12" };
  assert.equal(stored(withRelationOperator(text, "contains")), '{"propertyId":"sprint","operator":"contains","value":"12"}');
  assert.equal(stored(withRelationOperator(text, "is")), '{"propertyId":"sprint","operator":"contains","value":null}');
  assert.equal(stored(madeExact(text, "a")), '{"propertyId":"sprint","operator":"not_contains","rowIds":["a"]}');
});

test("tells exact rows from a text, and names the condition by how many there are", () => {
  assert.deepEqual([fresh, withRowToggled(fresh, "a"), { ...fresh, value: "" }, { ...fresh, operator: "is_empty" as const }].map(isExactFilter), [
    true,
    true,
    false,
    false,
  ]);
  for (const op of RELATION_OPERATORS) assert.equal(relationOperator(withRelationOperator(fresh, op)), op);
  assert.deepEqual(
    [[], ["a"], ["a", "b"]].map((ids) => [relationOperatorKey("is", ids), relationOperatorKey("is_not", ids)]),
    [
      ["filter.op.is", "filter.op.is_not"],
      ["filter.op.is", "filter.op.is_not"],
      ["filter.op.any_of", "filter.op.none_of"],
    ],
  );
  assert.equal(relationOperatorKey("contains", ["a", "b"]), "filter.op.contains");
});

test("finds rows by title and key, the best first, and means one title or none", () => {
  const rows = [
    ["a", "About WEB-1", "WEB-2"],
    ["b", "Login", "WEB-12"],
    ["c", "Éclair", "WEB-1"],
    ["d", "web-1 again", undefined],
  ].map(([id, title, key]) => searchableRow({ id: id!, title: title!, icon: null, pageType: "document", ...(key && { key }) }));
  const found = (text: string, limit?: number) => {
    const { rows: list, more } = searchRows(rows, text, limit);
    return [list.map(({ id }) => id).join(""), more];
  };
  assert.deepEqual(found(" WEB-1 "), ["cbda", false]);
  assert.deepEqual(found("eclair"), ["c", false]);
  assert.deepEqual(found("", 2), ["ab", true]);
  assert.deepEqual(found("web", 2), ["ab", true]);
  assert.deepEqual(found("nothing"), ["", false]);
  assert.equal(onlyTitled(rows, "login")?.id, "b");
  assert.equal(onlyTitled(rows, "web-12"), undefined);
  assert.equal(onlyTitled(rows, "web-1"), undefined);
  assert.equal(onlyTitled(rows, "  "), undefined);
});

test("says how many rows a view's filters may name", () => {
  const filters = Array.from({ length: 11 }, (_, n) => ({ ...madeExact(fresh, "x"), rowIds: Array.from({ length: 100 }, (_, i) => `${n}-${i}`) }));
  assert.equal(viewConfigSchema.safeParse({ filters: filters.slice(1) }).success, true);
  assert.equal(viewConfigSchema.safeParse({ filters }).error?.issues[0]?.message, "The filters of a view can name 1,000 items at most.");
});
