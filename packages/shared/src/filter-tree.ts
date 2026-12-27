import { z } from "zod";
import { STATUS_CATEGORIES } from "./property-meanings.js";
import { FILTER_OPERATORS } from "./views.js";

/**
 * The filter of a saved view: conditions, and one level of groups of them, joined by "and" or "or". It replaces the lists
 * `filters`, `simpleFilters` and `filterMode` with package C14.1. A condition has the same shape here and in those lists, so
 * the packages before it add their fields there. See docs/TRACKER_CONTRACTS.md, "The filter tree".
 */

export const FILTER_TREE_OPERATORS = [...FILTER_OPERATORS, "any_of"] as const;
export type FilterTreeOperator = (typeof FILTER_TREE_OPERATORS)[number];

/** In `rowIds`: the page the view lies on. */
export const THIS_PAGE = "@page";
/** A reserved field like PAGE_TYPE_FILTER_ID, with the operators "checked" and "unchecked". */
export const BLOCKED_FILTER_ID = "$blocked";

export const FILTER_GROUP_MAX_CONDITIONS = 50;
export const FILTER_TREE_MAX_CONDITIONS = 100;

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
    /** "any_of": option ids, user ids or "me". */
    values: z.array(id).min(1).max(100).refine(distinct).optional(),
    /** Relations: exactly these rows. Only the ids count, and no title is stored. */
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
  .refine(({ items }) => items.reduce((count, item) => count + (isFilterGroup(item) ? item.items.length : 1), 0) <= FILTER_TREE_MAX_CONDITIONS);
export type FilterTree = z.infer<typeof filterTreeSchema>;

export function isFilterGroup(item: FilterCondition | FilterGroup): item is FilterGroup {
  return "items" in item;
}
