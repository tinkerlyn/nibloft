import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * The tab a person last chose on the pages of a database's rows, on this iPad, for all rows of the database. Never sent. The
 * web keeps the same in the browser. The name finds it in another layout, whose tabs have other ids.
 */
export const lastTabMigration: Migration = {
  owner: "D02",
  id: 510,
  statements: [
    `CREATE TABLE database_last_tab (
      database_id TEXT PRIMARY KEY, tab TEXT NOT NULL, name TEXT NOT NULL
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const lastTabTable = "database_last_tab";
export type KnownTab = Readonly<{ id: string; name: string }>;

export function* readLastTab(tx: ReadTransaction, databaseId: string): Task<KnownTab | undefined> {
  const [tab] = yield* tx.all<KnownTab>("SELECT tab AS id, name FROM database_last_tab WHERE database_id = ?", [databaseId]);
  return tab && { id: tab.id, name: tab.name };
}

export function* writeLastTab(tx: WriteTransaction, databaseId: string, { id, name }: KnownTab): Task<void> {
  yield* tx.run(
    { table: lastTabTable, key: databaseId },
    `INSERT INTO database_last_tab(database_id, tab, name) VALUES (?, ?, ?)
     ON CONFLICT(database_id) DO UPDATE SET tab = excluded.tab, name = excluded.name`,
    [databaseId, id, name],
  );
}

/** `databaseId` absent: of all databases. Purges also run on a replica from before the table. */
export function* forgetLastTab(tx: WriteTransaction, databaseId?: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_last_tab'")).length) return;
  if (databaseId === undefined) yield* tx.run({ table: lastTabTable }, "DELETE FROM database_last_tab");
  else yield* tx.run({ table: lastTabTable, key: databaseId }, "DELETE FROM database_last_tab WHERE database_id = ?", [databaseId]);
}
