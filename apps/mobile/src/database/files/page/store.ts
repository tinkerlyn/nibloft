import type { PageFile, PageFiles } from "../../../reuse/page-files";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage";
import type { Migration } from "../../../storage/migrations";

/**
 * The section "Files" of an item, on this iPad.
 *
 * - `database_page_files` is the server's answer for that item and this account, nothing more, so that the names can be read
 *   offline. `stamp` is what the row's frame said of its files (`files`) when the list was asked for: another one there means
 *   that the list has changed. A list goes when no copy of a database here has its row any more, whichever way that ended.
 * - `database_file_changes` holds the renaming and deleting (`new_name` null) that the server has not confirmed: at most one per
 *   file, the last. `file_id` is the attachment, or a file that is itself still waiting in `database_file_uploads`; it becomes the
 *   attachment once that is uploaded. `used`: the person was told that a text shows the file. `failure` is a refusal for
 *   "Changes not sent".
 *
 * A file added here waits in `database_file_uploads` like one of a file cell, without a property (`property_id` "").
 */
export const pageFilesMigration: Migration = {
  owner: "D02",
  id: 513,
  statements: [
    `CREATE TABLE database_page_files (
      page_id TEXT PRIMARY KEY, database_id TEXT NOT NULL, stamp TEXT, list TEXT NOT NULL, read_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID`,
    `CREATE TABLE database_file_changes (
      id TEXT PRIMARY KEY,
      selection TEXT NOT NULL,
      database_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      row_title TEXT NOT NULL,
      filename TEXT NOT NULL,
      new_name TEXT,
      used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
      request TEXT NOT NULL,
      failure TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE (row_id, file_id)
    ) STRICT`,
    // A file that is no longer to be added needs no other name.
    `CREATE TRIGGER database_file_change_upload AFTER DELETE ON database_file_uploads BEGIN
      DELETE FROM database_file_changes WHERE file_id = OLD.id;
    END`,
  ],
};

export const pageFilesTable = "database_page_files";
export const fileChangesTable = "database_file_changes";
export const changeColumns = [
  "id",
  "selection",
  "database_id",
  "row_id",
  "file_id",
  "row_title",
  "filename",
  "new_name",
  "used",
  "request",
  "failure",
  "attempts",
  "retry_at",
] as const;

/** Migration tests write and purge replicas of before these tables. */
export function* hasPageFiles(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_page_files'")).length > 0;
}

export type KeptPageFiles = PageFiles & { stamp: string | null };

export function* readPageFiles(tx: ReadTransaction, pageId: string): Task<KeptPageFiles | undefined> {
  const [row] = yield* tx.all<{ stamp: string | null; list: string }>("SELECT stamp, list FROM database_page_files WHERE page_id = ?", [pageId]);
  return row && { ...(JSON.parse(row.list) as PageFiles), stamp: row.stamp };
}

export function* keepPageFiles(tx: WriteTransaction, pageId: string, databaseId: string, { stamp, ...list }: KeptPageFiles, readAt: number): Task<void> {
  yield* tx.run(
    { table: pageFilesTable, key: pageId },
    `INSERT INTO database_page_files(page_id, database_id, stamp, list, read_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET database_id = excluded.database_id, stamp = excluded.stamp, list = excluded.list, read_at = excluded.read_at`,
    [pageId, databaseId, stamp, JSON.stringify(list), readAt],
  );
}

/** What the server confirmed of one change, before the list is read again. */
export function* editPageFiles(tx: WriteTransaction, pageId: string, edit: (files: PageFile[]) => PageFile[]): Task<void> {
  const kept = yield* readPageFiles(tx, pageId);
  if (!kept) return;
  const { stamp: _stamp, ...list } = kept;
  yield* tx.run({ table: pageFilesTable, key: pageId }, "UPDATE database_page_files SET list = ? WHERE page_id = ?", [
    JSON.stringify({ ...list, files: edit(list.files) }),
    pageId,
  ]);
}

export function* forgetPageFiles(tx: WriteTransaction, pageId?: string): Task<void> {
  if (!(yield* hasPageFiles(tx))) return;
  if (pageId === undefined) yield* tx.run({ table: pageFilesTable }, "DELETE FROM database_page_files");
  else yield* tx.run({ table: pageFilesTable, key: pageId }, "DELETE FROM database_page_files WHERE page_id = ? OR database_id = ?", [pageId, pageId]);
}

/** After copies of databases have changed or gone: the lists of rows that none of them has. */
export function* forgetUnreadablePageFiles(tx: WriteTransaction): Task<void> {
  if (!(yield* hasPageFiles(tx))) return;
  yield* tx.run(
    { table: pageFilesTable },
    "DELETE FROM database_page_files WHERE NOT EXISTS (SELECT 1 FROM database_frames WHERE kind = 'row' AND subject = page_id)",
  );
}
