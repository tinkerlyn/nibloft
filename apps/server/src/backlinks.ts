import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { backlinkExcerpt, documentLinksTo, type Backlink } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { pages } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { getPageRole, getChain, isTrashed } from "./permissions.js";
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
  const result: Backlink[] = [];
  const seen = new Set<string>();
  for (const p of candidates) {
    const content = p.contentJson as ProseMirrorNode | null;
    if (!content || !documentLinksTo(content, pageId)) continue;
    if (!getPageRole(db, userId, p.id) || isTrashed(getChain(db, p.id))) continue;
    // A link in a synced block is listed under the page where the block lives.
    const shown = p.kind === "block" && p.parentId ? db.select().from(pages).where(eq(pages.id, p.parentId)).get() : p;
    if (!shown || shown.kind === "block" || shown.id === pageId || seen.has(shown.id)) continue;
    seen.add(shown.id);
    result.push({ ...toSummary(shown), excerpt: backlinkExcerpt(content, pageId) ?? "" });
  }
  return result;
}
