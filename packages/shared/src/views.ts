import { dayIn } from "./recurrence.js";
import { z } from "zod";
import type { CellValue, DatabaseProperty, DatabaseRow, DatabaseViewInfo, DateValue, FileValue, FoundRow, PropertyType, RelatedRow, RollupValue, SelectOption, ViewConfig } from "./databases.js";
import type { FormulaResult } from "./formula.js";
import { dateTimeFormat, intlLocale, t, tIn, type Locale } from "./i18n/index.js";
import { daysIntoWeek } from "./dates.js";
import {
  columnsBehindOptions,
  columnsForOptions,
  conditionOfNewOption,
  conditionOfRow,
  controllingColumn,
  hasConditions,
  isOffered,
  namedOption,
  offeredOptions,
  orderedOptions,
  withStartingStatus,
  type OfferContext,
  type ViewOffers,
} from "./offered-options.js";
import { BLOCKED_FILTER_ID, FILTER_OPERATORS, THIS_PAGE, type FilterOperator } from "./filter-operators.js";
import type { CellInput } from "./link-changes.js";
import { CATEGORY_COLORS, holdsOne, STATUS_CATEGORIES, statusGroupOf, type StatusCategory } from "./property-meanings.js";
import { rowKeyText } from "./row-keys.js";
import { canControl } from "./show-when.js";
import { dependencyProps, openBlockers } from "./subitems.js";

// Kept here, not imported from databases.ts, which imports this module.
const hasOptions = (type: PropertyType) => type === "select" || type === "multi_select" || type === "status";
const isSingleOption = (type: PropertyType) => type === "select" || type === "status";
export { columnsBehindOptions, columnsForOptions, conditionOfNewOption, conditionOfRow, controllingColumn, hasConditions, isOffered, namedOption, offeredOptions, orderedOptions, withStartingStatus, type OfferContext, type ViewOffers };

/** Filters, sorts and groups of database views. Applied in the browser, on rows the reader can already see. */

export const VIEW_TYPES = ["table", "board", "list", "gallery", "calendar", "timeline"] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

export { BLOCKED_FILTER_ID, FILTER_OPERATORS, THIS_PAGE, type FilterOperator };

/** Relative dates a date filter can compare to (or an exact YYYY-MM-DD date). */
export const RELATIVE_DATES = ["today", "tomorrow", "yesterday", "one_week_ago", "one_week_from_now", "one_month_ago", "one_month_from_now"] as const;

/**
 * "Is relative to today" (operator "within"): a period that moves with the current date.
 * Saved as "this:<unit>" (the current calendar week, month…), "past:<n>:<unit>" or "next:<n>:<unit>".
 */
export const RELATIVE_DIRECTIONS = ["this", "past", "next"] as const;
export const RELATIVE_UNITS = ["day", "week", "month", "year"] as const;
export type RelativeDirection = (typeof RELATIVE_DIRECTIONS)[number];
export type RelativeUnit = (typeof RELATIVE_UNITS)[number];
export interface RelativePeriod {
  direction: RelativeDirection;
  count: number;
  unit: RelativeUnit;
}

/** Reads a "within" value, old periods ("past_week") included. */
export function parseRelativePeriod(value: unknown): RelativePeriod | null {
  if (typeof value !== "string") return null;
  const legacy = /^(past|next)_(week|month|year)$/.exec(value);
  if (legacy) return { direction: legacy[1] as RelativeDirection, count: 1, unit: legacy[2] as RelativeUnit };
  const m = /^(this|past|next):(?:(\d{1,4}):)?(day|week|month|year)$/.exec(value);
  if (!m) return null;
  const direction = m[1] as RelativeDirection;
  const count = direction === "this" ? 1 : Number(m[2] ?? 1);
  if (!count) return null;
  return { direction, count, unit: m[3] as RelativeUnit };
}

export function formatRelativePeriod(p: RelativePeriod): string {
  return p.direction === "this" ? `this:${p.unit}` : `${p.direction}:${Math.max(1, Math.round(p.count))}:${p.unit}`;
}

/** "Is between": both ends of the range, "YYYY-MM-DD/YYYY-MM-DD" (relative dates allowed too). */
export function parseDateRange(value: unknown): [string, string] | null {
  if (typeof value !== "string") return null;
  const parts = value.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return [parts[0], parts[1]];
}

export function formatDateRange(start: string, end: string): string {
  return start <= end ? `${start}/${end}` : `${end}/${start}`;
}

/** A reserved filter field. It uses the same wire format as a property filter so older clients preserve it. */
export const PAGE_TYPE_FILTER_ID = "$pageType";

export interface ViewFilter {
  propertyId: string;
  operator: FilterOperator;
  /** Text, number, option id, user id ("me" for the reader), date or period. */
  value?: string | number | null;
  /**
   * Relations, instead of `value`: exactly these rows, or THIS_PAGE. "contains": the cell has at least one of them;
   * "not_contains": none. Only the ids count, whatever the rows are called.
   */
  rowIds?: string[];
  /**
   * Status columns, instead of `value`: options of these categories, whichever they are. "is": the row's option is in one of
   * them; "is_not": in none, as in a row without a status. "Not closed" is "is_not" with "done" and "cancelled".
   */
  categories?: StatusCategory[];
}

export interface ViewSort {
  propertyId: string;
  direction: "asc" | "desc";
}

export const FILTER_MAX_ROWS = 100;
/** In all filters of a view together, as in the filter tree. */
export const VIEW_FILTER_MAX_ROWS = 1000;

export const viewFilterSchema = z
  .object({
    propertyId: z.string().min(1).max(64),
    operator: z.enum(FILTER_OPERATORS),
    value: z
      .union([z.string().max(500), z.number().finite()])
      .nullable()
      .optional(),
    // Never empty: "none of these" without a row would let every row through.
    rowIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(FILTER_MAX_ROWS)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    categories: z
      .array(z.enum(STATUS_CATEGORIES))
      .min(1)
      .refine((list) => new Set(list).size === list.length)
      .optional(),
  })
  .refine((f) => !f.rowIds || ((f.operator === "contains" || f.operator === "not_contains") && (f.value === undefined || f.value === null)), {
    path: ["rowIds"],
  })
  .refine((f) => !f.categories || ((f.operator === "is" || f.operator === "is_not") && !f.rowIds && (f.value === undefined || f.value === null)), {
    path: ["categories"],
  });
/**
 * Grouped by a relation: which rows of the related database are groups. "all": those without a row here too. "used": those
 * with one. With filters: those that match them (on the related database's columns), with or without a row; the rows that
 * are in none of them aren't shown.
 */
export type RelatedGroups = "all" | "used" | { filters: ViewFilter[]; filterMode?: "and" | "or" };
export const relatedGroupsSchema = z.union([
  z.enum(["all", "used"]),
  z.strictObject({
    // Not on exact rows: a view says nothing yet about rows two databases away.
    filters: z.array(viewFilterSchema.refine((f) => !f.rowIds, { path: ["rowIds"] })).min(1).max(20),
    filterMode: z.enum(["and", "or"]).optional(),
  }),
]);

export const viewSortSchema = z.object({ propertyId: z.string().min(1).max(64), direction: z.enum(["asc", "desc"]) });

/** How a column behaves in filters and sorts. */
export type FilterKind = "text" | "number" | "date" | "checkbox" | "select" | "multi_select" | "people" | "list" | "key" | "page_type" | "blocked";

