import type { Migration } from "../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../storage/transaction";

/**
 * The people pickers may offer, kept per page in the account's replica so a picker works offline after a relaunch:
 * a database's person cells (`database`, or `row` for a row shared on its own) and a Document page's task assignees
 * (`task`). Each entry is the server's answer for that page and this account, nothing more. It goes when the page is
 * purged (its access ended), on a grant reset, in account recovery and with the replica when the account leaves the
 * device.
 *
 * Migration D02 504 only adds the table and its index. A replica without the table (an app with an older ledger
 * reading a newer database is refused by the version probe) makes every function here do nothing.
 */
export const personDirectoryMigration: Migration = {
  owner: "D02",
  id: 504,
  statements: [
    `CREATE TABLE person_directories (
      kind TEXT NOT NULL CHECK (kind IN ('database', 'row', 'task')),
      page_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      directory TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (kind, page_id)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX person_directory_page ON person_directories(page_id)",
  ],
};

export type DirectoryKind = "database" | "row" | "task";
export type DirectoryEntry = { id: string; name: string };
export type KeptDirectory = { revision: string; users: DirectoryEntry[]; groups: DirectoryEntry[]; readAt: number };

export const directoryTable = "person_directories";

export function* hasDirectoryTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'person_directories'")).length > 0;
}

function entries(value: unknown): DirectoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.name === "string" ? [{ id: entry.id, name: entry.name }] : [],
  );
}

export function* readKeptDirectory(tx: ReadTransaction, kind: DirectoryKind, pageId: string): Task<KeptDirectory | undefined> {
  if (!(yield* hasDirectoryTable(tx))) return;
  const [row] = yield* tx.all<{ revision: string; directory: string; read_at: number }>(
    "SELECT revision, directory, read_at FROM person_directories WHERE kind = ? AND page_id = ?",
    [kind, pageId],
  );
  if (!row) return;
  try {
    const parsed = JSON.parse(row.directory) as { users?: unknown; groups?: unknown };
    return { revision: row.revision, users: entries(parsed.users), groups: entries(parsed.groups), readAt: row.read_at };
  } catch {
    return;
  }
}

export function* keepDirectory(
  tx: WriteTransaction,
  kind: DirectoryKind,
  pageId: string,
  { revision, users, groups = [] }: { revision: string; users: readonly DirectoryEntry[]; groups?: readonly DirectoryEntry[] },
  readAt: number,
): Task<boolean> {
  if (!(yield* hasDirectoryTable(tx))) return false;
  const directory = JSON.stringify({ users: users.map(({ id, name }) => ({ id, name })), groups: groups.map(({ id, name }) => ({ id, name })) });
  yield* tx.run(
    { table: directoryTable, key: pageId },
    `INSERT INTO person_directories(kind, page_id, revision, directory, read_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(kind, page_id) DO UPDATE SET revision = excluded.revision, directory = excluded.directory, read_at = excluded.read_at`,
    [kind, pageId, revision, directory, readAt],
  );
  return true;
}

/** Remove the page's directories, or every directory without a page. */
export function* forgetDirectories(tx: WriteTransaction, pageId?: string, kind?: DirectoryKind): Task<void> {
  if (!(yield* hasDirectoryTable(tx))) return;
  if (pageId === undefined) yield* tx.run({ table: directoryTable }, "DELETE FROM person_directories");
  else if (kind) yield* tx.run({ table: directoryTable, key: pageId }, "DELETE FROM person_directories WHERE page_id = ? AND kind = ?", [pageId, kind]);
  else yield* tx.run({ table: directoryTable, key: pageId }, "DELETE FROM person_directories WHERE page_id = ?", [pageId]);
}
