import { eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { nextPosition } from "./pages.js";

/** Startup migration. Use the normal page-delete cascades and change-feed triggers. */
export function migrateLegacyInboxes(db: DbLike) {
  db.transaction(
    (tx) => {
      if (!tx.get(sql`SELECT 1 FROM users WHERE inbox_page_id IS NOT NULL LIMIT 1`)) return;
      const ids = tx.all<{ id: string }>(sql`
        WITH RECURSIVE
          homes(id) AS (SELECT home_page_id FROM users WHERE home_page_id IS NOT NULL),
          roots(id, workspace_id, parent_id) AS (
            SELECT DISTINCT p.id, p.workspace_id, p.parent_id FROM users u
            JOIN pages p ON p.id = u.inbox_page_id
            JOIN workspaces w ON w.id = p.workspace_id AND w.kind = 'account'
          ),
          ancestors(root_id, id, parent_id) AS (
            SELECT id, id, parent_id FROM roots
            UNION
            SELECT a.root_id, p.id, p.parent_id FROM ancestors a JOIN pages p ON p.id = a.parent_id
          ),
          tree(id, workspace_id) AS (
            SELECT r.id, r.workspace_id FROM roots r
            WHERE NOT EXISTS (SELECT 1 FROM ancestors a JOIN homes h ON h.id = a.id WHERE a.root_id = r.id)
            UNION
            SELECT p.id, p.workspace_id FROM tree t JOIN pages p ON p.parent_id = t.id AND p.workspace_id = t.workspace_id
            WHERE p.id NOT IN (SELECT id FROM homes)
          )
        SELECT id FROM tree
      `);
      const removed = JSON.stringify(ids.map(({ id }) => id));
      const homes = tx.all<{ id: string; workspaceId: string }>(sql`
        SELECT DISTINCT p.id, p.workspace_id AS workspaceId FROM pages p JOIN users u ON u.home_page_id = p.id
        WHERE p.parent_id IN (SELECT value FROM json_each(${removed}))
      `);
      for (const { id, workspaceId } of homes) {
        tx.update(pages)
          .set({ parentId: null, position: nextPosition(tx, workspaceId, null) })
          .where(eq(pages.id, id))
          .run();
      }
      tx.run(sql`DELETE FROM pages WHERE id IN (SELECT value FROM json_each(${removed}))`);
      tx.run(sql`
        UPDATE users SET capture_target = NULL
        WHERE json_extract(capture_target, '$.pageId') IN (SELECT value FROM json_each(${removed}))
      `);
      tx.run(sql`UPDATE users SET inbox_page_id = NULL WHERE inbox_page_id IS NOT NULL`);
    },
    { behavior: "immediate" },
  );
}
