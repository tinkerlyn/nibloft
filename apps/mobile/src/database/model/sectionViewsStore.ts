import type { DatabaseViewInfo } from "../../reuse/database";
import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * The views that sections on the pages of rows show and that aren't among those of the database itself: one made for a section
 * belongs to the database whose pages have it, and the copy of the shown database doesn't name it. The server is asked (GET
 * /database/section, the browser's answer), and its last answer is kept here beside that copy, for use without a connection.
 *
 * It is the same view on every page of the host, so it is kept once. It goes with the copy (the foreign key, `clearSelection`,
 * `clearDatabaseProjections`), and with the host or the page it was asked for (`forgetSectionViewsOf`).
 */
export const sectionViewsMigration: Migration = {
  owner: "D02",
  id: 512,
  statements: [
    `CREATE TABLE database_section_views (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      view_id TEXT NOT NULL,
      host TEXT NOT NULL,
      page TEXT NOT NULL,
      section TEXT NOT NULL,
      view TEXT,
      PRIMARY KEY (selection, view_id)
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const sectionViewsTable = "database_section_views";
/** Where a view is shown: in this section of this page, which is a row of `host`. */
export type SectionPlace = { host: string; page: string; section: string };
/** `view` null: it was deleted. */
export type KeptSectionView = SectionPlace & { view: DatabaseViewInfo | null };

/** Purges also run on a replica from before the table. */
function* hasTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_section_views'")).length > 0;
}

/** Without `viewId`: all that are kept for a copy. */
export function* readSectionViews(tx: ReadTransaction, key: string, viewId?: string): Task<KeptSectionView[]> {
  const rows = yield* tx.all<SectionPlace & { view: string | null }>(
    "SELECT host, page, section, view FROM database_section_views WHERE selection = ? AND (? IS NULL OR view_id = ?) ORDER BY view_id",
    [key, viewId ?? null, viewId ?? null],
  );
  return rows.map(({ host, page, section, view }) => ({ host, page, section, view: view === null ? null : (JSON.parse(view) as DatabaseViewInfo) }));
}

export function* writeSectionView(tx: WriteTransaction, key: string, viewId: string, { host, page, section, view }: KeptSectionView): Task<void> {
  yield* tx.run(
    { table: sectionViewsTable, key },
    `INSERT INTO database_section_views(selection, view_id, host, page, section, view) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(selection, view_id) DO UPDATE SET host = excluded.host, page = excluded.page, section = excluded.section, view = excluded.view`,
    [key, viewId, host, page, section, view && JSON.stringify(view)],
  );
}

/** Without `key`: of all copies. Without `viewId`: all of a copy. */
export function* forgetSectionViews(tx: WriteTransaction, key?: string, viewId?: string): Task<void> {
  if (!(yield* hasTable(tx))) return;
  yield* tx.run({ table: sectionViewsTable, key }, "DELETE FROM database_section_views WHERE (? IS NULL OR selection = ?) AND (? IS NULL OR view_id = ?)", [
    key ?? null,
    key ?? null,
    viewId ?? null,
    viewId ?? null,
  ]);
}

/** A page this account can't open (any more), or that is in the trash. */
export function* forgetSectionViewsOf(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* hasTable(tx))) return;
  yield* tx.run({ table: sectionViewsTable }, "DELETE FROM database_section_views WHERE host = ? OR page = ?", [pageId, pageId]);
}
