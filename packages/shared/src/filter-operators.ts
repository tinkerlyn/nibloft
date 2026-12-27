/** What views.ts and filter-tree.ts both need while they load. Imports nothing, so neither has to import the other for it. */

export const FILTER_OPERATORS = [
  "contains",
  "not_contains",
  "is",
  "is_not",
  "starts_with",
  "ends_with",
  "eq",
  "neq",
  "gt",
  "lt",
  "gte",
  "lte",
  "before",
  "after",
  "on_or_before",
  "on_or_after",
  "between",
  "within",
  "checked",
  "unchecked",
  "is_empty",
  "is_not_empty",
] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

/** In a condition's `rowIds`: the page the view lies on. */
export const THIS_PAGE = "@page";
/** A reserved field like PAGE_TYPE_FILTER_ID, with the operators "checked" and "unchecked". */
export const BLOCKED_FILTER_ID = "$blocked";
