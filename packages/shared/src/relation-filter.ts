import type { FoundRow } from "./databases.js";
import type { FilterOperator } from "./filter-operators.js";
import { filterText, operatorKey, viewFilters, type ViewFilter } from "./views.js";

/**
 * Building a condition on a relation, the same in the browser and in the iPad app, which write what these return. A relation
 * is filtered on exact rows ("is") or on a text in their titles ("contains"). Both are stored as "contains"; a text, also an
 * empty one, says which.
 */

export const RELATION_OPERATORS = ["is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty"] as const satisfies readonly FilterOperator[];
export type RelationOperator = (typeof RELATION_OPERATORS)[number];

/** Whether a filter on a relation is one on exact rows, chosen already or not. */
export const isExactFilter = (f: ViewFilter): boolean => (f.operator === "contains" || f.operator === "not_contains") && typeof f.value !== "string";

/** The condition a filter on a relation has, of `RELATION_OPERATORS`. */
export const relationOperator = (f: ViewFilter): FilterOperator => (!isExactFilter(f) ? f.operator : f.operator === "contains" ? "is" : "is_not");

/** The text of each condition: with several rows chosen, "is" reads "is any of". */
export const relationOperatorKey = (op: RelationOperator, rowIds: readonly string[] = []) =>
  op === "is" ? operatorKey("contains", rowIds) : op === "is_not" ? operatorKey("not_contains", rowIds) : operatorKey(op);

/** The filter with another condition. The rows stay between "is" and "is not", a text between "contains" and its opposite. */
export function withRelationOperator(f: ViewFilter, op: RelationOperator): ViewFilter {
  const { propertyId } = f;
  if (op === "is" || op === "is_not") {
    return { propertyId, operator: op === "is" ? "contains" : "not_contains", ...(f.rowIds ? { rowIds: f.rowIds } : { value: null }) };
  }
  if (op === "contains" || op === "not_contains") return { propertyId, operator: op, value: typeof f.value === "string" ? f.value : "" };
  return { propertyId, operator: op, value: null };
}

/** The filter with a row (or THIS_PAGE) added at the end, or taken out. Without any it is one that isn't filled in. */
export function withRowToggled(f: ViewFilter, id: string): ViewFilter {
  const ids = f.rowIds ?? [];
  const next = ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id];
  const { value: _, rowIds: __, ...rest } = f;
  return { ...rest, ...(next.length ? { rowIds: next } : { value: null }) };
}

/** "Make exact": a filter on a title, now on the row itself. */
export const madeExact = ({ propertyId, operator }: ViewFilter, rowId: string): ViewFilter => ({ propertyId, operator, rowIds: [rowId] });

/** The one row a filter on a title can mean: only its title has a say, not its key, and never one of several. */
export function onlyTitled<T extends { title: string }>(rows: readonly T[], text: string): T | undefined {
  const wanted = filterText(text);
  if (!wanted) return undefined;
  const fits = rows.filter((row) => filterText(row.title).includes(wanted));
  return fits.length === 1 ? fits[0] : undefined;
}

/** Whether "this page" is offered for a relation: the view lies on a page that is a row of the related database. */
export const offersThisPage = (page: { databaseId?: string } | undefined, relatedDatabase: string | undefined) =>
  !!page && !!relatedDatabase && page.databaseId === relatedDatabase;

/** How many rows all the filters of a view name together: `VIEW_FILTER_MAX_ROWS` at most. */
export const namedRowCount = (config: Parameters<typeof viewFilters>[0]): number =>
  viewFilters(config).reduce((count, f) => count + (f.rowIds?.length ?? 0), 0);

/** Rows a picker of related rows offers at once. */
export const FOUND_ROWS = 20;

/** How well a text (as `filterText` makes it) fits what is looked for: the very text, its beginning, a part of it, not at all. */
export const foundRank = (text: string, wanted: string): 0 | 1 | 2 | 3 => (text === wanted ? 0 : text.startsWith(wanted) ? 1 : text.includes(wanted) ? 2 : 3);

/** Rows of one database as a picker reads them: with texts to compare once made. */
export type SearchableRow = FoundRow & { titleText: string; keyText: string };
export const searchableRow = (row: FoundRow): SearchableRow => ({ ...row, titleText: filterText(row.title), keyText: filterText(row.key ?? "") });

/** The rows that fit a text best first, in the order given, as `GET /api/databases/:id/rows/search` finds them. */
export function searchRows(rows: readonly SearchableRow[], text: string, limit = FOUND_ROWS): { rows: SearchableRow[]; more: boolean } {
  const wanted = filterText(text);
  const ranks: SearchableRow[][] = [[], [], []];
  if (!wanted) ranks[0] = rows.slice(0, limit + 1);
  else for (const row of rows) ranks[Math.min(foundRank(row.titleText, wanted), foundRank(row.keyText, wanted))]?.push(row);
  const found = ranks.flat();
  return { rows: found.slice(0, limit), more: found.length > limit };
}
