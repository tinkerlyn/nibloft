import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";

/** Record each parent once in the same commit, even when one write changes many positions (nested calls join it). */
export function catalogReorder(db: DbLike, write: (tx: DbLike) => void) {
  db.transaction((tx) => {
    const outer = tx.run(sql`INSERT INTO mobile_catalog_reorder_batch (id) VALUES (1) ON CONFLICT DO NOTHING`).changes;
    write(tx);
    if (!outer) return;
    tx.run(sql`
      INSERT INTO mobile_catalog_changes (entity, entity_id, scope_id, parent_id)
      SELECT 'children_order', coalesce(parent_id, workspace_id), workspace_id, parent_id
      FROM mobile_catalog_reorder_parents ORDER BY rowid
    `);
    tx.run(sql`DELETE FROM mobile_catalog_reorder_parents`);
    tx.run(sql`DELETE FROM mobile_catalog_reorder_batch WHERE id = 1`);
  });
}
