import type { FoundRow, RelatedRow } from "../../reuse/database";
import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * The rows of a related database that a board has columns for, also those without a card. A copy of the tasks doesn't
 * name a sprint that no task is in: the server is asked (GET /database/groups, the browser's answer), and its last answer
 * is kept here beside the copy, for use without a connection.
 *
 * An answer goes with its selection (the foreign key, `clearSelection`, `clearDatabaseProjections`), and a page that this
 * account can't open any more is taken out of every answer (`forgetRelatedPage`).
 */
export const relatedGroupsMigration: Migration = {
  owner: "D02",
  id: 509,
  statements: [
    `CREATE TABLE database_related_groups (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      view_id TEXT NOT NULL,
      property TEXT NOT NULL,
      related TEXT NOT NULL,
      basis TEXT NOT NULL,
      row_list TEXT NOT NULL,
      later TEXT NOT NULL,
      next_cursor TEXT,
      writable INTEGER NOT NULL,
      watermark TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (selection, view_id, property)
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const relatedGroupsTable = "database_related_groups";
export type KeptGroups = {
  viewId: string;
  property: string;
  related: string;
  basis: string;
  rows: FoundRow[];
  later: string[];
  next: string | null;
  writable: boolean;
  watermark: string;
  readAt: number;
};

type GroupsRow = {
  view_id: string;
  property: string;
  related: string;
  basis: string;
  row_list: string;
  later: string;
  next_cursor: string | null;
  writable: number;
  watermark: string;
  read_at: number;
};

export function* hasGroupsTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_related_groups'")).length > 0;
}

export function* readRelatedGroups(tx: ReadTransaction, key: string): Task<KeptGroups[]> {
  if (!(yield* hasGroupsTable(tx))) return [];
  const rows = yield* tx.all<GroupsRow>(
    `SELECT view_id, property, related, basis, row_list, later, next_cursor, writable, watermark, read_at
     FROM database_related_groups WHERE selection = ? ORDER BY read_at DESC`,
    [key],
  );
  return rows.map((row) => ({
    viewId: row.view_id,
    property: row.property,
    related: row.related,
    basis: row.basis,
    rows: JSON.parse(row.row_list) as FoundRow[],
    later: JSON.parse(row.later) as string[],
    next: row.next_cursor,
    writable: row.writable === 1,
    watermark: row.watermark,
    readAt: row.read_at,
  }));
}

/** What these rows are called in the kept answers of a selection: the server named them to this account. */
export function* namedInGroups(tx: ReadTransaction, key: string, databaseId: string, ids: readonly string[]): Task<FoundRow[]> {
  if (!ids.length || !(yield* hasGroupsTable(tx))) return [];
  const rows = yield* tx.all<{ row: string }>(
    `SELECT DISTINCT r.value AS row FROM database_related_groups g, json_each(g.row_list) r
     WHERE g.selection = ? AND g.related = ? AND r.value ->> 'id' IN (SELECT value FROM json_each(?))`,
    [key, databaseId, JSON.stringify(ids)],
  );
  return [...new Map(rows.map(({ row }) => JSON.parse(row) as FoundRow).map((row) => [row.id, row])).values()];
}

/** A kept row as cells name it. Its key has no column here: it is the only one known. */
export const groupLabel = (databaseId: string, { title, icon, pageType, key }: FoundRow, keyed: boolean): RelatedRow => ({
  databaseId,
  title,
  icon,
  pageType: pageType as RelatedRow["pageType"],
  ...(keyed && key && { keys: { [""]: key } }),
});

export function* forgetRelatedGroups(tx: WriteTransaction, key?: string): Task<void> {
  if (!(yield* hasGroupsTable(tx))) return;
  if (key === undefined) yield* tx.run({ table: relatedGroupsTable }, "DELETE FROM database_related_groups");
  else yield* tx.run({ table: relatedGroupsTable, key }, "DELETE FROM database_related_groups WHERE selection = ?", [key]);
}

/** A page this account can't open (any more), or that is in the trash: no answer names it, nor any row of that database. */
export function* forgetRelatedPage(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* hasGroupsTable(tx))) return;
  yield* tx.run({ table: relatedGroupsTable }, "DELETE FROM database_related_groups WHERE related = ?", [pageId]);
  yield* tx.run(
    { table: relatedGroupsTable },
    `UPDATE database_related_groups SET
       row_list = (SELECT coalesce(json_group_array(json(r.value)), '[]') FROM json_each(row_list) r WHERE r.value ->> 'id' <> ?),
       later = (SELECT coalesce(json_group_array(l.value), '[]') FROM json_each(later) l WHERE l.value <> ?)
     WHERE instr(row_list, ?) OR instr(later, ?)`,
    [pageId, pageId, JSON.stringify(pageId), JSON.stringify(pageId)],
  );
}
