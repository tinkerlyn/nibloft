import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { attachments, commentThreads, pages } from "./db/schema.js";
import { nextPosition } from "./pages.js";

/** Run inside the pull transaction, before attachment and thread deletions.
 * Keep unsent work on this computer, outside every space the peer can pull.
 */
export function recoverDesktopPages(tx: DbLike, workspaceId: string, deleted: string[]) {
  if (!deleted.length) return;
  const pending = tx.all<{ id: string }>(sql`
    WITH pending(id) AS (
      SELECT CASE c.entity
        WHEN 'page' THEN c.entity_id
        WHEN 'attachment' THEN (SELECT page_id FROM attachments WHERE id = c.entity_id)
        WHEN 'thread' THEN (SELECT page_id FROM comment_threads WHERE id = c.entity_id)
        WHEN 'comment' THEN (SELECT t.page_id FROM comments m JOIN comment_threads t ON t.id = m.thread_id WHERE m.id = c.entity_id)
      END
      FROM sync_links l JOIN sync_changes c ON c.workspace_id = l.workspace_id AND c.seq > l.pushed_seq
      WHERE l.workspace_id = ${workspaceId} AND c.origin IS NULL AND NOT c.deleted
    )
    SELECT id FROM pages WHERE workspace_id = ${workspaceId}
      AND id IN (SELECT value FROM json_each(${JSON.stringify(deleted)})) AND id IN (SELECT id FROM pending)
  `);
  if (!pending.length) return;
  // The oldest space of this computer's user that no server syncs.
  const personal = tx.get<{ id: string }>(sql`
    SELECT w.id FROM sync_links l JOIN workspace_members m ON m.user_id = l.user_id AND m.role = 'owner'
    JOIN workspaces w ON w.id = m.workspace_id AND w.kind <> 'account'
    WHERE l.workspace_id = ${workspaceId} AND NOT EXISTS (SELECT 1 FROM sync_links WHERE workspace_id = w.id)
    ORDER BY w.created_at, w.id LIMIT 1
  `);
  for (const { id } of pending) {
    const source = tx.select().from(pages).where(eq(pages.id, id)).get()!;
    // A row, database or synced block can't stand alone as a personal document.
    // Roll back the pull and leave the original available for manual recovery.
    if (!personal || source.kind !== "page") {
      throw new Error(
        `The server deleted "${source.title.slice(0, 200) || id}". Save your offline edits elsewhere, then permanently delete the local copy to resume sync.`,
      );
    }
    const copy = randomUUID();
    tx.insert(pages)
      .values({
        ...source,
        id: copy,
        workspaceId: personal.id,
        parentId: null,
        position: nextPosition(tx, personal.id, null),
        template: false,
        deletedAt: null,
        deletedBy: null,
      })
      .run();
    // Yjs content and comment anchors retain their original file and thread IDs.
    tx.update(attachments).set({ pageId: copy }).where(eq(attachments.pageId, id)).run();
    tx.update(commentThreads).set({ pageId: copy }).where(eq(commentThreads.pageId, id)).run();
  }
}
