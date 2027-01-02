import { hasRowSql, isManyRowsCommand, manyRowsSql } from "../database/manyRows/command";
import { textWritten } from "../document/written";
import { ROW_TEXT, type MobileNewRow } from "../reuse/contracts";
import type { ReadTransaction, Task } from "../storage";
import type { JournalCommand } from "./types";

/** The most fields the server takes for one row. A row with more starts without a template. */
const FIELDS = 1000;

/** The fields a later command writes on a row, as its base names them. */
function fieldsOf(command: JournalCommand, rowId: string): string[] {
  if (command.type === "page.rename" && command.payload.id === rowId) return ["title"];
  const writes = isManyRowsCommand(command) ? command.payload.ids.includes(rowId) : command.type === "row.setCells" && command.payload.id === rowId;
  if (!writes) return [];
  return Object.keys((command.payload as { values: object }).values).map((id) => "p:" + id);
}

/** What was written on a new row since it was made, as far as its queued commands tell, and room for its text. */
export function roomForRow(commands: Iterable<JournalCommand>, id: string): MobileNewRow {
  return { id, written: [...new Set([...commands].flatMap((command) => fieldsOf(command, id))), ROW_TEXT] };
}

/**
 * What was written on a new row since it was made, read when it is sent: a cell that was emptied too, edits that wait for
 * something else or were refused, and whether its page has text. The database's template leaves all of it alone. It is read
 * again for every try, so what was typed after a request that got no answer counts as well.
 */
export function* writtenOnRow(tx: ReadTransaction, id: string): Task<MobileNewRow | undefined> {
  const edits = yield* tx.all<{ command: string }>(
    `SELECT command FROM sync_outbox WHERE json_extract(command, '$.type') IN ('row.setCells', 'page.rename') AND json_extract(command, '$.payload.id') = ?1
     UNION ALL SELECT command FROM sync_outbox WHERE ${manyRowsSql} AND ${hasRowSql("?1")}`,
    [id],
  );
  const written = new Set(edits.flatMap(({ command }) => fieldsOf(JSON.parse(command) as JournalCommand, id)));
  if (yield* textWritten(tx, id)) written.add(ROW_TEXT);
  return written.size > FIELDS ? undefined : { id, written: [...written] };
}