export const FILTER_OPERATORS_BY_KIND: Record<FilterKind, FilterOperator[]> = {
  page_type: ["is", "is_not"],
  blocked: ["checked", "unchecked"],
  text: ["contains", "not_contains", "is", "is_not", "starts_with", "ends_with", "is_empty", "is_not_empty"],
  number: ["eq", "neq", "gt", "lt", "gte", "lte", "is_empty", "is_not_empty"],
  date: ["is", "before", "after", "on_or_before", "on_or_after", "between", "within", "is_empty", "is_not_empty"],
  checkbox: ["checked", "unchecked"],
  select: ["is", "is_not", "is_empty", "is_not_empty"],
  multi_select: ["contains", "not_contains", "is_empty", "is_not_empty"],
  people: ["contains", "not_contains", "is_empty", "is_not_empty"],
  list: ["contains", "not_contains", "is_empty", "is_not_empty"],
  // An ID column: numbers compare the number, texts what is shown (WEB-12).
  key: ["eq", "neq", "gt", "lt", "gte", "lte", "is", "is_not", "starts_with", "contains", "not_contains", "ends_with", "is_empty", "is_not_empty"],
};
export const NUMBER_OPERATORS: readonly FilterOperator[] = ["eq", "neq", "gt", "lt", "gte", "lte"];

/** What a new filter on a column starts with. */
export const firstOperator = (kind: FilterKind, prop?: { type: string; config?: { numberBy?: unknown } }): FilterOperator =>
  kind === "key" && prop?.config?.numberBy ? "is" : FILTER_OPERATORS_BY_KIND[kind][0]!;

/** Operators that need no value. */
export const VALUELESS_OPERATORS: readonly FilterOperator[] = ["checked", "unchecked", "is_empty", "is_not_empty"];

/** What filters, sorts and groups read besides the rows. */
export interface ViewContext {
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
  rollupTargets: Record<string, DatabaseProperty | null>;
  /** Explicit account context for clients with multiple open accounts. */
  locale?: Locale;
  timeZone?: string;
  weekStartsOn?: 0 | 1;
  /** The reader, for "me" in person filters. */
  me?: string | null;
  /** The page the view lies on, for THIS_PAGE. Without one, a filter that names it lets no row through. */
  page?: string | null;
  /**
   * For a view that is a section of `page` (`viewSectionSchema`): the relation in which its rows name that page. It holds beside
   * whatever filters the view has. A column that is gone, or no relation any more, lets no row through.
   */
  within?: string;
  /**
   * Whether a limit kept a cell from having the value a filter asks for. Given where the filters decide who gets a row:
   * then no condition on that cell is met. The app shows such a row like one with an empty cell, and the reason in it.
   */
  undecided?: (row: DatabaseRow, propertyId: string) => boolean;
}

const TEXT_TYPES: readonly PropertyType[] = ["title", "text", "url", "email", "phone", "plugin"];
const NUMBER_TYPES: readonly PropertyType[] = ["number", "currency", "percent"];
const DATE_TYPES: readonly PropertyType[] = ["date", "created_time", "last_edited_time"];

const isRelativeDate = (value: unknown) => (RELATIVE_DATES as readonly unknown[]).includes(value);
const isDay = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** A filter with another condition, keeping what still makes sense of its value. */
export function withFilterOperator(f: ViewFilter, kind: FilterKind, operator: FilterOperator): ViewFilter {
  if (f.rowIds) {
    if (operator === "contains" || operator === "not_contains") return { ...f, operator };
    const { rowIds: _, ...rest } = f;
    return { ...rest, operator, value: null };
  }
  if (f.categories) {
    if (operator === "is" || operator === "is_not") return { ...f, operator };
    const { categories: _, ...rest } = f;
    return { ...rest, operator, value: null };
  }
  if (VALUELESS_OPERATORS.includes(operator)) return { ...f, operator, value: null };
  // An ID column is compared by its number or by the whole key: what was typed for one says nothing to the other.
  const other = kind === "key" && NUMBER_OPERATORS.includes(operator) !== NUMBER_OPERATORS.includes(f.operator);
  if (kind !== "date") return { ...f, operator, value: other || VALUELESS_OPERATORS.includes(f.operator) ? null : f.value };
  if (operator === "within") return { ...f, operator, value: parseRelativePeriod(f.value) ? f.value : "this:week" };
  if (operator === "between") {
    if (f.operator === "between") return { ...f, operator };
    return { ...f, operator, value: isDay(f.value) ? `${f.value}/` : null };
  }
  if (f.operator === "between") {
    const start = typeof f.value === "string" ? f.value.split("/")[0] : undefined;
    return { ...f, operator, value: start || "today" };
  }
  return { ...f, operator, value: isDay(f.value) || isRelativeDate(f.value) ? f.value : "today" };
}

export function filterKind(prop: DatabaseProperty, ctx: Pick<ViewContext, "rows">): FilterKind {
  const t = prop.type;
  if (TEXT_TYPES.includes(t)) return "text";
  if (NUMBER_TYPES.includes(t)) return "number";
  if (DATE_TYPES.includes(t)) return "date";
  if (t === "checkbox" || t === "select" || t === "multi_select") return t;
  if (t === "status") return "select";
  if (t === "unique_id") return "key";
  if (t === "person" || t === "created_by" || t === "last_edited_by") return "people";
  if (t === "relation" || t === "file") return "list";
  if (t === "rollup" || t === "formula") {
    // Computed columns take the type of what they produce.
    for (const row of ctx.rows) {
      const v = row.values[prop.id] as RollupValue | FormulaResult | null | undefined;
      if (!v || v.kind === "error") continue;
      if (v.kind === "list" || v.kind === "text") return "text";
      if (v.kind === "date") return "date";
      if (v.kind === "boolean") return "checkbox";
      return "number";
    }
    return "text";
  }
  return "text";
}

/** A text as text filters compare it: without accents, in lower case. */
export const filterText = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Day (YYYY-MM-DD, local time) of a stored date or timestamp. */
function dayOf(iso: string, timeZone?: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return timeZone ? dayIn(d, timeZone) : localDay(d);
}

function shiftDay(days: number, months = 0, years = 0, now = new Date()): string {
  const d = new Date(now.getFullYear() + years, now.getMonth() + months, now.getDate() + days);
  return localDay(d);
}

function resolveDate(value: string, now: Date, timeZone?: string): string {
  switch (value) {
    case "today":
      return shiftDay(0, 0, 0, now);
    case "tomorrow":
      return shiftDay(1, 0, 0, now);
    case "yesterday":
      return shiftDay(-1, 0, 0, now);
    case "one_week_ago":
      return shiftDay(-7, 0, 0, now);
    case "one_week_from_now":
      return shiftDay(7, 0, 0, now);
    case "one_month_ago":
      return shiftDay(0, -1, 0, now);
    case "one_month_from_now":
      return shiftDay(0, 1, 0, now);
    default:
      return dayOf(value, timeZone);
  }
}

/** First and last day (YYYY-MM-DD) of a relative period. Weeks start on Monday. */
export function relativePeriodBounds(value: unknown, now = new Date(), weekStartsOn?: 0 | 1): [string, string] | null {
  const p = parseRelativePeriod(value);
  if (!p) return null;
  const today = shiftDay(0, 0, 0, now);
  if (p.direction === "this") {
    const y = now.getFullYear();
    const m = now.getMonth();
    const d = now.getDate();
    switch (p.unit) {
      case "day":
        return [today, today];
      case "week": {
        const into = weekStartsOn === undefined ? daysIntoWeek(now) : (now.getDay() + 7 - weekStartsOn) % 7;
        return [localDay(new Date(y, m, d - into)), localDay(new Date(y, m, d - into + 6))];
      }
      case "month":
        return [localDay(new Date(y, m, 1)), localDay(new Date(y, m + 1, 0))];
      case "year":
        return [`${y}-01-01`, `${y}-12-31`];
    }
  }
  const sign = p.direction === "past" ? -1 : 1;
  const n = sign * p.count;
  const other =
    p.unit === "day"
      ? shiftDay(n, 0, 0, now)
      : p.unit === "week"
        ? shiftDay(7 * n, 0, 0, now)
        : p.unit === "month"
          ? shiftDay(0, n, 0, now)
          : shiftDay(0, 0, n, now);
  return sign < 0 ? [other, today] : [today, other];
}

