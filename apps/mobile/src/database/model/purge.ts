import { viewCommandSql } from "../view-config/command";
import type { Task, WriteTransaction } from "../../storage";

const selectTable = { table: "database_selections" };
export const unavailableSelectionKey = (key: string) => JSON.stringify(["unavailable", key]);
export const framesTable = "database_frames";
export const receiptTable = { table: "database_receipt_coverage" };
const commands = "json_extract(command, '$.type') IN ('row.create', 'row.setCells')";
const DB = "json_extract(command, '$.payload.databaseId')";
const ROW = "json_extract(command, '$.payload.id')";

export function* clearSelection(tx: WriteTransaction, key: string): Task<void> {
  yield* tx.run(
    { ...selectTable, key: unavailableSelectionKey(key) },
    "UPDATE database_selections SET session = NULL, generation = NULL, position = NULL, state = NULL, fence = fence + 1 WHERE key = ?",
    [key],
  );
  yield* tx.run({ table: framesTable, key: JSON.stringify([key, []]) }, "DELETE FROM database_frames WHERE selection = ?", [key]);
  yield* tx.run(receiptTable, "DELETE FROM database_receipt_coverage WHERE selection = ?", [key]);
}

export function* clearDatabaseProjections(tx: WriteTransaction): Task<void> {
  yield* tx.run(selectTable, "UPDATE database_selections SET session = NULL, generation = NULL, position = NULL, state = NULL, fence = fence + 1");
  yield* tx.run({ table: framesTable }, "DELETE FROM database_frames");
  yield* tx.run(receiptTable, "DELETE FROM database_receipt_coverage");
}

/** A grant reset carries no affected IDs. Clear every potentially exposed projection and receipt. */
export function* revokeDatabaseGrants(tx: WriteTransaction): Task<void> {
  yield* clearDatabaseProjections(tx);
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE (${commands} OR ${viewCommandSql}) AND state = 'applied'`);
  yield* tx.run(
    { table: "sync_outbox" },
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, review_values = '{}',
         base_values = CASE WHEN state IN ('queued', 'sent') THEN base_values ELSE '{}' END,
         effect = json_replace(effect, '$.view.created.config', json('{}'))
     WHERE ${commands} OR ${viewCommandSql}`,
  );
}

export function* purgeDatabasePage(tx: WriteTransaction, pageId: string, exceptKey?: string): Task<void> {
  const matches = yield* tx.all<{ key: string }>(
    `SELECT key FROM database_selections WHERE database_id = ? OR owner_page = ? OR row_scope = ?
       UNION SELECT selection AS key FROM database_frames
       WHERE (source = ? AND kind IN ('relatedRow', 'relatedSchema')) OR (subject = ? AND kind IN ('row', 'relatedRow'))`,
    [pageId, pageId, pageId, pageId, pageId],
  );
  for (const { key } of matches) if (key !== exceptKey) yield* clearSelection(tx, key);
  const affectsView = `(${viewCommandSql} AND (${DB} = ? OR json_extract(command, '$.payload.owner.pageId') = ?))`;
  yield* tx.run({ table: "sync_outbox", key: pageId }, `DELETE FROM sync_outbox WHERE state = 'applied' AND ((${commands} AND (${ROW} = ? OR ${DB} = ?)) OR ${affectsView})`, [pageId, pageId, pageId, pageId]);
  yield* tx.run(
    { table: "sync_outbox", key: pageId },
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, base_values = '{}', review_values = '{}',
       effect = json_replace(effect, '$.view.created.config', json('{}'))
     WHERE (${commands} AND (${ROW} = ? OR ${DB} = ?)) OR ${affectsView}`,
    [pageId, pageId, pageId, pageId],
  );
}
