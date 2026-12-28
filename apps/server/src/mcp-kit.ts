import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { DatabaseProperty, DatabaseRow, PageDetail, RelatedRow } from "@nibloft/shared";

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
    'Cell values by column name: text, number, true/false, a date as {"start": "2026-11-15"} or {"start": "2026-11-15T09:00"}, an option name for a select or a status, a list of names for a multi-select, user ids for a person (see list_people), row ids for a relation; null empties a cell.',
  );
export const filterSchema = z.object({
  column: z.string().describe("Column name, or $pageType with is / is_not and a page type such as document or file."),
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
});

const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const looksLikeId = (value: unknown): value is string => typeof value === "string" && PAGE_ID.test(value);

/** A relation filter compares the titles of the linked rows, so a row's id would match nothing: said instead. */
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
    throw new ApiError(`${where}: "${id}" is an id, and a relation filter compares titles. Give ${instead}.`);
  }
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
