import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * What a person folded or unfolded on the pages of a database's rows, on this iPad, for all rows of the database. The rest is
 * as the arrangement says. Never sent. The web keeps the same in the browser, by the same names of the sections.
 */
export const sectionFoldsMigration: Migration = {
  owner: "D02",
  id: 508,
  statements: [
    `CREATE TABLE database_section_folds (
      database_id TEXT NOT NULL, section TEXT NOT NULL, folded INTEGER NOT NULL CHECK (folded IN (0, 1)),
      PRIMARY KEY (database_id, section)
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const sectionFoldsTable = "database_section_folds";
export type SectionFolds = Readonly<Record<string, boolean>>;

export function* readFolds(tx: ReadTransaction, databaseId: string): Task<SectionFolds> {
  const rows = yield* tx.all<{ section: string; folded: number }>("SELECT section, folded FROM database_section_folds WHERE database_id = ?", [databaseId]);
  return Object.fromEntries(rows.map(({ section, folded }) => [section, folded === 1]));
}

export function* writeFold(tx: WriteTransaction, databaseId: string, section: string, folded: boolean): Task<void> {
  yield* tx.run(
    { table: sectionFoldsTable, key: databaseId },
    `INSERT INTO database_section_folds(database_id, section, folded) VALUES (?, ?, ?)
     ON CONFLICT(database_id, section) DO UPDATE SET folded = excluded.folded`,
    [databaseId, section, folded ? 1 : 0],
  );
}

/** `databaseId` absent: of all databases. Purges also run on a replica from before the table. */
export function* forgetFolds(tx: WriteTransaction, databaseId?: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_section_folds'")).length) return;
  if (databaseId === undefined) yield* tx.run({ table: sectionFoldsTable }, "DELETE FROM database_section_folds");
  else yield* tx.run({ table: sectionFoldsTable, key: databaseId }, "DELETE FROM database_section_folds WHERE database_id = ?", [databaseId]);
}