/** Plain text of a cell, for text filters, text sorts and groups. `key`: the row's key in an ID column. */
export function cellText(prop: DatabaseProperty, value: CellValue, ctx: Omit<ViewContext, "rows" | "me">, key?: string): string {
  if (value === null || value === undefined) return "";
  switch (prop.type) {
    case "select":
    case "status":
      return prop.config.options?.find((o) => o.id === value)?.name ?? "";
    case "multi_select":
      return (value as string[])
        .map((id) => prop.config.options?.find((o) => o.id === id)?.name ?? "")
        .filter(Boolean)
        .join(", ");
    case "unique_id":
      return rowKeyText(prop.config, value, key);
    case "person":
    case "created_by":
    case "last_edited_by":
      return (value as string[])
        .map((id) => ctx.people[id] ?? "")
        .filter(Boolean)
        .join(", ");
    case "relation":
      return (value as string[])
        .map((id) => ctx.related[id]?.title ?? "")
        .filter(Boolean)
        .join(", ");
    case "file":
      return (value as FileValue[]).map((f) => f.name).join(", ");
    case "date":
      return (value as DateValue).start;
    case "checkbox":
      return value ? "true" : "";
    case "rollup": {
      const r = value as RollupValue;
      if (r.kind !== "list") return String(r.value);
      const target = ctx.rollupTargets[prop.id];
      return target
        ? r.values
            .map((v) => cellText(target, v, ctx))
            .filter(Boolean)
            .join(", ")
        : "";
    }
    case "formula": {
      const f = value as FormulaResult;
      if (f.kind === "error") return "";
      if (f.kind === "list") return f.value.join(", ");
      if (f.kind === "boolean") return f.value ? "true" : "";
      return String(f.value);
    }
    default:
      return String(value);
  }
}

function rawValue(prop: DatabaseProperty, row: DatabaseRow): CellValue {
  return prop.type === "title" ? row.title : (row.values[prop.id] ?? null);
}

/** Value of a cell as filters and sorts compare it, for the column's kind. */
function comparable(prop: DatabaseProperty, kind: FilterKind, row: DatabaseRow, ctx: ViewContext): string | number | boolean | string[] | null {
  const v = rawValue(prop, row);
  if (v === null || v === undefined) return kind === "checkbox" ? false : null;
  const computed = prop.type === "rollup" || prop.type === "formula" ? (v as RollupValue | FormulaResult) : null;
  switch (kind) {
    case "number":
      if (computed) return computed.kind !== "list" && computed.kind !== "error" && typeof computed.value === "number" ? computed.value : null;
      return typeof v === "number" ? v : null;
    case "date": {
      if (computed) return computed.kind === "date" ? dayOf(computed.value, ctx.timeZone) : null;
      if (typeof v === "string") return dayOf(v, ctx.timeZone);
      return dayOf((v as DateValue).start, ctx.timeZone);
    }
    case "checkbox":
      if (computed) return computed.kind === "boolean" ? computed.value : false;
      return v === true;
    case "select":
      return typeof v === "string" ? v : null;
    case "multi_select":
    case "people":
      return Array.isArray(v) && v.length ? (v as string[]) : null;
    case "list": {
      const texts = prop.type === "relation" ? (v as string[]).map((id) => ctx.related[id]?.title ?? "") : (v as FileValue[]).map((f) => f.name);
      return texts.length ? texts : null;
    }
    default: {
      const s = cellText(prop, v, ctx, row.keys?.[prop.id]);
      return s === "" ? null : s;
    }
  }
}

/** Whether a filter can be applied (the column exists, the operator fits it, a value is set when needed). */
export function isActiveFilter(f: ViewFilter, ctx: Pick<ViewContext, "properties" | "rows">, kind?: FilterKind): boolean {
  if (f.propertyId === PAGE_TYPE_FILTER_ID) {
    return FILTER_OPERATORS_BY_KIND.page_type.includes(f.operator) && typeof f.value === "string" && f.value.length > 0;
  }
  // Without dependencies there is nothing to be blocked by: as on a column that is gone.
  if (f.propertyId === BLOCKED_FILTER_ID) return FILTER_OPERATORS_BY_KIND.blocked.includes(f.operator) && !!dependencyProps(ctx.properties);
  const prop = ctx.properties.find((p) => p.id === f.propertyId);
  if (!prop || !FILTER_OPERATORS_BY_KIND[kind ?? filterKind(prop, ctx)].includes(f.operator)) return false;
  if (f.rowIds) return prop.type === "relation" && f.rowIds.length > 0 && (f.operator === "contains" || f.operator === "not_contains");
  if (f.categories) return prop.type === "status" && f.categories.length > 0;
  if (f.operator === "between") return !!parseDateRange(f.value);
  if (f.operator === "within") return !!parseRelativePeriod(f.value);
  return VALUELESS_OPERATORS.includes(f.operator) || (f.value !== null && f.value !== undefined && f.value !== "");
}

/** The text of a condition. On exact rows, "contains" reads "is" or "is any of"; "is blocked" is a condition of its own. */
export function operatorKey(
  op: FilterOperator,
  rowIds?: readonly string[],
  kind?: FilterKind,
): `filter.op.${FilterOperator | "any_of" | "none_of" | "blocked" | "not_blocked"}` {
  if (kind === "blocked") return op === "unchecked" ? "filter.op.not_blocked" : "filter.op.blocked";
  if (!rowIds || (op !== "contains" && op !== "not_contains")) return `filter.op.${op}`;
  if (rowIds.length > 1) return op === "contains" ? "filter.op.any_of" : "filter.op.none_of";
  return op === "contains" ? "filter.op.is" : "filter.op.is_not";
}

/** A view's settings without "this page": what it named there, when they go where there is none. */
export function withoutPage<T extends Pick<ViewOrderConfig, "filters" | "simpleFilters">>(config: T, page: string): T {
  const named = (list: ViewFilter[]) => list.map((f) => (f.rowIds ? { ...f, rowIds: namedRows(f, page)! } : f));
  return { ...config, ...(config.filters && { filters: named(config.filters) }), ...(config.simpleFilters && { simpleFilters: named(config.simpleFilters) }) };
}

/** The rows a filter names, on the page its view lies on. Null when it asks for that page and there is none. */
export function namedRows(f: Pick<ViewFilter, "rowIds">, page: string | null | undefined): string[] | null {
  const ids = f.rowIds ?? [];
  if (!ids.includes(THIS_PAGE)) return ids;
  return page ? [...new Set(ids.map((id) => (id === THIS_PAGE ? page : id)))] : null;
}

/** Every filter of a view: the simple ones, then the advanced ones. */
export const viewFilters = (config: Pick<ViewOrderConfig, "filters" | "simpleFilters">): ViewFilter[] => [
  ...(config.simpleFilters ?? []),
  ...(config.filters ?? []),
];

/** Whether a view can only be shown on a page: one of its filters asks for "this page". */
export const needsPage = (config: Pick<ViewOrderConfig, "filters" | "simpleFilters">): boolean =>
  viewFilters(config).some((f) => f.rowIds?.includes(THIS_PAGE));

/** A filter on exactly these rows. Asked for "this page" without one, it lets no row through, also with "not_contains". */
function exactFilter(f: ViewFilter, page: string | null | undefined): (row: DatabaseRow) => boolean {
  const named = namedRows(f, page);
  if (!named) return () => false;
  const ids = new Set(named);
  const wanted = f.operator === "contains";
  return (row) => ((row.values[f.propertyId] as string[] | null | undefined) ?? []).some((id) => ids.has(id)) === wanted;
}

/** A filter on the categories of a status column's options. A row without a status, or whose option is gone, is in none. */
function categoryFilter(f: ViewFilter, prop: DatabaseProperty): (row: DatabaseRow) => boolean {
  const ids = new Set(optionsInCategories(prop, f.categories!).map(({ id }) => id));
  const wanted = f.operator === "is";
  return (row) => ids.has(row.values[prop.id] as string) === wanted;
}

