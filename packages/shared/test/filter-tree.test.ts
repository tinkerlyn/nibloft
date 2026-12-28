import assert from "node:assert/strict";
import { test } from "node:test";
import { filterConditionSchema, type FilterTree, filterTreeSchema, isFilterGroup, THIS_PAGE } from "../src/filter-tree.js";
import { MOBILE_COMMAND_BATCH_MAX_BYTES } from "../src/mobile-commands.js";
import { FILTER_OPERATORS, viewFilterSchema } from "../src/views.js";

const condition = (extra: object = {}) => ({ propertyId: "p", operator: "is", ...extra });
const accepts = (extra: object) => filterConditionSchema.safeParse(condition(extra)).success;
const conditions = (count: number) => Array.from({ length: count }, (_, i) => condition({ value: i }));

test("a tree comes back from JSON and parsing as it was", () => {
  const tree: FilterTree = {
    mode: "and",
    items: [
      { propertyId: "status", operator: "is_not", categories: ["done", "cancelled"] },
      {
        mode: "or",
        items: [
          { propertyId: "project", operator: "contains", rowIds: ["r1", THIS_PAGE] },
          { propertyId: "who", operator: "any_of", values: ["me"] },
        ],
      },
      { propertyId: "$pageType", operator: "is", value: "file" },
    ],
  };
  assert.deepEqual(filterTreeSchema.parse(JSON.parse(JSON.stringify(tree))), tree);
  assert.deepEqual(filterTreeSchema.parse({ mode: "or", items: [] }), { mode: "or", items: [] });
  assert.deepEqual(tree.items.map(isFilterGroup), [false, true, false]);
});

test("every condition of today's lists is accepted unchanged", () => {
  for (const operator of FILTER_OPERATORS)
    for (const value of [undefined, null, "", "x".repeat(500), 0, -1.5]) {
      const old = viewFilterSchema.parse({ propertyId: "p", operator, ...(value !== undefined && { value }) });
      assert.deepEqual(filterConditionSchema.parse(old), old);
    }
  // Both of today's lists, full, as the migration joins them.
  assert(filterTreeSchema.safeParse({ mode: "and", items: [...conditions(50), { mode: "or", items: conditions(50) }] }).success);
});

test("unknown keys are refused, and groups don't nest", () => {
  assert(!accepts({ extra: 1 }));
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [], extra: 1 }).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [{ mode: "or", items: [], extra: 1 }] }).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [{ mode: "or", items: [{ mode: "and", items: [] }] }] }).success);
  assert(!filterTreeSchema.safeParse({ items: [] }).success);
});

test("a condition compares with one kind of value, and with its own operators", () => {
  assert(accepts({ operator: "any_of", values: ["a", "b"] }));
  assert(!accepts({ values: ["a"] }));
  assert(!accepts({ operator: "any_of", value: "a" }));
  assert(accepts({ operator: "not_contains", rowIds: ["r"] }));
  assert(!accepts({ operator: "is", rowIds: ["r"] }));
  assert(accepts({ categories: ["backlog"] }));
  assert(!accepts({ operator: "contains", categories: ["done"] }));
  assert(!accepts({ categories: ["other"] }));
  assert(!accepts({ operator: "contains", value: "title", rowIds: ["r"] }));
  assert(accepts({ operator: "contains", value: null, rowIds: ["r"] }));
});

test("lists are never empty and name each entry once", () => {
  for (const list of [[], ["a", "a"], Array.from({ length: 101 }, (_, i) => String(i))]) {
    assert(!accepts({ operator: "any_of", values: list }));
    assert(!accepts({ operator: "contains", rowIds: list }));
  }
  assert(!accepts({ categories: [] }));
});

test("the limits count conditions, in groups too", () => {
  assert(filterTreeSchema.safeParse({ mode: "and", items: conditions(100) }).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: conditions(101) }).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [{ mode: "or", items: conditions(51) }] }).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [...conditions(51), { mode: "or", items: conditions(50) }] }).success);
});

test("the ids of the whole tree are limited, and fit into a device's command", () => {
  const ids = Array.from({ length: 100 }, (_, i) => `${"0".repeat(33)}${String(i).padStart(3, "0")}`);
  const lists = (count: number) =>
    Array.from({ length: count }, (_, i) => (i % 2 ? condition({ operator: "any_of", values: ids }) : condition({ operator: "contains", rowIds: ids })));
  const full = { mode: "and", items: [...lists(5), { mode: "or", items: lists(5) }] };
  assert(filterTreeSchema.safeParse(full).success);
  assert(!filterTreeSchema.safeParse({ mode: "and", items: [...full.items, condition({ operator: "contains", rowIds: ["one more"] })] }).success);
  assert(JSON.stringify(full).length < MOBILE_COMMAND_BATCH_MAX_BYTES);
});

test("equal trees give equal texts, whatever the order of their keys", () => {
  const one = filterTreeSchema.parse({ mode: "and", items: [{ propertyId: "p", operator: "is", value: "a" }] });
  const other = filterTreeSchema.parse({ items: [{ value: "a", operator: "is", propertyId: "p" }], mode: "and" });
  assert.equal(JSON.stringify(one), JSON.stringify(other));
});
