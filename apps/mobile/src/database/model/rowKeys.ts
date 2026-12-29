import type { DatabaseProperty } from "../../reuse/database";
import type { Task, WriteTransaction } from "../../storage";
import type { Migration } from "../../storage/migrations";

/**
 * Rows by their keys (WEB-12), for every copy of a database on this iPad: what search, a link to an item and the picker of
 * a relation look a key up in, with or without a connection (`findRowKeys` in keyLookup.ts).
 *
 * It holds only what the frames hold, so only keys that the server gave this account: those a row has now, with the prefix
 * of a column that counts all its rows together, and those it had before (`formerKeys`). `putBatch` writes the keys of a row
 * in the transaction that writes its frame; a trigger removes them with the frame, whichever way that goes. A row whose
 * frame comes with fewer keys keeps none of the others.
 */
const FROM_FRAMES = (columns: string, scope: string) => `INSERT OR IGNORE INTO database_row_keys(prefix, number, selection, row_id, former)
  SELECT CASE WHEN own IS NULL THEN prefix ELSE substr(own, 1, instr(own, '-') - 1) END,
         CASE WHEN own IS NULL THEN counted ELSE CAST(substr(own, instr(own, '-') + 1) AS INTEGER) END, selection, row_id, 0
  FROM (SELECT s.registration AS selection, f.subject AS row_id, c.prefix, f.body->'$.row.keys'->>c.id AS own, f.body->'$.row.values'->>c.id AS counted
        FROM ${columns} c JOIN database_selections s ON s.key = c.selection JOIN database_frames f ON f.selection = s.key AND f.kind = 'row' ${scope})
  WHERE own IS NOT NULL OR (prefix IS NOT NULL AND typeof(counted) = 'integer')`;

/** Update migration D02 507: the table is filled from the copies that are here, so that their rows are found at once. */
export const rowKeysMigration: Migration = {
  owner: "D02",
  id: 507,
  statements: [
    `CREATE TABLE database_row_keys (
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      selection INTEGER NOT NULL REFERENCES database_selections(registration) ON DELETE CASCADE,
      row_id TEXT NOT NULL,
      former INTEGER NOT NULL CHECK (former IN (0, 1)),
      PRIMARY KEY (prefix, number, selection, row_id)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX database_row_keys_row ON database_row_keys(selection, row_id)",
    `CREATE TRIGGER database_row_keys_frame AFTER DELETE ON database_frames WHEN old.kind = 'row' BEGIN
      DELETE FROM database_row_keys WHERE row_id = old.subject AND selection = (SELECT registration FROM database_selections WHERE key = old.selection);
    END`,
    FROM_FRAMES(
      `(SELECT f.selection, p.value->>'id' AS id, CASE WHEN p.value->>'$.config.numberBy' IS NULL THEN upper(nullif(p.value->>'$.config.prefix', '')) END AS prefix
        FROM database_frames f, json_each(f.body, '$.properties') p WHERE f.key = 'schema' AND p.value->>'type' = 'unique_id')`,
      "",
    ),
  ],
};

const table = "database_row_keys";

/** The keys of these rows of a copy, or of all its rows, as their frames say now. */
export function* indexRowKeys(tx: WriteTransaction, selection: string, properties: readonly DatabaseProperty[], rows?: readonly string[]): Task<void> {
  if (rows && !rows.length) return;
  // Upgrade tests write copies into a replica of before this table.
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_row_keys'")).length) return;
  const ids = rows ? JSON.stringify(rows) : null;
  yield* tx.run(
    { table },
    `DELETE FROM database_row_keys WHERE selection = (SELECT registration FROM database_selections WHERE key = ?)
     ${ids ? "AND row_id IN (SELECT value FROM json_each(?))" : ""}`,
    ids ? [selection, ids] : [selection],
  );
  const columns = properties.flatMap(({ id, type, config }) =>
    type === "unique_id" ? [{ id, prefix: (!config.numberBy && config.prefix?.normalize("NFC").toUpperCase()) || null }] : [],
  );
  if (!columns.length) return;
  const scope = ids ? "AND f.subject IN (SELECT value FROM json_each(?))" : "";
  yield* tx.run(
    { table },
    FROM_FRAMES("(SELECT ? AS selection, value->>'id' AS id, value->>'prefix' AS prefix FROM json_each(?))", scope),
    [selection, JSON.stringify(columns), ...(ids ? [ids] : [])],
  );
  yield* tx.run(
    { table },
    // A key the row has again is not a former one: it is there already.
    `INSERT OR IGNORE INTO database_row_keys(prefix, number, selection, row_id, former)
     SELECT substr(k.value, 1, instr(k.value, '-') - 1), CAST(substr(k.value, instr(k.value, '-') + 1) AS INTEGER), s.registration, f.subject, 1
     FROM database_selections s JOIN database_frames f ON f.selection = s.key AND f.kind = 'row' ${scope}, json_each(f.body, '$.formerKeys') k
     WHERE s.key = ?`,
    [...(ids ? [ids] : []), selection],
  );
}
