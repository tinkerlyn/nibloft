import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { backlinkExcerpt, documentLinksTo, documentPageReferenceIds, type Backlink } from "@nibloft/shared";
import { commentTexts, listComments } from "./comments.js";
import type { Db } from "./db/index.js";
import { pages } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { readablePageLabels } from "./item-links.js";
import { pageMeta, toSummary } from "./pages.js";
import { historyStart, pageReader } from "./permissions.js";

/**
 * Pages the user can read that link to or mention a page, most recently edited first; then those where only a comment does,
 * the newest first.
 */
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
  const labels = readablePageLabels(db, userId, ids);
  const result: Backlink[] = [];
  const seen = new Set<string>();
  for (const { p, content } of matched) {
    if (!labels.has(p.id)) continue;
    // A link in a synced block is listed under the page where the block lives.
    const shown = p.kind === "block" && p.parentId ? db.select().from(pages).where(eq(pages.id, p.parentId)).get() : p;
    if (!shown || shown.kind === "block" || shown.id === pageId || seen.has(shown.id) || !labels.has(shown.id)) continue;
    seen.add(shown.id);
    result.push({ ...toSummary(shown), excerpt: backlinkExcerpt(content, pageId, (id) => labels.get(id)) ?? "" });
  }
  return [...result, ...linkingInComments(db, userId, pageId, seen)];
}

/** Each page once, with the newest of its comments that the reader may see. */
function linkingInComments(db: Db, userId: string, pageId: string, listed: ReadonlySet<string>): Backlink[] {
  const found = listComments(db, { userId, linkingTo: pageId, order: "newest" }).filter((comment) => comment.pageId !== pageId && !listed.has(comment.pageId));
  if (!found.length) return [];
  const on = new Set(found.map((comment) => comment.pageId));
  const canRead = pageReader(db, userId, on);
  // Who came to an item later doesn't learn what was said there before.
  const since = new Map([...on].filter(canRead).map((id) => [id, historyStart(db, userId, id)]));
  const newest = new Map<string, (typeof found)[number]["row"]>();
  for (const { row, pageId: page } of found) {
    const start = since.get(page) ?? null;
    if (start !== null && row.createdAt.getTime() >= start && !newest.has(page)) newest.set(page, row);
  }
  const heads = new Map(
    db
      .select(pageMeta)
      .from(pages)
      .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify([...newest.keys()])})) AND ${pages.deletedAt} IS NULL`)
      .all()
      .map((page) => [page.id, page]),
  );
  const texts = commentTexts(db, userId, [...newest.values()], { fit: shortened });
  return [...newest].flatMap(([id, comment], i) => {
    const page = heads.get(id);
    return page ? [{ ...toSummary(page), excerpt: texts[i]!, comment: { threadId: comment.threadId } }] : [];
  });
}

const EXCERPT = 160;
const shortened = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > EXCERPT ? `${line.slice(0, EXCERPT - 1)}…` : line;
};