/** The options of a status column in some of the categories, in display order. */
export const optionsInCategories = (prop: Pick<DatabaseProperty, "type" | "config">, categories: readonly StatusCategory[]): SelectOption[] =>
  orderedOptions(prop).filter((option) => categories.includes(statusGroupOf(option)));

/** "Is blocked" and its opposite, worked out once for all the rows. */
function blockedFilter(f: ViewFilter, ctx: Pick<ViewContext, "properties" | "rows">): (row: DatabaseRow) => boolean {
  const blocked = openBlockers(ctx.properties, ctx.rows);
  const wanted = f.operator === "checked";
  return (row) => blocked.has(row.id) === wanted;
}

/** What the filters of a view compare of the row they are at, by column: a long text is read once, not by each of them. */
type FilteredCells = Map<string, { row: DatabaseRow; value: ReturnType<typeof comparable>; text?: string }>;

export function matchesFilter(row: DatabaseRow, f: ViewFilter, ctx: ViewContext, now = new Date(), preparedKind?: FilterKind, cells: FilteredCells = new Map()): boolean {
  if (f.propertyId === PAGE_TYPE_FILTER_ID) {
    const matches = (row.pageType ?? "document") === f.value;
    return f.operator === "is_not" ? !matches : matches;
  }
  if (f.propertyId === BLOCKED_FILTER_ID) return blockedFilter(f, ctx)(row);
  const prop = ctx.properties.find((p) => p.id === f.propertyId)!;
  if (f.rowIds) return exactFilter(f, ctx.page)(row);
  if (f.categories) return categoryFilter(f, prop)(row);
  const kind = preparedKind ?? filterKind(prop, ctx);
  let cell = cells.get(prop.id);
  if (cell?.row !== row) cells.set(prop.id, (cell = { row, value: comparable(prop, kind, row, ctx) }));
  const v = cell.value;
  const empty = v === null || v === false;
  if (f.operator === "is_empty") return kind === "checkbox" ? v === false : empty;
  if (f.operator === "is_not_empty") return kind === "checkbox" ? v === true : !empty;
  if (f.operator === "checked") return v === true;
  if (f.operator === "unchecked") return v !== true;
  const target = f.value!;

  // The numbers of an ID column stay comparable whatever stands before them.
  const compared = kind === "key" && NUMBER_OPERATORS.includes(f.operator) ? "number" : kind;
  switch (compared) {
    case "key":
    case "text": {
      const s = (cell.text ??= filterText(typeof v === "string" ? v : ""));
      const t = filterText(String(target));
      switch (f.operator) {
        case "contains":
          return s.includes(t);
        case "not_contains":
          return !s.includes(t);
        case "is":
          return s === t;
        case "is_not":
          return s !== t;
        case "starts_with":
          return s.startsWith(t);
        case "ends_with":
          return s.endsWith(t);
      }
      return true;
    }
    case "number": {
      const n = Number(target);
      const v = kind === "key" ? rawValue(prop, row) : cell.value;
      if (typeof v !== "number") return f.operator === "neq";
      switch (f.operator) {
        case "eq":
          return v === n;
        case "neq":
          return v !== n;
        case "gt":
          return v > n;
        case "lt":
          return v < n;
        case "gte":
          return v >= n;
        case "lte":
          return v <= n;
      }
      return true;
    }
    case "date": {
      if (typeof v !== "string") return false;
      if (f.operator === "within") {
        const b = relativePeriodBounds(target, now, ctx.weekStartsOn);
        return !!b && v >= b[0] && v <= b[1];
      }
      if (f.operator === "between") {
        const range = parseDateRange(target);
        if (!range) return true;
        const [a, b] = range.map((d) => resolveDate(d, now, ctx.timeZone)).sort() as [string, string];
        return v >= a && v <= b;
      }
      const day = resolveDate(String(target), now, ctx.timeZone);
      switch (f.operator) {
        case "is":
          return v === day;
        case "before":
          return v < day;
        case "after":
          return v > day;
        case "on_or_before":
          return v <= day;
        case "on_or_after":
          return v >= day;
      }
      return true;
    }
    case "select":
      return f.operator === "is" ? v === target : v !== target;
    case "multi_select":
    case "people": {
      const id = target === "me" ? ctx.me : String(target);
      const has = Array.isArray(v) && !!id && v.includes(id);
      return f.operator === "contains" ? has : !has;
    }
    case "list": {
      const t = filterText(String(target));
      const has = Array.isArray(v) && v.some((s) => filterText(s).includes(t));
      return f.operator === "contains" ? has : !has;
    }
  }
  return true;
}

const collators = new Map<string, Intl.Collator>();
const collator = {
  compare: (a: string, b: string) => {
    const locale = intlLocale();
    let c = collators.get(locale);
    if (!c) collators.set(locale, (c = new Intl.Collator(locale, { numeric: true, sensitivity: "base" })));
    return c.compare(a, b);
  },
};

/** Sorting reads the start of a text only: rows whose texts begin with the same thousand characters keep their order. */
const SORTED_CHARACTERS = 1_000;

function sortKey(prop: DatabaseProperty, kind: FilterKind, row: DatabaseRow, ctx: ViewContext): string | number | null {
  // By prefix, then number: texts are compared with the numbers in them as numbers. Without a key, by number.
  if (kind === "key") return row.keys?.[prop.id] ?? (rawValue(prop, row) as number | null);
  const v = comparable(prop, kind, row, ctx);
  if (v === null) return null;
  switch (kind) {
    case "checkbox":
      return v ? 1 : 0;
    case "select": {
      // Options sort in their configured order. Status options are grouped by category first.
      const options = orderedOptions(prop);
      const i = options.findIndex((o) => o.id === v);
      return i < 0 ? null : i;
    }
    case "multi_select": {
      const i = prop.config.options?.findIndex((o) => o.id === (v as string[])[0]) ?? -1;
      return i < 0 ? null : i;
    }
    case "people":
      return (v as string[]).map((id) => ctx.people[id] ?? "").join(", ").slice(0, SORTED_CHARACTERS);
    case "list":
      return (v as string[]).join(", ").slice(0, SORTED_CHARACTERS);
    default:
      return typeof v === "string" ? v.slice(0, SORTED_CHARACTERS) : (v as number);
  }
}

type ViewOrderConfig = { filters?: ViewFilter[]; filterMode?: "and" | "or"; simpleFilters?: ViewFilter[]; sorts?: ViewSort[] };

