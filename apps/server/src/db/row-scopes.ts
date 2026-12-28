import type Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type { DbLike } from "./index.js";
import { rowScopePast, rowScopes } from "./schema.js";

/**
 * `row_scopes` says to which row the access column of a row points, and `effective_page_access` gives access by it: an
 * entry that is out of date shows somebody a row they may not see. So triggers keep it, in the statement that changes
 * the row, whoever writes it; the view `row_scope_source` is the one definition of what it must hold; and the server
 * compares the two at every start (`checkRowScopes`).
 *
 * The moments in `since` and `until` only go up for a row, also when the clock is set back. Two of them are the same when
 * the row went straight from one to the other, and only then: that is how a reader of both is found to have seen it all along.
 */

const now = "CAST(unixepoch('subsec') * 1000 AS integer)";
const lastLeft = (row: string) => `coalesce((SELECT max(until) FROM row_scope_past WHERE row_id = ${row}), 0)`;

/** By name, as the migrations leave them. A migration that changes one, or makes `pages` anew, changes it here too. */
export const rowScopeTriggers: Record<string, string> = {
  // A row made there has no earlier past.
  row_scope_pages_insert: `CREATE TRIGGER row_scope_pages_insert AFTER INSERT ON pages
WHEN NEW.kind = 'row' AND EXISTS (SELECT 1 FROM access_columns WHERE database_id = NEW.parent_id)
BEGIN
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT row_id, database_id, scope_row_id, scope_database_id, 0 FROM row_scope_source WHERE row_id = NEW.id;
END`,
  // changes() = 0: it left nothing just now, so it begins later than what it last left.
  row_scope_pages_update: `CREATE TRIGGER row_scope_pages_update AFTER UPDATE OF props, parent_id, kind ON pages
WHEN EXISTS (SELECT 1 FROM access_columns WHERE database_id IN (OLD.parent_id, NEW.parent_id))
BEGIN
  DELETE FROM row_scopes WHERE row_id = NEW.id AND NOT EXISTS (
    SELECT 1 FROM row_scope_source s WHERE s.row_id = NEW.id AND s.database_id = row_scopes.database_id
      AND s.scope_row_id = row_scopes.scope_row_id AND s.scope_database_id = row_scopes.scope_database_id
  );
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT s.row_id, s.database_id, s.scope_row_id, s.scope_database_id,
    max(${now}, ${lastLeft("s.row_id")} + (changes() = 0))
  FROM row_scope_source s WHERE s.row_id = NEW.id AND NOT EXISTS (SELECT 1 FROM row_scopes x WHERE x.row_id = s.row_id);
END`,
  row_scope_left: `CREATE TRIGGER row_scope_left AFTER DELETE ON row_scopes
WHEN EXISTS (SELECT 1 FROM pages WHERE id = OLD.row_id)
BEGIN
  INSERT INTO row_scope_past (row_id, until, since, scope_row_id)
  VALUES (OLD.row_id, max(${now}, OLD.since + 1, ${lastLeft("OLD.row_id")} + 1), OLD.since, OLD.scope_row_id);
END`,
  row_scope_column_insert: `CREATE TRIGGER row_scope_column_insert AFTER INSERT ON access_columns
BEGIN
  DELETE FROM row_scopes WHERE database_id = NEW.database_id;
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT s.row_id, s.database_id, s.scope_row_id, s.scope_database_id, max(${now}, ${lastLeft("s.row_id")} + 1)
  FROM row_scope_source s WHERE s.database_id = NEW.database_id;
END`,
  row_scope_column_update: `CREATE TRIGGER row_scope_column_update BEFORE UPDATE ON access_columns
BEGIN
  SELECT RAISE(ABORT, 'remove the access column and add the other one');
END`,
  row_scope_column_delete: `CREATE TRIGGER row_scope_column_delete AFTER DELETE ON access_columns
BEGIN
  DELETE FROM row_scopes WHERE database_id = OLD.database_id;
END`,
};

/**
 * At every start, after the migrations: puts back a trigger that is gone or altered, and what changed while it was. A
 * row's pointer that was wrong begins now, and what is written of its past goes: nobody can tell any more where it was.
 */
export function checkRowScopes(sqlite: Database.Database) {
  // A database opened with the migrations of an earlier version.
  if (!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'row_scopes'").get()) return;
  const stored = sqlite.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").pluck();
  const lostTriggers = () => Object.keys(rowScopeTriggers).filter((name) => stored.get(name) !== rowScopeTriggers[name]);
  const pointer = "row_id, database_id, scope_row_id, scope_database_id";
  const wrongRows = sqlite
    .prepare(
      `SELECT row_id FROM (SELECT ${pointer} FROM row_scope_source EXCEPT SELECT ${pointer} FROM row_scopes)
       UNION SELECT row_id FROM (SELECT ${pointer} FROM row_scopes EXCEPT SELECT ${pointer} FROM row_scope_source)`,
    )
    .pluck();
  // Without an access column and without a pointer both sides are empty: then the pages need not be read.
  const used = sqlite.prepare("SELECT EXISTS (SELECT 1 FROM access_columns) OR EXISTS (SELECT 1 FROM row_scopes)").pluck();
  // Almost always all is well: then nothing is written, nor locked.
  if (!lostTriggers().length && (!used.get() || !wrongRows.all().length)) return;
  const { triggers, rows } = sqlite
    .transaction(() => {
      const triggers = lostTriggers();
      for (const name of triggers) sqlite.exec(`DROP TRIGGER IF EXISTS ${name}; ${rowScopeTriggers[name]};`);
      const rows = wrongRows.all();
      const ids = JSON.stringify(rows);
      const among = "row_id IN (SELECT value FROM json_each(?))";
      sqlite.prepare(`DELETE FROM row_scopes WHERE ${among}`).run(ids);
      sqlite.prepare(`DELETE FROM row_scope_past WHERE ${among}`).run(ids);
      sqlite.prepare(`INSERT INTO row_scopes (${pointer}, since) SELECT ${pointer}, ${now} FROM row_scope_source WHERE ${among}`).run(ids);
      return { triggers, rows };
    })
    .immediate();
  console.warn(
    `Access through a column was out of date and has been repaired. Triggers put back: ${triggers.join(", ") || "none"}. Rows corrected: ${rows.length}.`,
  );
}

/**
 * A new row whose cells were written after it was inserted (a copy, a row from a template) was made where it ends up. In
 * the transaction that makes it: later, its past would be opened to people who may not see it.
 */
export function madeInItsScope(tx: DbLike, rowId: string) {
  tx.update(rowScopes).set({ since: 0 }).where(eq(rowScopes.rowId, rowId)).run();
  tx.delete(rowScopePast).where(eq(rowScopePast.rowId, rowId)).run();
}
