import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  BLOCKED_FILTER_ID,
  FILTER_MAX_ROWS,
  FILTER_OPERATORS_BY_KIND,
  STATUS_GROUPS,
  type DatabaseProperty,
  type DatabaseRow,
  type FilterOperator,
  type PageDetail,
  type RelatedRow,
  type ViewFilter,
} from "@nibloft/shared";

/** What the files of MCP tools share (mcp.ts and mcp-*.ts). */

/** An error to show the agent: what the API answered, or what the tool couldn't make of its arguments. */
export class ApiError extends Error {}

export type Call = <T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown) => Promise<T>;

export const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });
export const json = (value: unknown): CallToolResult => text(JSON.stringify(value, null, 1));

export const read: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
export const write: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export interface ToolKit {
  /** The API as the token's user: every tool changes things through it only, as the web app does. */
  call: Call;
  tool: <A extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: A; annotations: ToolAnnotations },
    run: (args: z.infer<z.ZodObject<A>>) => Promise<CallToolResult>,
  ) => void;
  /** A row's cell values by column name, with names instead of ids. */
  cells: (
    properties: DatabaseProperty[],
    row: DatabaseRow,
    people: Record<string, string>,
    related: Record<string, RelatedRow>,
  ) => Record<string, unknown>;
}

export const id = (what: string) => z.string().min(1).describe(`The ${what}'s id.`);
export const markdown = z.string().max(2_000_000).describe("Content in Markdown: headings, lists, to-dos (- [ ]), quotes, code, tables, links, images.");
export const cellValues = z
  .record(z.string(), z.unknown())
  .describe(
    'Cell values by column name: text, number, true/false, a date as {"start": "2026-11-15"} or {"start": "2026-11-15T09:00"}, an option name for a select or a status, a list of names for a multi-select, user ids for a person (see list_people), row ids for a relation; null empties a cell. In a change of a row, a relation also takes {"add": [row ids], "remove": [row ids]}, which leaves its other links as they are: prefer it to a whole list, which replaces the links you can see.',
  );
/** Strict: a part of a condition that isn't understood would let every row through. */
export const filterSchema = z.strictObject({
  column: z.string().describe("Column name, or $pageType with is / is_not and a page type such as document or file, or $blocked with checked / unchecked: rows that wait for a row under \"Blocked by\" that isn't closed, which is done or cancelled (databases with dependencies)."),
  operator: z
    .string()
    .describe(
      "text: contains, not_contains, is, is_not, starts_with, ends_with; number: eq, neq, gt, lt, gte, lte; date: is, before, after, on_or_before, on_or_after, between, within; checkbox: checked, unchecked; select: is, is_not; multi-select, person, relation: contains, not_contains; any: is_empty, is_not_empty.",
    ),
  value: z
    .unknown()
    .optional()
    .describe(
      "Text, number, option name, a date (2026-11-15, today, tomorrow, one_week_ago…), between: 2026-11-01/2026-11-30; within (relative to today): this:week, this:month, past:7:day, next:2:week…; relation: a part of the linked row's title, not its id; person: a user id or me.",
    ),
  categories: z
    .array(z.enum(STATUS_GROUPS))
    .min(1)
    .optional()
    .describe(
      'Status, instead of a value, with is or is_not: any option of these groups. Not closed is one filter: is_not with ["done", "cancelled"]; rows without a status count as not closed.',
    ),
  rows: z
    .array(z.object({ id: z.string().min(1).max(64) }))
    .min(1)
    .max(FILTER_MAX_ROWS)
    .optional()
    .describe(
      'Relation, instead of a value: exactly these rows of the linked database, by their ids, as get_database shows such a filter ([{"id": "…"}]). contains: linked to at least one of them; not_contains: to none.',
    ),
});

const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const looksLikeId = (value: unknown): value is string => typeof value === "string" && PAGE_ID.test(value);

