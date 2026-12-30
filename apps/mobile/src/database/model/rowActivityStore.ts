import type { ActivityEntry } from "../../reuse/activity";
import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * The activity of a row as the server last told it to this account (`GET /api/pages/:id/activity`), for reading without a
 * connection. Nothing of it is made here: what this iPad knows of a row doesn't say who may see which change.
 *
 * It goes with the copy the row is in (the foreign key, `clearSelection`, `clearDatabaseProjections`), with the row itself when
 * that leaves the copy (`forgetActivityWithoutRow`), and a page that this account can't open any more takes every list that names
 * it along (`forgetActivityNaming`).
 */
export const rowActivityMigration: Migration = {
  owner: "D02",
  id: 511,
  statements: [
    `CREATE TABLE database_row_activity (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      row_id TEXT NOT NULL,
      entries TEXT NOT NULL,
      next_cursor TEXT,
      unrecorded INTEGER NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (selection, row_id)
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const rowActivityTable = "database_row_activity";
export type ActivityAnswer = { entries: ActivityEntry[]; next: string | null; unrecorded: boolean; readAt: number };

/** Purges also run on a replica from before the table. */
function* hasTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_row_activity'")).length > 0;
}

export function* readRowActivity(tx: ReadTransaction, key: string, rowId: string): Task<ActivityAnswer | undefined> {
  const [row] = yield* tx.all<{ entries: string; next_cursor: string | null; unrecorded: number; read_at: number }>(
    "SELECT entries, next_cursor, unrecorded, read_at FROM database_row_activity WHERE selection = ? AND row_id = ?",
    [key, rowId],
  );
  return row && { entries: JSON.parse(row.entries) as ActivityEntry[], next: row.next_cursor, unrecorded: row.unrecorded === 1, readAt: row.read_at };
}

export function* writeRowActivity(tx: WriteTransaction, key: string, rowId: string, { entries, next, unrecorded, readAt }: ActivityAnswer): Task<void> {
  yield* tx.run(
    { table: rowActivityTable, key },
    `INSERT INTO database_row_activity(selection, row_id, entries, next_cursor, unrecorded, read_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(selection, row_id) DO UPDATE SET entries = excluded.entries, next_cursor = excluded.next_cursor,
       unrecorded = excluded.unrecorded, read_at = excluded.read_at`,
    [key, rowId, JSON.stringify(entries), next, unrecorded ? 1 : 0, readAt],
  );
}

/** Without `key`: of all copies. Without `rowId`: of all rows of a copy. */
export function* forgetRowActivity(tx: WriteTransaction, key?: string, rowId?: string): Task<void> {
  if (!(yield* hasTable(tx))) return;
  yield* tx.run({ table: rowActivityTable, key }, "DELETE FROM database_row_activity WHERE (? IS NULL OR selection = ?) AND (? IS NULL OR row_id = ?)", [
    key ?? null,
    key ?? null,
    rowId ?? null,
    rowId ?? null,
  ]);
}

/** After a copy was replaced: a new one doesn't say which rows are gone. */
export function* forgetActivityWithoutRow(tx: WriteTransaction, key: string): Task<void> {
  if (!(yield* hasTable(tx))) return;
  yield* tx.run(
    { table: rowActivityTable, key },
    `DELETE FROM database_row_activity WHERE selection = ? AND NOT EXISTS (
       SELECT 1 FROM database_frames f WHERE f.selection = database_row_activity.selection AND f.kind = 'row' AND f.subject = row_id)`,
    [key],
  );
}

/** A page this account can't open (any more), or that is in the trash: its own list, and those that name it. */
export function* forgetActivityNaming(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* hasTable(tx))) return;
  yield* tx.run({ table: rowActivityTable }, "DELETE FROM database_row_activity WHERE row_id = ? OR instr(entries, ?)", [pageId, JSON.stringify(pageId)]);
}