function compareText(a: string, b: string, locale: string) {
  let comparator = collators.get(locale);
  if (!comparator) collators.set(locale, (comparator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" })));
  return comparator.compare(a, b);
}

const namesPage = (propertyId: string): ViewFilter => ({ propertyId, operator: "contains", rowIds: [THIS_PAGE] });

/** Prepare the same filter and sort predicates for a whole view or individual rows. */
export function prepareView(ctx: ViewContext, config: ViewOrderConfig, now = new Date()) {
  const properties = new Map(ctx.properties.map((p) => [p.id, p]));
  const kinds = new Map<string, FilterKind>();
  const kindOf = (id: string) => {
    const property = properties.get(id);
    if (!property) return;
    if (!kinds.has(id)) kinds.set(id, filterKind(property, ctx));
    return kinds.get(id);
  };
  const cells: FilteredCells = new Map();
  const makeFilter = (f: ViewFilter) => {
    const kind = kindOf(f.propertyId);
    if (!isActiveFilter(f, ctx, kind)) return;
    const matches =
      f.propertyId === BLOCKED_FILTER_ID
        ? blockedFilter(f, ctx)
        : f.rowIds
          ? exactFilter(f, ctx.page)
          : f.categories
            ? categoryFilter(f, properties.get(f.propertyId)!)
            : (r: DatabaseRow) => matchesFilter(r, f, ctx, now, kind, cells);
    return (r: DatabaseRow) => !ctx.undecided?.(r, f.propertyId) && matches(r);
  };
  const simple = (config.simpleFilters ?? []).flatMap((f) => makeFilter(f) ?? []);
  if (ctx.within) simple.unshift(properties.get(ctx.within)?.type === "relation" ? exactFilter(namesPage(ctx.within), ctx.page) : () => false);
  const filters = (config.filters ?? []).flatMap((f) => makeFilter(f) ?? []);
  const sorted = new Set<string>();
  const sorts = (config.sorts ?? []).flatMap((s) => {
    const prop = properties.get(s.propertyId);
    // A column that is sorted by already has nothing left to say.
    return prop && sorted.size < sorted.add(prop.id).size ? [{ prop, kind: kindOf(prop.id)!, direction: s.direction }] : [];
  });
  const locale = ctx.locale ? intlLocale(ctx.locale, null) : intlLocale();
  if (ctx.timeZone) {
    const [year, month, day] = dayIn(now, ctx.timeZone).split("-").map(Number) as [number, number, number];
    now = new Date(year, month - 1, day);
  }
  return {
    kinds,
    hasFilters: simple.length > 0 || filters.length > 0,
    hasSorts: sorts.length > 0,
    includes: (r: DatabaseRow) =>
      simple.every((f) => f(r)) && (!filters.length || (config.filterMode === "or" ? filters.some((f) => f(r)) : filters.every((f) => f(r)))),
    keys: (row: DatabaseRow) => sorts.map(({ prop, kind }) => sortKey(prop, kind, row, ctx)),
    compare(a: readonly (string | number | null)[], b: readonly (string | number | null)[]): number {
      for (let i = 0; i < sorts.length; i++) {
        const x = a[i]!;
        const y = b[i]!;
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        const c = typeof x === "number" && typeof y === "number" ? x - y : compareText(String(x), String(y), locale);
        if (c) return sorts[i]!.direction === "desc" ? -c : c;
      }
      return 0;
    },
  };
}

/** Rows of a view: filtered (simple filters, all of them, then the advanced filter), then sorted (empty values last). */
export function applyView(ctx: ViewContext, config: ViewOrderConfig, now = new Date()): DatabaseRow[] {
  const pipeline = prepareView(ctx, config, now);
  const rows = pipeline.hasFilters ? ctx.rows.filter(pipeline.includes) : ctx.rows;
  if (!pipeline.hasSorts) return rows;
  return rows
    .map((row) => ({ row, keys: pipeline.keys(row) }))
    .sort((a, b) => pipeline.compare(a.keys, b.keys))
    .map(({ row }) => row);
}

/** Types offered by the view's sort editor. */
export function canSortBy(type: PropertyType): boolean {
  return type !== "file" && type !== "button";
}

/** Types a view can be grouped by. */
export function canGroupBy(type: PropertyType): boolean {
  return type !== "title" && type !== "file" && type !== "button" && type !== "unique_id";
}

/** Types whose groups can receive rows (board drag and drop, "new" in a group). */
export function canMoveBetweenGroups(type: PropertyType): boolean {
  return ["select", "status", "multi_select", "checkbox", "person", "text", "url", "email", "phone", "number", "currency", "percent", "plugin"].includes(type);
}

/** Types whose groups can receive rows where the rows of a relation are groups that can be asked for (`GET /databases/:id/groups`). */
export const takesDroppedRows = (type: PropertyType): boolean => type === "relation" || canMoveBetweenGroups(type);

export interface RowGroup {
  /** "" is the group of rows without a value. */
  key: string;
  label: string;
  option?: SelectOption;
  /** Grouped by a relation: the related row, when it is known. */
  related?: Pick<RelatedRow, "title" | "icon" | "pageType"> & { key?: string };
  rows: DatabaseRow[];
}

/** By which of its two groupings a view splits its rows, and the settings that go with each. */
export type GroupAxis = "groupBy" | "subGroupBy";
export const GROUP_SETTINGS = {
  groupBy: { collapsed: "collapsedGroups", order: "groupOrder", related: "relatedGroups", categories: "groupCategories" },
  subGroupBy: { collapsed: "collapsedSubGroups", order: "subGroupOrder", related: "relatedSubGroups", categories: "subGroupCategories" },
} as const;

/** What a board has columns for once it is newly grouped by this column: each row of another database, also those without a card. */
export const relatedGroupsOnGrouping = (prop: DatabaseProperty | null | undefined, databaseId: string): RelatedGroups | undefined =>
  prop?.type === "relation" && prop.config.databaseId !== databaseId ? "all" : undefined;

/** Whether a view's groups are the categories of a status column's options. */
export const groupsByCategory = (
  prop: Pick<DatabaseProperty, "id" | "type"> | null | undefined,
  config: Pick<ViewConfig, GroupAxis | "groupCategories" | "subGroupCategories">,
  axis: GroupAxis = "groupBy",
): boolean => prop?.type === "status" && config[axis] === prop.id && config[GROUP_SETTINGS[axis].categories] === true;

/**
 * The settings of a view once it is grouped by another column, or by the categories of a status column (`byCategory`): what
 * was folded, put in order or chosen belonged to the former groups.
 */
export const groupedBy = (axis: GroupAxis, prop: DatabaseProperty | null, view: { type: ViewType; databaseId: string }, byCategory = false) => {
  const { collapsed, order, related, categories } = GROUP_SETTINGS[axis];
  return {
    [axis]: prop?.id ?? null,
    [collapsed]: [],
    [order]: [],
    [related]: view.type === "board" ? relatedGroupsOnGrouping(prop, view.databaseId) : undefined,
    [categories]: (byCategory && prop?.type === "status") || undefined,
  } as Pick<ViewConfig, GroupAxis>;
};

/** Which related rows are groups of a view. Only a board has empty ones, and only when it says so (`relatedGroupsOnGrouping`). */
export function relatedGroupsOf(view: { type: ViewType; config: ViewConfig }, axis: GroupAxis): RelatedGroups {
  return (view.type === "board" && view.config[GROUP_SETTINGS[axis].related]) || "used";
}

/**
 * The rows of a related database that are groups, in their order. `empty`: also those without a row. `only`: and no others.
 * `later`: ids of rows that come after these, in the same order, for groups there are all the same.
 */
export interface RelatedGroupRows {
  rows: readonly (Pick<FoundRow, "id" | "title" | "icon" | "key"> & { pageType?: string })[];
  later?: readonly string[];
  empty?: boolean;
  only?: boolean;
}

const viewText = (ctx: ViewContext, key: Parameters<typeof t>[0], args?: Record<string, string>) => (ctx.locale ? tIn(ctx.locale, key, args) : t(key, args));

const monthLabel = (d: Date) => dateTimeFormat({ month: "long", year: "numeric" }).format(d);

const CATEGORY_KEY = "$";
/** Grouped by category: the key of a category's group. No option has such an id. */
export const categoryGroupKey = (category: StatusCategory): string => `${CATEGORY_KEY}${category}`;
/** The category whose group has this key, in a view grouped by a status column. */
export const categoryOfGroup = (prop: Pick<DatabaseProperty, "type">, key: string): StatusCategory | undefined =>
  prop.type === "status" ? STATUS_CATEGORIES.find((category) => categoryGroupKey(category) === key) : undefined;

/** Keys (and labels) of the groups a row belongs to; a row can be in several groups (multi-select, people). */
function groupKeysOf(prop: DatabaseProperty, row: DatabaseRow, ctx: ViewContext): { key: string; label: string }[] {
  const v = rawValue(prop, row);
  if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length))
    return prop.type === "checkbox" ? [{ key: "false", label: viewText(ctx, "group.unchecked") }] : [];
  switch (prop.type) {
    case "checkbox":
      return [{ key: String(v === true), label: v === true ? viewText(ctx, "group.checked") : viewText(ctx, "group.unchecked") }];
    case "select":
    case "status":
    case "multi_select":
      return (Array.isArray(v) ? (v as string[]) : [v as string])
        .filter((id) => prop.config.options?.some((o) => o.id === id))
        .map((id) => ({ key: id, label: "" }));
    case "person":
    case "created_by":
    case "last_edited_by":
      return (v as string[]).map((id) => ({ key: id, label: ctx.people[id] ?? "?" }));
    case "relation":
      return (v as string[]).map((id) => ({ key: id, label: ctx.related[id]?.title || viewText(ctx, "common.untitled") }));
    case "date":
    case "created_time":
    case "last_edited_time": {
      const day = dayOf(typeof v === "string" ? v : (v as DateValue).start, ctx.timeZone);
      const month = day.slice(0, 7);
      return [
        {
          key: month,
          label: ctx.locale
            ? dateTimeFormat({ month: "long", year: "numeric" }, intlLocale(ctx.locale, null)).format(new Date(`${month}-01T00:00:00`))
            : monthLabel(new Date(`${month}-01T00:00:00`)),
        },
      ];
    }
    case "number":
    case "currency":
    case "percent":
      return [{ key: String(v), label: String(v) }];
    default: {
      const s = cellText(prop, v, ctx, row.keys?.[prop.id]);
      return s ? [{ key: s, label: s }] : [];
    }
  }
}

