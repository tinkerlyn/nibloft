import type { DraftSnapshot } from "../database/draftRetention";
import { activeFileInk, activeSurfaceInk } from "../ink/sync/cache";
import type { ReadTransaction, Task } from "../storage";

// These are retention roots, never grants or automatic selections. Failed work
// remains recoverable until its owning feature actually clears the journal.
export const retentionTables = new Set([
  "document_updates",
  "sync_outbox",
  "surface_ink_ops",
  "file_ink_commands",
  "ink_recovery",
  "capture_queue",
  "file_page_outbox",
  "sync_page_staging",
  "replica_blob_holds",
  "replica_blob_owners",
  "database_file_uploads",
  "database_file_changes",
]);

const dirtyQuery = `SELECT page_id AS id FROM document_updates WHERE origin = 'local' AND acknowledged = 0
 UNION SELECT page_id FROM surface_ink_ops WHERE ${activeSurfaceInk}
 UNION SELECT page_id FROM file_ink_commands WHERE ${activeFileInk}
 UNION SELECT page_id FROM sync_page_staging
 UNION SELECT destination_id FROM capture_queue
 UNION SELECT target.value FROM sync_outbox o, json_each(json_array(
   o.command->>'$.payload.id', o.command->>'$.payload.pageId', o.command->>'$.payload.rowId',
   o.command->>'$.payload.databaseId', o.command->>'$.payload.owner.pageId',
   o.command->>'$.payload.source.pageId', o.command->>'$.payload.source.rowId', o.command->>'$.payload.source.databaseId',
   o.command->>'$.payload.parentId', o.command->>'$.payload.newParentId', o.command->>'$.payload.copyId',
   o.effect->>'$.personal.pageId', o.effect->>'$.rollupTarget'
 )) target WHERE o.state <> 'applied' AND target.type = 'text'
 UNION SELECT value FROM sync_outbox o, json_each(o.command, '$.payload.pageIds') WHERE o.state <> 'applied'
 UNION SELECT intent->>'$.destination.parentId' FROM file_page_outbox
 UNION SELECT intent->>'$.destination.databaseId' FROM file_page_outbox
 UNION SELECT receipt->>'$.pageId' FROM file_page_outbox
 UNION SELECT CASE WHEN owner GLOB 'download:*' THEN substr(owner, 10) ELSE owner END
   FROM replica_blob_owners JOIN replica_blob_holds USING(hash) WHERE reason = 'pending_upload'
 UNION SELECT a.page_id FROM download_assets a JOIN replica_blob_holds h USING(hash) WHERE h.reason = 'pending_upload'
 UNION SELECT row_id FROM database_file_uploads
 UNION SELECT database_id FROM database_file_uploads
 UNION SELECT row_id FROM database_file_changes
 UNION SELECT database_id FROM database_file_changes`;

/** The pages with Document rows the server has not acknowledged. */
export function* unsentDocuments(tx: ReadTransaction): Task<Set<string>> {
  const rows = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0");
  return new Set(rows.map(({ page_id }) => page_id));
}

export function* dirtyPages(tx: ReadTransaction, drafts?: DraftSnapshot): Task<Set<string>> {
  const pages = new Set(drafts?.pages);
  for (const { id } of yield* tx.all<{ id: string | null }>(dirtyQuery)) if (id) pages.add(id);
  if (drafts?.unresolved) {
    // Older checkpoints have a one-way filename and no target metadata.
    for (const { id } of yield* tx.all<{ id: string }>(
      `SELECT database_id AS id FROM database_selections
       UNION SELECT p.page_id FROM download_pages p LEFT JOIN sync_frames f ON f.key = 'page:' || p.page_id
         WHERE f.key IS NULL OR f.frame->>'kind' IN ('database', 'row')`,
    ))
      pages.add(id);
  }
  return pages;
}
