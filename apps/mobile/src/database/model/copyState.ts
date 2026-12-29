import { ConnectionError } from "../../connection/errors";
import type { Migration } from "../../storage/migrations";
import { ReplicaError } from "../../storage/errors";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * How current a kept copy of a database is: when it was last brought up to date, and why it is not any more when the
 * reason is a lasting one. Kept with the copy, so that its pages can also say so offline and after a restart.
 *
 * Migration D02 506 only adds this table. A row goes with its copy: the foreign key removes it with the selection, and
 * clearSelection and clearDatabaseProjections delete it with the frames.
 */
export const databaseCopyMigration: Migration = {
  owner: "D02",
  id: 506,
  statements: [
    `CREATE TABLE database_copy_state (
      selection TEXT PRIMARY KEY REFERENCES database_selections(key) ON DELETE CASCADE,
      updated_at INTEGER,
      stopped TEXT CHECK (stopped IN ('too_large', 'no_room', 'server_outdated', 'unreadable'))
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const copyStateTable = "database_copy_state";

/** The date is only shown by the day, so it is written once a minute at most. */
export const copyFreshFor = 60_000;

/**
 * A lasting reason why a copy is not brought up to date. A refusal that takes access away removes the copy instead, and
 * an app that is too old is the account's own state.
 */
export type CopyStop = "too_large" | "no_room" | "server_outdated" | "unreadable";

export type CopyState = { asOf: number; stopped?: CopyStop };

/** The lasting reason in a refresh's failure. Nothing for one that passes by itself, like an unreachable server. */
export function copyStop(error: unknown): CopyStop | undefined {
  // The device's own limits (pullPages, putBatch), or a full disk.
  if (error instanceof RangeError || (error instanceof ReplicaError && error.code === "disk-full")) return "no_room";
  if (!(error instanceof ConnectionError)) return;
  if (error.details.serverCode === "database_projection_too_large") return "too_large";
  if (error.code === "update_server") return "server_outdated";
  if (error.code === "malformed" || error.code === "response_too_large") return "unreadable";
}

function* hasCopyTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_copy_state'")).length > 0;
}

export function* readCopyRow(tx: ReadTransaction, key: string): Task<{ updatedAt: number | null; stopped: CopyStop | null } | undefined> {
  if (!(yield* hasCopyTable(tx))) return;
  const [row] = yield* tx.all<{ updatedAt: number | null; stopped: CopyStop | null }>(
    "SELECT updated_at AS updatedAt, stopped FROM database_copy_state WHERE selection = ?",
    [key],
  );
  return row;
}

/** The copy was just brought up to date. Unchanged polls rarely write. */
export function* noteCopyUpdated(tx: WriteTransaction, key: string, at: number): Task<void> {
  if (!(yield* hasCopyTable(tx))) return;
  yield* tx.run(
    { table: copyStateTable, key },
    `INSERT INTO database_copy_state(selection, updated_at) VALUES (?, ?)
     ON CONFLICT(selection) DO UPDATE SET updated_at = excluded.updated_at, stopped = NULL
     WHERE stopped IS NOT NULL OR updated_at IS NULL OR abs(excluded.updated_at - updated_at) >= ?`,
    [key, at, copyFreshFor],
  );
}

/** Recorded only while there is a copy: without one, the page itself says why it can't be opened. */
export function* noteCopyStopped(tx: WriteTransaction, key: string, stopped: CopyStop): Task<void> {
  if (!(yield* hasCopyTable(tx))) return;
  yield* tx.run(
    { table: copyStateTable, key },
    `INSERT INTO database_copy_state(selection, stopped)
       SELECT key, ? FROM database_selections WHERE key = ? AND state IS NOT NULL
     ON CONFLICT(selection) DO UPDATE SET stopped = excluded.stopped WHERE stopped IS NOT excluded.stopped`,
    [stopped, key],
  );
}

/** Forget the state of one selection's copy, or of every copy. */
export function* forgetCopyState(tx: WriteTransaction, key?: string): Task<void> {
  if (!(yield* hasCopyTable(tx))) return;
  if (key === undefined) yield* tx.run({ table: copyStateTable }, "DELETE FROM database_copy_state");
  else yield* tx.run({ table: copyStateTable, key }, "DELETE FROM database_copy_state WHERE selection = ?", [key]);
}