/**
 * Groups the (already filtered and sorted) rows by a column. Select columns list all their options,
 * in order, so empty groups can still receive rows; other groups follow their natural order,
 * unless the view puts them in its own (`order`, groups moved by hand). With `related`, the groups of a relation follow the
 * order of these rows; the others come after them, by title. With `offered` (`optionsOfBoard`), any other option is a group only
 * if a row has it. With `byCategory` (`groupsByCategory`), the groups of a status column are the categories it has options of.
 */
export function groupRows(
  prop: DatabaseProperty,
  rows: DatabaseRow[],
  ctx: ViewContext,
  order?: string[] | null,
  related?: RelatedGroupRows,
  offered: ReadonlySet<string> | null = null,
  byCategory = false,
): RowGroup[] {
  const groups = new Map<string, RowGroup>();
  const empty: RowGroup = { key: "", label: viewText(ctx, "group.none", { name: prop.name.toLowerCase() }), rows: [] };
  const categories = byCategory && prop.type === "status";
  const categoryOf = new Map(categories ? orderedOptions(prop).map((o) => [o.id, statusGroupOf(o)]) : []);
  if (categories) {
    for (const category of new Set(categoryOf.values())) {
      const key = categoryGroupKey(category);
      const label = viewText(ctx, `status.group.${category}`);
      // Drawn as an option is, wherever groups are.
      groups.set(key, { key, label, option: { id: key, name: label, color: CATEGORY_COLORS[category], group: category }, rows: [] });
    }
  } else if (hasOptions(prop.type)) {
    for (const o of orderedOptions(prop)) groups.set(o.id, { key: o.id, label: o.name, option: o, rows: [] });
  }
  if (prop.type === "checkbox") {
    groups.set("true", { key: "true", label: viewText(ctx, "group.checked"), rows: [] });
    groups.set("false", { key: "false", label: viewText(ctx, "group.unchecked"), rows: [] });
  }
  for (const row of rows) {
    const keys = groupKeysOf(prop, row, ctx);
    if (!keys.length) empty.rows.push(row);
    for (const k of keys) {
      const category = categoryOf.get(k.key);
      if (category) k.key = categoryGroupKey(category);
      let g = groups.get(k.key);
      if (!g) groups.set(k.key, (g = { key: k.key, label: k.label, rows: [] }));
      g.rows.push(row);
    }
  }
  let list = [...groups.values()];
  if (offered) {
    const shown = categories ? new Set([...offered].flatMap((id) => categoryOf.get(id) ?? []).map(categoryGroupKey)) : offered;
    list = list.filter((g) => g.rows.length || !g.option || shown.has(g.key));
  }
  if (DATE_TYPES.includes(prop.type)) list.sort((a, b) => (a.key < b.key ? -1 : 1));
  else if (NUMBER_TYPES.includes(prop.type)) list.sort((a, b) => Number(a.key) - Number(b.key));
  else if (!hasOptions(prop.type) && prop.type !== "checkbox")
    list.sort((a, b) => (ctx.locale ? compareText(a.label, b.label, intlLocale(ctx.locale, null)) : collator.compare(a.label, b.label)));
  if (prop.type === "relation" && related) list = relatedGroups(list, related, ctx);
  if (prop.type !== "checkbox") list = [...list, empty];
  return orderGroups(list, order);
}

function relatedGroups(used: RowGroup[], { rows, later = [], empty, only }: RelatedGroupRows, ctx: ViewContext): RowGroup[] {
  const known = new Map(used.map((g) => [g.key, g]));
  // A row named by a cell comes with the rows on screen: its title there is as new as they are.
  const named = (g: RowGroup, key?: string): RowGroup => {
    const row = ctx.related[g.key];
    return row ? { ...g, related: { title: row.title, icon: row.icon, pageType: row.pageType, key: key ?? Object.values(row.keys ?? {})[0] } } : g;
  };
  const listed = rows.flatMap(({ id, title, icon, pageType, key }) => {
    const group = known.get(id);
    if (group) return [named(group, key)];
    return empty ? [{ key: id, label: title || viewText(ctx, "common.untitled"), related: { title, icon, pageType, key }, rows: [] }] : [];
  });
  if (only) return listed;
  const placed = new Set(rows.map(({ id }) => id));
  const next = later.flatMap((id) => (placed.has(id) ? [] : (known.get(id) ?? [])));
  for (const id of later) placed.add(id);
  return [...listed, ...[...next, ...used.filter((g) => !placed.has(g.key))].map((g) => named(g))];
}

/**
 * Puts groups in the order a view saved (groups moved by hand). The groups it doesn't name (a new option, a new value)
 * keep their natural place among the others.
 */
export function orderGroups<T extends { key: string }>(groups: T[], order?: string[] | null): T[] {
  if (!order?.length) return groups;
  const rank = new Map(order.map((k, i) => [k, i]));
  const listed = groups.filter((g) => rank.has(g.key)).sort((a, b) => rank.get(a.key)! - rank.get(b.key)!);
  let i = 0;
  return groups.map((g) => (rank.has(g.key) ? listed[i++]! : g));
}

/**
 * Order a view saves when group `key` is dropped before (or after) group `target`, from the groups shown in order.
 * Groups saved before but not shown now (filtered out) stay in the list, at the end.
 */
export function moveGroup(keys: string[], key: string, target: string, after: boolean, saved: string[] = []): string[] {
  const rest = keys.filter((k) => k !== key);
  const at = rest.indexOf(target);
  if (key === target || at < 0 || !keys.includes(key)) return keys;
  rest.splice(at + (after ? 1 : 0), 0, key);
  const shown = new Set(rest);
  return [...rest, ...saved.filter((k) => !shown.has(k))].slice(0, 500);
}

/**
 * The option a row gets in a category: the first one offered there (`offers`), else the first of all. `fits`: and only one of
 * these.
 */
function optionForCategories(prop: DatabaseProperty, categories: readonly StatusCategory[], offers: OfferContext | null, fits: (option: SelectOption) => boolean = () => true) {
  const options = optionsInCategories(prop, categories).filter(fits);
  return options.find((option) => isOffered(option, offers)) ?? options[0];
}

/**
 * New value of a cell when its row moves from one group to another. `offers`: for a view grouped by category, what the row
 * can be given there; a row that is in the category already keeps its option.
 */
