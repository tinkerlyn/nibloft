import { and, isNotNull, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { externalLinks, pages, PLAIN_LINK } from "./db/schema.js";
import { listDescendants } from "./pages.js";

/**
 * Moving a page to another space: the page and all its subpages (database rows, templates and trashed subpages
 * included) change space together, since a page's space is always its root's (see permissions.ts).
 *
 * Everything else is keyed by page id and follows on its own: content and history, attachments and their files,
 * comments, shares, public link, favorites, backlinks and mentions, reminders, database columns and views.
 * Who can see the pages changes with the space: the members of the old space lose access (unless the page is
 * shared with them directly), the members of the new one gain it.
 * What a provider said of web links stays behind: it came through a connection of the old space.
 */

/** Ids of the page and of all its subpages, the page first. */
export function subtreeIds(db: DbLike, pageId: string): string[] {
  return [pageId, ...listDescendants(db, pageId, { includeTrashed: true }).map((p) => p.id)];
}

/** Moves the pages (a whole subtree, from `subtreeIds`) from one space to another, inside the caller's transaction. */
export function moveSubtreeToSpace(tx: DbLike, ids: string[], to: string): void {
  const list = JSON.stringify(ids);
  tx.update(pages).set({ workspaceId: to }).where(sql`${pages.id} IN (SELECT value FROM json_each(${list}))`).run();
  const here = sql`${externalLinks.pageId} IN (SELECT value FROM json_each(${list}))`;
  // Whoever knows them in the new space finds them within the hour.
  tx.update(externalLinks)
    .set(PLAIN_LINK)
    .where(and(isNotNull(externalLinks.provider), here))
    .run();
  // A member of the old space added them, who may be a stranger in the new one and still have the page by a share. Who moves it vouches
  // for the page, not for addresses that they may never have seen.
  tx.update(externalLinks).set({ byMember: false }).where(and(externalLinks.byMember, here)).run();
}
