import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { backlinkExcerpt, documentLinksTo, documentPageReferenceIds, type Backlink } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { pages } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { pageReader } from "./permissions.js";
import { toSummary } from "./pages.js";

/** Pages the user can read that link to or mention a page, most recently edited first. */
export function listBacklinks(db: Db, userId: string, pageId: string): Backlink[] {
  // Page ids are unique strings: a quick text search narrows down the pages, then their content is checked.
  const candidates = db
    .select()
    .from(pages)
    .where(and(ne(pages.id, pageId), isNull(pages.deletedAt), sql`instr(${pages.contentJson}, ${pageId}) > 0`))
    .orderBy(sql`${pages.updatedAt} desc`)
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
  const canReadPage = pageReader(db, userId, ids);
  const result: Backlink[] = [];
  const seen = new Set<string>();
  for (const { p, content } of matched) {
    if (!canReadPage(p.id)) continue;
    // A link in a synced block is listed under the page where the block lives.
    const shown = p.kind === "block" && p.parentId ? db.select().from(pages).where(eq(pages.id, p.parentId)).get() : p;
    if (!shown || shown.kind === "block" || shown.id === pageId || seen.has(shown.id) || !canReadPage(shown.id)) continue;
    seen.add(shown.id);
    result.push({ ...toSummary(shown), excerpt: backlinkExcerpt(content, pageId, canReadPage) ?? "" });
  }
  return result;
}