export function moveToGroup(prop: DatabaseProperty, value: CellValue, from: string, to: string, offers: OfferContext | null = null): CellValue {
  const category = categoryOfGroup(prop, to);
  if (category) {
    if (optionsInCategories(prop, [category]).some(({ id }) => id === value)) return value;
    return optionForCategories(prop, [category], offers)?.id ?? value;
  }
  switch (prop.type) {
    case "checkbox":
      return to === "true";
    case "multi_select":
    case "relation":
    case "person": {
      if (holdsOne(prop)) return to ? [to] : [];
      const list = ((value as string[] | null) ?? []).filter((id) => id !== from && id !== to);
      return to ? [...list, to] : list;
    }
    case "number":
    case "currency":
    case "percent":
      return to === "" ? null : Number(to);
    default:
      return to === "" ? null : to;
  }
}

/**
 * What to write when a row moves from one group to another. Of a relation only the two links that change, so that entries
 * the board can't show, such as a sprint in the trash, stay. A cell that takes one entry gets the new one.
 */
export function moveInput(prop: DatabaseProperty, value: CellValue, from: string, to: string, offers: OfferContext | null = null): CellInput {
  if (prop.type !== "relation" || (to && holdsOne(prop))) return moveToGroup(prop, value, from, to, offers);
  return { ...(to && { add: [to] }), ...(from && { remove: [from] }) };
}

/**
 * The cells to write when a row moves to other groups: on a board of a column and a row of columns, at once. Which option of a
 * category it gets can depend on the other group, so that one is worked out last. Moves to where the row is are none.
 */
export function moveInputs(
  properties: DatabaseProperty[],
  row: { values: Readonly<Record<string, CellValue | undefined>> },
  moves: readonly { prop: DatabaseProperty; from: string; to: string }[],
): Record<string, CellInput> {
  const inputs: Record<string, CellInput> = {};
  const settled: Record<string, CellValue | undefined> = { ...row.values };
  for (const last of [false, true])
    for (const { prop, from, to } of moves) {
      if (from === to || !!categoryOfGroup(prop, to) !== last) continue;
      const value = row.values[prop.id] ?? null;
      const offers = { properties, values: settled };
      inputs[prop.id] = moveInput(prop, value, from, to, offers);
      settled[prop.id] = moveToGroup(prop, value, from, to, offers);
    }
  return inputs;
}

/**
 * What a new row added from a view starts with, so it shows up in that view: the values its filters ask for, and the group
 * it was added to. `links`: relation columns filtered on a row or on a title ("Course contains Biological psychology"),
 * with that row's id or those texts; the server links the rows of the related database they name (see `linkedRow`), and
 * leaves out what this person can't link. `pageType`: the type a view filtered on one type asks for ("Page type is
 * Notebook"); absent for Documents.
 */
export interface NewRowValues {
  values: Record<string, CellValue>;
  links: Record<string, string[]>;
  pageType?: string;
}

const pushUnique = <T>(list: T[] | undefined, item: T): T[] => (list?.includes(item) ? list : [...(list ?? []), item]);

type FilterConfig = { filters?: ViewFilter[]; filterMode?: "and" | "or"; simpleFilters?: ViewFilter[] };

/** The filters every row of the view passes. */
function requiredFilters(ctx: Pick<ViewContext, "properties" | "rows" | "within">, config: FilterConfig): ViewFilter[] {
  const advanced = (config.filters ?? []).filter((f) => isActiveFilter(f, ctx));
  const simple = (config.simpleFilters ?? []).filter((f) => isActiveFilter(f, ctx));
  if (ctx.within && ctx.properties.some(({ id, type }) => id === ctx.within && type === "relation")) simple.unshift(namesPage(ctx.within));
  // With "or", a single matching filter is enough: don't guess which one. Simple filters always all apply.
  return config.filterMode !== "or" || advanced.length === 1 ? [...simple, ...advanced] : simple;
}

/** What an active filter says about every row it lets through: one of these values is in the cell. Null when it says nothing so exact. */
function valuesLeft(f: ViewFilter, prop: DatabaseProperty, ctx: Pick<ViewContext, "me" | "page">): string[] | null {
  const op = f.operator;
  if (prop.type === "checkbox") return op === "checked" ? ["true"] : op === "unchecked" ? ["false"] : null;
  if (op === "is_empty") return [];
  if (op !== (isSingleOption(prop.type) ? "is" : "contains")) return null;
  // A title is no exact filter: other rows can have it, or get it.
  if (prop.type === "relation") return f.rowIds ? (namedRows(f, ctx.page) ?? []) : null;
  if (f.value === "me" && prop.type === "person") return ctx.me ? [ctx.me] : [];
  if (f.categories) return optionsInCategories(prop, f.categories).map(({ id }) => id);
  return [String(f.value)];
}

/**
 * The options that are columns of a board also without a card: those offered in it. Null: all of them. A visitor of a public
 * page is told by the server, where its settings leave some out.
 */
export function optionsOfBoard(ctx: Parameters<typeof offersOfView>[0], view: Pick<DatabaseViewInfo, "config" | "optionGroups">, prop: DatabaseProperty): ReadonlySet<string> | null {
  if (view.optionGroups) return new Set(view.optionGroups);
  return hasConditions(prop) ? new Set(offeredOptions(prop, offersOfView(ctx, view.config)).map(({ id }) => id)) : null;
}

/**
 * For the options offered in a view: the values its filters leave for a column, in every row it can show. A view of one
 * project offers what that project does; one of several, or of all, what any of them does.
 */
export function offersOfView(ctx: Pick<ViewContext, "properties" | "rows" | "me" | "page" | "within">, config: FilterConfig): ViewOffers {
  const left = new Map<string, string[] | null>();
  const work = (id: string): string[] | null => {
    const prop = ctx.properties.find((p) => p.id === id);
    if (!prop || !canControl(prop.type)) return null;
    const valuesOf = (f: ViewFilter) => (f.propertyId === id ? valuesLeft(f, prop, ctx) : null);
    const sets = requiredFilters(ctx, config).flatMap((f) => {
      const values = valuesOf(f);
      return values ? [values] : [];
    });
    const either = config.filterMode === "or" ? (config.filters ?? []).filter((f) => isActiveFilter(f, ctx)) : [];
    if (either.length > 1) {
      const values = either.map(valuesOf);
      if (!values.includes(null)) sets.push([...new Set(values.flatMap((ids) => ids!))]);
    }
    if (!sets.length) return null;
    if (isSingleOption(prop.type) || prop.type === "checkbox" || holdsOne(prop)) return sets.reduce((a, b) => a.filter((value) => b.includes(value)));
    // Several entries, one of each list at least. A list that holds all of another says nothing more than that one.
    const narrower = (a: string[], b: string[]) => a.length < b.length && a.every((value) => b.includes(value));
    return [...new Set(sets.filter((set) => !sets.some((other) => narrower(other, set))).flat())];
  };
  return {
    properties: ctx.properties,
    only(id) {
      if (!left.has(id)) left.set(id, work(id));
      return left.get(id)!;
    },
  };
}

