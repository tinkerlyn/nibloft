import { presentationCommandSql } from "../presentation/command";
import { forgetFolds } from "../presentation/folds";
import { forgetLastTab } from "../presentation/lastTab";
import { viewCommandSql } from "../view-config/command";
import type { Task, WriteTransaction } from "../../storage";
import { forgetPageFiles, forgetUnreadablePageFiles } from "../files/page/store";
import { forgetUnreadableWatching, forgetWatching } from "../../notices/watching/store";
import { forgetUnreadableComments } from "../../sync/personal/store";
import { forgetPageLinks, forgetUnreadablePageLinks } from "../../pageLinks/store";
import { forgetDirectories } from "../../people/store";
import { forgetCopyState } from "./copyState";
import { forgetMemberships } from "./membershipStore";
import { forgetRelatedGroups, forgetRelatedPage } from "./relatedGroupsStore";
import { forgetActivityNaming, forgetRowActivity } from "./rowActivityStore";
import { forgetSectionViews, forgetSectionViewsOf } from "./sectionViewsStore";
import { manyRowsSql } from "../manyRows/command";
import type { DatabaseSelection } from "./types";

const selectTable = { table: "database_selections" };
export const unavailableSelectionKey = (key: string) => JSON.stringify(["unavailable", key]);
export const framesTable = "database_frames";
export const receiptTable = { table: "database_receipt_coverage" };
const commands = "json_extract(command, '$.type') IN ('row.create', 'row.setCells')";
const definitions = `(${viewCommandSql} OR ${presentationCommandSql})`;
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
  // Saved-view lists the server gave this selection (archive issue 246) go with its frames.
  yield* forgetMemberships(tx, key);
  yield* forgetRelatedGroups(tx, key);
  yield* forgetRowActivity(tx, key);
  yield* forgetSectionViews(tx, key);
  yield* forgetCopyState(tx, key);
  yield* forgetUnreadablePageFiles(tx);
  yield* forgetUnreadableWatching(tx);
  yield* forgetUnreadablePageLinks(tx);
  // The selection's person directory goes with its frames (selectionKey: [databaseId, rowId, pageId, blockId]).
  const selection = selectionParts(key);
  if (!selection) return;
  const [databaseId, rowId, ownerPage] = selection;
  if (rowId) yield* forgetDirectories(tx, rowId, "row");
  else if (!ownerPage) yield* forgetDirectories(tx, databaseId, "database");
}

function selectionParts(key: string): [string, string | null, string | null] | null {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && typeof parts[0] === "string" ? (parts as [string, string | null, string | null]) : null;
  } catch {
    return null;
  }
}

// Source manifests are independent of row and linked selectors. Keep the
// verified owner until a fresh manifest confirms or removes its grant.
export function* suspendSourceAssets(tx: WriteTransaction, scope?: DatabaseSelection): Task<void> {
  if (scope?.rowId || scope?.owner) return;
  yield* tx.run(
    { table: "download_assets", key: scope?.databaseId },
    `UPDATE download_assets SET grant_pending = 1 WHERE page_id IN
       (SELECT page_id FROM download_pages WHERE kind = 'database' AND (? IS NULL OR page_id = ?))`,
    [scope?.databaseId ?? null, scope?.databaseId ?? null],
  );
}

export function* clearDatabaseProjections(tx: WriteTransaction, scope?: DatabaseSelection): Task<void> {
  yield* suspendSourceAssets(tx, scope);
  yield* tx.run(selectTable, "UPDATE database_selections SET session = NULL, generation = NULL, position = NULL, state = NULL, fence = fence + 1");
  yield* tx.run({ table: framesTable }, "DELETE FROM database_frames");
  yield* tx.run(receiptTable, "DELETE FROM database_receipt_coverage");
  // A grant reset names no rows: every kept saved-view list may name a row the account can no longer open.
  yield* forgetMemberships(tx);
  yield* forgetRelatedGroups(tx);
  yield* forgetRowActivity(tx);
  yield* forgetSectionViews(tx);
  yield* forgetCopyState(tx);
  // A grant reset names no pages: every kept directory may name people the account no longer works with.
  yield* forgetDirectories(tx);
  yield* forgetPageFiles(tx);
  yield* forgetWatching(tx);
  yield* forgetPageLinks(tx);
}

