import type { MobileManyRowsCommand, MobileManyRowsResult } from "../../reuse/manyRows";
import type { Migration } from "../../storage/migrations";
import type { Entry } from "../../sync/outbox";

/**
 * The same values for many rows: one command, one entry in the queue, one operation on the server under the command's id. It has
 * no base, each row is judged by itself when it arrives, and the same command again changes nothing twice. So it is sent as it
 * was made, whatever sign-in that was under. Views read it as an edit of each of its rows (`editsOfRows`).
 */
export const isManyRowsCommand = (command: { type: string }): command is MobileManyRowsCommand => command.type === "rows.setCells";

/** As the other conditions on `sync_outbox`: for the rows named there. */
export const manyRowsSql = "json_extract(sync_outbox.command, '$.type') = 'rows.setCells'";
/** Whether `row`, an expression, is one of its rows. */
export const hasRowSql = (row: string) => `EXISTS (SELECT 1 FROM json_each(sync_outbox.command, '$.payload.ids') AS named WHERE named.value = ${row})`;

/** Views ask for these commands with every read. */
export const manyRowsMigration: Migration = {
  owner: "Discovery",
  id: 803,
  statements: [
    `CREATE INDEX database_many_rows_commands ON sync_outbox(json_extract(command, '$.payload.databaseId'), sequence)
      WHERE json_extract(command, '$.type') = 'rows.setCells'`,
  ],
};

/** What is kept of an answer that not all rows took: which, and the kind of refusal. Its words are in the receipt, which goes with the database's copy. */
export type LeftRows = { refused: { reason: string; ids: string[] }[]; missing: string[] };

export function leftRows(result: MobileManyRowsResult | undefined): LeftRows | undefined {
  if (!result || !(result.refused.length || result.missing.length)) return;
  return { refused: result.refused.map(({ reason, ids }) => ({ reason, ids })), missing: result.missing };
}

/**
 * The command as edits of its rows, for the views: of all while it waits, and of those that took it once the server has answered,
 * until the copy has it. `ofMany` tells these from edits of a single row: a later edit of the cell has nothing of them to go by.
 */
export function editsOfRows(entry: Entry, wanted?: ReadonlySet<string>): Entry[] {
  const { command, effect } = entry;
  if (!isManyRowsCommand(command)) return [];
  const { databaseId, ids, values } = command.payload;
  const waits = entry.state === "queued" || entry.state === "sent";
  const left = new Set([...(effect.leftRows?.refused.flatMap((same) => same.ids) ?? []), ...(effect.leftRows?.missing ?? [])]);
  const fields = Object.fromEntries(Object.entries(values).map(([id, value]) => ["p:" + id, { value, revision: "" }]));
  return ids.flatMap((id): Entry[] =>
    (wanted && !wanted.has(id)) || left.has(id)
      ? []
      : [
          {
            ...entry,
            command: { id: command.id, type: "row.setCells", payload: { id, databaseId, values }, base: {}, dependsOn: [] },
            effect: { ofMany: true },
            wire_command: null,
            ...(waits ? { receipt: null, receipt_visible: 0 } : { state: "applied", receipt: { id: command.id, outcome: "applied", target: { id, revision: "", fields } }, receipt_visible: 1 }),
          },
        ],
  );
}