export function newRowValues(
  ctx: Pick<ViewContext, "properties" | "rows" | "me" | "page" | "within" | "weekStartsOn" | "timeZone"> & { related?: Record<string, { title: string }> },
  config: { filters?: ViewFilter[]; filterMode?: "and" | "or"; simpleFilters?: ViewFilter[] },
  /** The group it was added to; on a board with two groupings, the column and the row of columns. */
  group?: { prop: DatabaseProperty; key: string } | { prop: DatabaseProperty; key: string }[],
  now = new Date(),
): NewRowValues {
  const groups = group ? [group].flat() : [];
  const values: Record<string, CellValue> = {};
  const links: Record<string, string[]> = {};
  const texts: { prop: DatabaseProperty; text: string }[] = [];
  let pageType: string | undefined;
  const required = requiredFilters(ctx, config);
  for (const f of required) {
    if (f.propertyId === PAGE_TYPE_FILTER_ID) {
      if (f.operator === "is" && f.value !== "document") pageType = f.value as string;
      continue;
    }
    // No link is made up: a new row waits for nothing.
    if (f.propertyId === BLOCKED_FILTER_ID) continue;
    const prop = ctx.properties.find((p) => p.id === f.propertyId)!;
    const op = f.operator;
    // Which option of the category depends on the rest of the row: below.
    if (f.categories) continue;
    if (isSingleOption(prop.type) && op === "is") values[prop.id] = f.value as string;
    // Said in so many words: the server gives a row without a status the one it starts with.
    else if (prop.type === "status" && op === "is_empty" && hasConditions(prop)) values[prop.id] = null;
    else if (prop.type === "multi_select" && op === "contains") values[prop.id] = pushUnique(values[prop.id] as string[] | undefined, f.value as string);
    else if (prop.type === "person" && op === "contains") {
      const id = f.value === "me" ? ctx.me : (f.value as string);
      // A view filtered on two people shows no row of a column with "one entry only": the first one is as good as the other.
      if (id && !(holdsOne(prop) && values[prop.id])) values[prop.id] = pushUnique(values[prop.id] as string[] | undefined, id);
    } else if (prop.type === "relation" && op === "contains") {
      // One of several rows: don't guess which.
      const named = f.rowIds && namedRows(f, ctx.page);
      if (!f.rowIds) texts.push({ prop, text: String(f.value).trim() });
      else if (named?.length === 1) links[prop.id] = pushUnique(links[prop.id], named[0]!);
    } else if (prop.type === "checkbox" && (op === "checked" || op === "unchecked")) values[prop.id] = op === "checked";
    else if (NUMBER_TYPES.includes(prop.type) && (op === "eq" || op === "gte" || op === "lte")) values[prop.id] = Number(f.value);
    else if (["text", "url", "email", "phone", "plugin"].includes(prop.type) && ["is", "contains", "starts_with", "ends_with"].includes(op))
      values[prop.id] = String(f.value);
    else if (prop.type === "date") {
      // A day the filter keeps: the one it names, or the first of its range.
      let day: string | null = null;
      if (op === "is" || op === "on_or_before" || op === "on_or_after") day = resolveDate(String(f.value), now, ctx.timeZone);
      else if (op === "between")
        day = parseDateRange(f.value)!
          .map((d) => resolveDate(d, now, ctx.timeZone))
          .sort()[0]!;
      else if (op === "within") day = relativePeriodBounds(f.value, now, ctx.weekStartsOn)![0];
      if (day) values[prop.id] = { start: day, end: null };
    }
  }
  // In a column with "one entry only", the group it was added to counts and not another row the view is filtered on.
  for (const { prop, key } of groups)
    if (key && prop.type === "relation") links[prop.id] = holdsOne(prop) ? [key] : pushUnique(links[prop.id], key);
  // "Contains Autumn" in the column "Autumn break": that row fits the text already, which may be the whole title of another.
  const exact = new Map(Object.entries(links));
  for (const { prop, text } of texts) {
    const title = (id: string) => ctx.related?.[id]?.title;
    const fits = (id: string) => title(id) === undefined || filterText(title(id)!).includes(filterText(text));
    const rows = exact.get(prop.id);
    if (!rows || !(holdsOne(prop) || rows.some(fits))) links[prop.id] = pushUnique(links[prop.id], text);
  }
  const offers = (): OfferContext => ({ properties: ctx.properties, values: { ...values, ...links } });
  // Which option of a category is offered can depend on the other group, so categories come last.
  for (const last of [false, true])
    for (const { prop, key } of groups)
      if (canMoveBetweenGroups(prop.type) && !!categoryOfGroup(prop, key) === last) values[prop.id] = moveToGroup(prop, values[prop.id] ?? null, "", key, offers());
  for (const { propertyId, operator, categories } of required) {
    if (!categories || operator !== "is" || propertyId in values) continue;
    const prop = ctx.properties.find((p) => p.id === propertyId)!;
    const own = required.filter((f) => f.propertyId === propertyId);
    const fits = ({ id, ...option }: SelectOption) =>
      own.every((f) => (f.categories ? f.categories.includes(statusGroupOf(option)) : f.value === id) === (f.operator === "is"));
    const option = optionForCategories(prop, categories, offers(), fits);
    if (option) values[prop.id] = option.id;
  }
  return pageType ? { values, links, pageType } : { values, links };
}

/** Values a new row gets so it shows up in the view (without the relations, see `newRowValues`). */
export function initialValues(
  ctx: Pick<ViewContext, "properties" | "rows" | "me">,
  config: { filters?: ViewFilter[]; filterMode?: "and" | "or"; simpleFilters?: ViewFilter[] },
  group?: { prop: DatabaseProperty; key: string },
): Record<string, CellValue> {
  return newRowValues(ctx, config, group).values;
}

/**
 * The row a relation filter's text points to, among the rows of the related database: the one with that title (ignoring
 * case and accents), or else the only one whose title contains it. Null when none or several do.
 */
export function matchTitle(text: string, rows: { id: string; title: string }[]): string | null {
  const wanted = filterText(text);
  if (!wanted) return null;
  const exact = rows.filter((r) => filterText(r.title) === wanted);
  if (exact.length) return exact.length === 1 ? exact[0]!.id : null;
  const partial = rows.filter((r) => filterText(r.title).includes(wanted));
  return partial.length === 1 ? partial[0]!.id : null;
}

/** The row that an entry of `NewRowValues.links` names, among those of the related database: by its id, or else by its title. */
export const linkedRow = (link: string, rows: { id: string; title: string }[]): string | null =>
  rows.find(({ id }) => id === link)?.id ?? matchTitle(link, rows);

/** Property whose values are a board's columns: the chosen one, or else the first that suits. */
export function boardGroupProp(data: { properties: DatabaseProperty[] }, view: { config: { groupBy?: string | null } }): DatabaseProperty | undefined {
  const chosen = data.properties.find((p) => p.id === view.config.groupBy && canGroupBy(p.type));
  return (
    chosen ??
    data.properties.find((p) => p.type === "status") ??
    data.properties.find((p) => p.type === "select") ??
    data.properties.find((p) => ["multi_select", "person", "checkbox"].includes(p.type))
  );
}

/** Column a calendar places its rows on: the chosen one, or else the first date column. */
export function calendarDateProp(properties: DatabaseProperty[], dateProperty?: string | null): DatabaseProperty | undefined {
  const chosen = properties.find((p) => p.id === dateProperty && DATE_TYPES.includes(p.type));
  return chosen ?? properties.find((p) => p.type === "date") ?? properties.find((p) => DATE_TYPES.includes(p.type));
}

/** Days (YYYY-MM-DD) a row covers on a calendar: its date, or every day of its date range. */
export function rowDays(prop: DatabaseProperty, row: DatabaseRow): string[] {
  const v = rawValue(prop, row);
  if (!v) return [];
  const start = dayOf(typeof v === "string" ? v : (v as DateValue).start);
  const endRaw = typeof v === "string" ? null : (v as DateValue).end;
  const end = endRaw ? dayOf(endRaw) : start;
  if (end <= start) return [start];
  const days: string[] = [];
  const d = new Date(`${start}T00:00:00`);
  // A year at most, so a mistyped range doesn't fill the calendar.
  for (let i = 0; i < 366; i++) {
    const day = localDay(d);
    if (day > end) break;
    days.push(day);
    d.setDate(d.getDate() + 1);
  }
  return days;
}

/** Moves a stored date (YYYY-MM-DD, with or without a time) by some days, keeping the time. */
export function shiftDate(value: string, days: number): string {
  const day = value.slice(0, 10);
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + days);
  return localDay(d) + value.slice(10);
}

/** Number of days from one YYYY-MM-DD day to another. */
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86400000,
  );
}

export { localDay };