/** Of databases that somebody has some projects or items of: their copies, and those of others that name items of them. */
export function* clearParts(tx: WriteTransaction, databases: readonly string[]): Task<void> {
  const parts = JSON.stringify(databases);
  const keys = yield* tx.all<{ key: string }>(
    `SELECT key FROM database_selections WHERE position IS NOT NULL AND (database_id IN (SELECT value FROM json_each(?))
       OR key IN (SELECT selection FROM database_frames WHERE kind IN ('relatedRow', 'relatedSchema') AND source IN (SELECT value FROM json_each(?))))`,
    [parts, parts],
  );
  for (const { key } of keys) yield* clearSelection(tx, key);
  yield* forgetUnreadableComments(tx);
  // Lists of other pages name items with their titles, and don't say of which database they are.
  yield* forgetPageLinks(tx);
}

/** A grant reset carries no affected IDs. Clear every potentially exposed projection and receipt. */
export function* revokeDatabaseGrants(tx: WriteTransaction, scope?: DatabaseSelection): Task<void> {
  // Cross-references can span every selection. Clearing the selections also
  // fences ink readers. Only a scoped denial or replacement can detach ink.
  yield* clearDatabaseProjections(tx, scope);
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE (${commands} OR ${manyRowsSql} OR ${definitions}) AND state = 'applied'`);
  yield* tx.run(
    { table: "sync_outbox" },
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, review_values = '{}',
         base_values = CASE WHEN state IN ('queued', 'sent') THEN base_values ELSE '{}' END,
         effect = json_remove(json_replace(effect, '$.view.created.config', json('{}')), '$.view.named')
     WHERE ${commands} OR ${manyRowsSql} OR ${definitions}`,
  );
}

/**
 * `keepSource`: a database whose source selections stay, those that decide whether a row of it can be read (a row page
 * the catalog no longer lists, whose database decides from now on: `dropRowPage` in sync/catalog.ts).
 */
export function* purgeDatabasePage(tx: WriteTransaction, pageId: string, exceptKey?: string, rowSource?: string, keepSource?: string): Task<void> {
  yield* tx.run({ table: "database_row_properties", key: pageId }, "DELETE FROM database_row_properties WHERE database_id = ?", [pageId]);
  yield* forgetFolds(tx, pageId);
  yield* forgetLastTab(tx, pageId);
  yield* forgetPageFiles(tx, pageId);
  yield* forgetWatching(tx, pageId);
  yield* forgetPageLinks(tx, pageId);
  // Fence a pre-omission pull even if its row has not yet been published.
  const matches = yield* tx.all<{ key: string }>(
    `SELECT key FROM (
       SELECT key FROM database_selections WHERE database_id = ? OR owner_page = ? OR row_scope = ?
         OR (database_id = ? AND owner_page IS NULL AND row_scope IS NULL)
       UNION SELECT selection AS key FROM database_frames
       WHERE (source = ? AND kind IN ('relatedRow', 'relatedSchema')) OR (subject = ? AND kind IN ('row', 'relatedRow'))
     ) WHERE key NOT IN (SELECT key FROM database_selections WHERE database_id = ? AND owner_page IS NULL AND row_scope IS NULL)`,
    [pageId, pageId, pageId, rowSource ?? null, pageId, pageId, keepSource ?? null],
  );
  for (const { key } of matches) if (key !== exceptKey) yield* clearSelection(tx, key);
  yield* forgetRelatedPage(tx, pageId);
  yield* forgetActivityNaming(tx, pageId);
  yield* forgetSectionViewsOf(tx, pageId);
  const affectsView = `(${definitions} AND (${DB} = ?1 OR json_extract(command, '$.payload.owner.pageId') = ?1))`;
  yield* tx.run({ table: "sync_outbox", key: pageId }, `DELETE FROM sync_outbox WHERE state = 'applied' AND ((${commands} AND ${ROW} = ?1) OR ((${commands} OR ${manyRowsSql}) AND ${DB} = ?1) OR ${affectsView})`, [pageId]);
  yield* tx.run(
    { table: "sync_outbox", key: pageId },
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, base_values = '{}', review_values = '{}',
       effect = json_remove(json_replace(effect, '$.view.created.config', json('{}')), '$.view.named')
     WHERE (${commands} AND ${ROW} = ?1) OR ((${commands} OR ${manyRowsSql}) AND ${DB} = ?1) OR ${affectsView}`,
    [pageId],
  );
  // The titles kept with an edit of a view: of this page's row, or of the rows of this database.
  yield* tx.run(
    { table: "sync_outbox", key: pageId },
    `UPDATE sync_outbox SET effect = json_remove(effect, '$.view.named') WHERE EXISTS (
       SELECT 1 FROM json_each(effect, '$.view.named') n WHERE n.key = ? OR n.value->>'databaseId' = ?)`,
    [pageId, pageId],
  );
}
