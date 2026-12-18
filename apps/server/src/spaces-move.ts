import { sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { listDescendants } from "./pages.js";

/**
 * Moving a page to another space: the page and all its subpages (database rows, templates and trashed subpages
 * included) change space together, since a page's space is always its root's (see permissions.ts).
 *
 * Everything else is keyed by page id and follows on its own: content and history, attachments and their files,
 * comments, shares, public link, favorites, backlinks and mentions, reminders, database columns and views.
 * Who can see the pages changes with the space: the members of the old space lose access (unless the page is
 * shared with them directly), the members of the new one gain it.
 */

/** Ids of the page and of all its subpages, the page first. */
export function subtreeIds(db: DbLike, pageId: string): string[] {
  return [pageId, ...listDescendants(db, pageId, { includeTrashed: true }).map((p) => p.id)];
}

/** Moves the pages (a whole subtree, from `subtreeIds`) from one space to another, inside the caller's transaction. */
export function moveSubtreeToSpace(tx: DbLike, ids: string[], to: string): void {
  const list = JSON.stringify(ids);
  tx.update(pages).set({ workspaceId: to }).where(sql`${pages.id} IN (SELECT value FROM json_each(${list}))`).run();
}
