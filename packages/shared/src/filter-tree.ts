import { z } from "zod";
import { BLOCKED_FILTER_ID, FILTER_OPERATORS, THIS_PAGE } from "./filter-operators.js";
import { STATUS_CATEGORIES } from "./property-meanings.js";

/**
 * The filter of a saved view: conditions, and one level of groups of them, joined by "and" or "or". It replaces the lists
 * `filters`, `simpleFilters` and `filterMode` with package C14.1. A condition has the same shape here and in those lists, so
 * the packages before it add their fields there. See docs/TRACKER_CONTRACTS.md, "The filter tree".
 *
 * views.ts will import this file, so nothing here may import a value from views.ts or databases.ts.
 */
export { BLOCKED_FILTER_ID, THIS_PAGE };

export const FILTER_TREE_OPERATORS = [...FILTER_OPERATORS, "any_of"] as const;
export type FilterTreeOperator = (typeof FILTER_TREE_OPERATORS)[number];

export const FILTER_GROUP_MAX_CONDITIONS = 50;
export const FILTER_TREE_MAX_CONDITIONS = 100;
/** Of `values` and `rowIds` in the whole tree: a device's list and its commands name them in at most 256 KB. */
export const FILTER_TREE_MAX_IDS = 1000;

const id = z.string().min(1).max(64);
const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;

export const filterConditionSchema = z
  .strictObject({
    /** A column, or a reserved field. */
    propertyId: id,
    operator: z.enum(FILTER_TREE_OPERATORS),
    /** One value, as today: text, number, option id, user id or "me", a date or a period. */
    value: z
      .union([z.string().max(500), z.number().finite()])
      .nullable()
      .optional(),
    /** "any_of": option ids, user ids or "me". Holds when the cell has at least one of them. */
    values: z.array(id).min(1).max(100).refine(distinct).optional(),
    /** Relations. "contains": the cell has at least one of these rows; "not_contains": none. No title is stored. */
    rowIds: z.array(id).min(1).max(100).refine(distinct).optional(),
    /** Status columns: the categories of the options, not the options. */
    categories: z.array(z.enum(STATUS_CATEGORIES)).min(1).refine(distinct).optional(),
  })
  .superRefine(({ operator, value, values, rowIds, categories }, ctx) => {
    const refuse = (message: string, path: string) => ctx.addIssue({ code: "custom", message, path: [path] });
    const hasValue = value !== undefined && value !== null;
    if ([hasValue, !!values, !!rowIds, !!categories].filter(Boolean).length > 1) refuse("A condition compares with one kind of value.", "operator");
    if (values && operator !== "any_of") refuse("Only any_of takes a list of values.", "values");
    if (hasValue && operator === "any_of") refuse("any_of takes a list of values.", "value");
    if (rowIds && operator !== "contains" && operator !== "not_contains") refuse("Rows go with contains and not_contains.", "rowIds");
    if (categories && operator !== "is" && operator !== "is_not") refuse("Categories go with is and is_not.", "categories");
  });
export type FilterCondition = z.infer<typeof filterConditionSchema>;

const mode = z.enum(["and", "or"]);
export const filterGroupSchema = z.strictObject({ mode, items: z.array(filterConditionSchema).max(FILTER_GROUP_MAX_CONDITIONS) });
export type FilterGroup = z.infer<typeof filterGroupSchema>;

/** Parsing puts the keys in one order, so equal trees give equal texts (the basis of a device's list of rows). */
export const filterTreeSchema = z
  .strictObject({ mode, items: z.array(z.union([filterConditionSchema, filterGroupSchema])).max(FILTER_TREE_MAX_CONDITIONS) })
  .superRefine(({ items }, ctx) => {
    const conditions = items.flatMap((item) => (isFilterGroup(item) ? item.items : [item]));
    if (conditions.length > FILTER_TREE_MAX_CONDITIONS) ctx.addIssue({ code: "custom", message: "Too many conditions." });
    const ids = conditions.reduce((count, { values, rowIds }) => count + (values?.length ?? 0) + (rowIds?.length ?? 0), 0);
    if (ids > FILTER_TREE_MAX_IDS) ctx.addIssue({ code: "custom", message: "Too many values." });
  });
export type FilterTree = z.infer<typeof filterTreeSchema>;

export function isFilterGroup(item: FilterCondition | FilterGroup): item is FilterGroup {
  return "items" in item;
}
