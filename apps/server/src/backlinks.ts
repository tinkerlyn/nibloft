import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { backlinkExcerpt, documentLinksTo, documentPageReferenceIds, type Backlink } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { pages } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { readablePageTitles } from "./permissions.js";
import { toSummary } from "./pages.js";

/** Pages the user can read that link to or mention a page, most recently edited first. */
export function listBacklinks(db: Db, userId: string, pageId: string): Backlink[] {
  // The links index of the Library gives the pages that may link here, with those saved since it was last updated: every
  // page the index hasn't read yet is waiting in mobile_library_link_work. Their content is then checked.
  const indexed = sql`${pages.id} IN (
    SELECT body_id FROM mobile_library_links WHERE target_id = ${pageId} AND kind = 'body'
    UNION SELECT page_id FROM mobile_library_link_work)`;
  const candidates = db
    .select()
    .from(pages)
    .where(and(indexed, ne(pages.id, pageId), isNull(pages.deletedAt), sql`instr(${pages.contentJson}, ${pageId}) > 0`))
    .orderBy(sql`${pages.updatedAt} desc, ${pages}.rowid`)
    .all();
  const matched = candidates.flatMap((p) => {
    const content = p.contentJson as ProseMirrorNode | null;
    return content && documentLinksTo(content, pageId) ? [{ p, content }] : [];
  });
  const ids = new Set<string>();
  for (const { p, content } of matched) {
    ids.add(p.id);
    if (p.kind === "block" && p.parentId) ids.add(p.parentId);
    documentPageReferenceIds(content, ids);
  }
  const titles = readablePageTitles(db, userId, ids);
  const result: Backlink[] = [];
  const seen = new Set<string>();
  for (const { p, content } of matched) {
    if (!titles.has(p.id)) continue;
    // A link in a synced block is listed under the page where the block lives.
    const shown = p.kind === "block" && p.parentId ? db.select().from(pages).where(eq(pages.id, p.parentId)).get() : p;
    if (!shown || shown.kind === "block" || shown.id === pageId || seen.has(shown.id) || !titles.has(shown.id)) continue;
    seen.add(shown.id);
    result.push({ ...toSummary(shown), excerpt: backlinkExcerpt(content, pageId, (id) => titles.get(id)) ?? "" });
  }
  return result;
}
