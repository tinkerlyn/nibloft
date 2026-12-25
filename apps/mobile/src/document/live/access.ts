import { readableRows } from "../../downloads/store";
import { documentDeadlineGuard, documentEditHolds, documentEditsHeld } from "../../policy/document-access";
import type { Replica } from "../../storage/replica";
import type { ReadTransaction, Task } from "../../storage/transaction";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";

/** A commit to one of these can end or return a page's access. */
export const accessTables: ReadonlySet<string> = new Set([
  "sync_catalog",
  "sync_frames",
  "sync_recovery",
  "replica_metadata",
  "database_frames",
  "database_selections",
  documentEditHolds,
]);

/**
 * The restore generation to join a page's live room with, or undefined where this iPad must not: the page is not a
 * Document or row this account may read, its edits are locked, its access is being checked again, the account awaits its
 * recovery, or its permission to show pages has run out.
 */
export function* readLiveAccess(tx: ReadTransaction, replica: Replica, pageId: string): Task<{ generation: string } | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || replica.restoredFromBackup) return;
  if ((yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return;
  const [page] = yield* tx.all<{ document: number }>(
    `SELECT frame->>'kind' <> 'database' AND coalesce(frame->>'pageType', 'document') = 'document' AS document
     FROM sync_frames WHERE key = 'page:' || ?`,
    [pageId],
  );
  const readable = page
    ? !!page.document
    : (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? AND coalesce(r.body->>'$.row.pageType', 'document') = 'document' LIMIT 1`, [pageId]))
        .length > 0;
  if (!readable || !(yield* documentDeadlineGuard(tx, replica, pageId, catalog.session, false))()) return;
  return { generation: catalog.watermark.incarnation };
}