/** A relation filter compares its value with the titles of the linked rows, so a row's id would match nothing: said instead. */
export async function assertNotRowId(call: Call, where: string, value: unknown, related: Record<string, RelatedRow> = {}) {
  for (const id of [value].flat()) {
    if (!looksLikeId(id) || Object.values(related).some((row) => row.title.includes(id))) continue;
    const title =
      related[id]?.title ??
      (await call<{ page: PageDetail }>("GET", `/pages/${id}`).then(
        ({ page }) => page.title,
        () => undefined,
      ));
    const instead = title ? `the row's title, "${title}", or a part of it` : "a part of the linked row's title";
    throw new ApiError(`${where}: "${id}" is an id, and a relation filter's value is compared with titles. Give ${instead}, or the id in "rows".`);
  }
}

/** A filter on exactly these rows, which only a relation can have. */
export function exactFilter(where: string, prop: DatabaseProperty | undefined, { operator, value, rows }: z.infer<typeof filterSchema>): ViewFilter {
  if (prop?.type !== "relation") throw new ApiError(`${where}: only a relation column can be filtered on "rows".`);
  if (operator !== "contains" && operator !== "not_contains")
    throw new ApiError(`${where}: "rows" goes with contains or not_contains, not with "${operator}".`);
  if (value !== undefined && value !== null) throw new ApiError(`${where}: give "rows" or a "value", not both.`);
  return { propertyId: prop.id, operator: operator as FilterOperator, rowIds: [...new Set(rows!.map((row) => row.id))] };
}

/** A filter on the categories of a status column's options. */
export function categoryFilter(where: string, prop: DatabaseProperty | undefined, { operator, value, rows, categories }: z.infer<typeof filterSchema>): ViewFilter {
  if (prop?.type !== "status") throw new ApiError(`${where}: only a status column can be filtered on "categories".`);
  if (operator !== "is" && operator !== "is_not") throw new ApiError(`${where}: "categories" goes with is or is_not, not with "${operator}".`);
  if (rows || (value !== undefined && value !== null)) throw new ApiError(`${where}: give "categories" or a "value", not both.`);
  return { propertyId: prop.id, operator, categories: [...new Set(categories!)] };
}

/** "Is blocked" or its opposite. Anything else is refused: skipped, it would let every row through. */
export function blockedFilter({ operator, rows, categories }: z.infer<typeof filterSchema>): ViewFilter {
  const operators = FILTER_OPERATORS_BY_KIND.blocked;
  if (!operators.includes(operator as FilterOperator)) throw new ApiError(`The filter on $blocked: use one of ${operators.join(", ")}.`);
  if (rows || categories) throw new ApiError("The filter on $blocked takes no rows and no categories: it is about any row that isn't closed.");
  return { propertyId: BLOCKED_FILTER_ID, operator: operator as FilterOperator, value: null };
}

export const databasePath = (databaseId: string) => `/databases/${encodeURIComponent(databaseId)}`;

/** Says which part of a request the API refused. */
export async function about<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ApiError) throw new ApiError(`${what}: ${err.message}`);
    throw err;
  }
}

export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const quoted = (names: string[]) => (names.length ? names.map((name) => `"${name}"`).join(", ") : "none");

/** The column, option, view or template named by its id or its name (any case). */
export function named<T extends { id: string }>(list: readonly T[], key: string, what: string, nameOf: (item: T) => string): T {
  const byId = list.find((item) => item.id === key);
  if (byId) return byId;
  const found = list.filter((item) => sameName(nameOf(item), key));
  if (found.length === 1) return found[0]!;
  if (found.length) throw new ApiError(`Several ${what}s are named "${key}": give the id of one (${found.map((item) => item.id).join(", ")}).`);
  throw new ApiError(`No ${what} "${key}". There are: ${quoted(list.map(nameOf))}.`);
}

/** Names are how agents point at things: none is given twice. */
export function nameIsFree<T extends { id: string }>(list: readonly T[], name: string, what: string, nameOf: (item: T) => string, except?: string) {
  if (list.some((item) => item.id !== except && sameName(nameOf(item), name))) throw new ApiError(`There is already a ${what} named "${name}".`);
}
