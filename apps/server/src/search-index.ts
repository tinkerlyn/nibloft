import { inArray } from "drizzle-orm";
import type { RowKeys } from "@nibloft/shared/row-keys";
import { PEOPLE_TYPES, type CellValue, type DatabaseProperty, type PropertyType } from "@nibloft/shared";
import { backgroundIndexer, type IndexerLog } from "./background-indexer.js";
import type { Db, DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { listProperties, wholeOrNothing } from "./databases.js";
import { cellText } from "./buttons.js";
import { addKeys } from "./item-keys.js";
import { limitedKeys } from "./narrowing.js";

/**
 * Cells that go into the search index. Computed values (formulas, rollups, times, authors) are left out: they change
 * without the row being written. Dates and checkboxes say little as words.
 */
const SEARCHED_TYPES: readonly PropertyType[] = [
  "text",
  "number",
  "currency",
  "percent",
  "select",
  "multi_select",
  "status",
  "url",
  "email",
  "phone",
  "person",
  "file",
  "unique_id",
];

/** Separates the cells in cells_text, and in the snippets shown by the search. */
export const CELL_SEPARATOR = " · ";

/** A row's cells as plain text: "Customer: Dupont · Status: Paid". */
export function rowCellsText(properties: DatabaseProperty[], props: Record<string, unknown> | null, names: Map<string, string>, keys?: RowKeys): string {
  const parts: string[] = [];
  for (const p of properties) {
    if (!SEARCHED_TYPES.includes(p.type)) continue;
    let text: string;
    try {
      text = cellText(p, props?.[p.id] ?? null, names, keys?.[p.id]).replace(/\s+/g, " ").trim();
    } catch {
      continue; // A value that doesn't have the shape of its column (changed type): left out.
    }
    if (text) parts.push(`${p.name}: ${text.slice(0, 2000)}`);
  }
  return parts.join(CELL_SEPARATOR);
}

/**
 * The text of each row's cells, from the columns given for it: all of its database for the index, and for somebody who
 * isn't sent all of them, those they are.
 */
export function cellsTexts(db: DbLike, rows: { id: string; props: Record<string, unknown> | null; properties: DatabaseProperty[] }[]): Map<string, string> {
  // Names of the people mentioned in person columns, read once.
  const people = new Set<string>();
  const alike = new Map<DatabaseProperty[], typeof rows>();
  for (const row of rows) {
    let group = alike.get(row.properties);
    if (!group) alike.set(row.properties, (group = []));
    group.push(row);
    for (const p of row.properties) {
      if (!PEOPLE_TYPES.includes(p.type)) continue;
      const v = row.props?.[p.id];
      if (Array.isArray(v)) for (const id of v) if (typeof id === "string") people.add(id);
    }
  }
  const names = new Map(
    people.size
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, [...people]))
          .all()
          .map((u) => [u.id, u.name] as const)
      : [],
  );

  // Everybody who may read a row finds it by the text: only the keys that go with their rows.
  const texts = new Map<string, string>();
  for (const [properties, group] of alike) {
    const keyed = group.map((r) => ({ id: r.id, values: (r.props ?? {}) as Record<string, CellValue>, keys: undefined as RowKeys | undefined }));
    addKeys(db, properties, keyed, wholeOrNothing(() => false));
    for (const [i, row] of group.entries()) texts.set(row.id, rowCellsText(properties, row.props, names, keyed[i]!.keys));
  }
  return texts;
}

type Stale = { id: string; databaseId: string | null; props: string | null; kind: string | null };

/**
 * Computes cells_text again for the rows the triggers marked as stale, at most `max` of them, oldest first; with
 * `workspaceIds`, only rows of those spaces (a search does the rows it could find, the background indexer the rest).
 * Returns how many were done.
 */
export function refreshCellsText(db: Db, max = 500, workspaceIds?: string[]): number {
  const client = db.$client;
  if (workspaceIds && !workspaceIds.length) return 0;
  const stale = client
    .prepare(
      `SELECT s.page_id AS id, p.parent_id AS databaseId, p.props, p.kind
         FROM search_stale s LEFT JOIN pages p ON p.id = s.page_id
        ${workspaceIds ? "WHERE p.workspace_id IN (SELECT value FROM json_each(?))" : ""}
        LIMIT ?`,
    )
    .all(...(workspaceIds ? [JSON.stringify(workspaceIds)] : []), max) as Stale[];
  if (!stale.length) return 0;

  const propertiesOf = new Map<string, DatabaseProperty[]>();
  const parsed = stale.map((r) => {
    let props: Record<string, unknown> | null = null;
    try {
      props = r.props ? (JSON.parse(r.props) as Record<string, unknown>) : null;
    } catch {
      props = null;
    }
    if (r.kind === "row" && r.databaseId && !propertiesOf.has(r.databaseId)) {
      // Whoever gets a key finds its item by it all the same (key-lookup.ts).
      const all = listProperties(db, r.databaseId);
      const limited = limitedKeys(db, r.databaseId, all);
      propertiesOf.set(r.databaseId, limited.size ? all.filter(({ id }) => !limited.has(id)) : all);
    }
    return { ...r, props };
  });
  const rows = parsed.flatMap(({ id, databaseId, props, kind }) =>
    kind === "row" && databaseId ? [{ id, props, properties: propertiesOf.get(databaseId) ?? [] }] : [],
  );
  const texts = cellsTexts(db, rows);

  const write = client.prepare(`UPDATE pages SET cells_text = ? WHERE id = ? AND cells_text IS NOT ?`);
  const done = client.prepare(`DELETE FROM search_stale WHERE page_id = ?`);
  client.transaction(() => {
    for (const r of parsed) {
      if (r.kind === "row" && r.databaseId) {
        const text = texts.get(r.id) || null;
        write.run(text, r.id, text);
      } else if (r.kind) {
        write.run(null, r.id, null); // No longer a row.
      }
      done.run(r.id);
    }
  })();
  return stale.length;
}

/** Keeps the index of database values up to date in the background, a batch at a time. */
export const createSearchIndexer = (db: Db, log?: IndexerLog) => backgroundIndexer(() => refreshCellsText(db, 500) === 500, "search index", log);
