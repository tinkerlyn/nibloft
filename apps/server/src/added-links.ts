import { atLeast, PAGE_LINKS_MAX, resolvePageType, t, type PageLinkEntry, type PageLinks } from "@nibloft/shared";
import { and, eq, or, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { pageLinks, pages } from "./db/schema.js";
import { homePageOf } from "./home.js";
import { HttpError, notFound } from "./http.js";
import { itemMarks } from "./item-links.js";
import { assertUnlocked } from "./locks.js";
import { pageMeta, type PageMeta } from "./pages.js";
import { pageReader, requirePageRole } from "./permissions.js";

/**
 * The pages that somebody added to the section "Links" of a page. Both ends are asked for the role of whoever reads or writes:
 * of a page they can't read there is no title, no id and no number, in no answer. Nothing copies these links with a page, and
 * public pages never have them.
 */

/** An item or an ordinary page can have them. A template would have them on no copy of it, and Home has no section for them. */
const canHold = (db: DbLike, userId: string, page: PageMeta) =>
  (page.kind === "row" || page.kind === "page") && !page.template && homePageOf(db, userId) !== page.id;

/** What these ids are shown as, to somebody who can read them. Those they can't, and those in the trash, are not in it. */
function entries(db: DbLike, userId: string, ids: string[]): ReadonlyMap<string, PageLinkEntry> {
  const readable = ids.filter(pageReader(db, userId, ids));
  if (!readable.length) return new Map();
  const marks = itemMarks(db, userId, readable);
  const found = db
    .select(pageMeta)
    .from(pages)
    .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(readable)}))`)
    .all();
  return new Map(
    found.map(({ id, title, icon, kind, pageType }) => {
      const item = marks[id];
      return [id, { id, title, icon, kind, pageType: resolvePageType(kind, pageType), ...(item && { item }) }];
    }),
  );
}

const oldestFirst = [pageLinks.createdAt, sql`rowid`] as const;
const targetsOf = (db: DbLike, pageId: string) =>
  db
    .select({ id: pageLinks.targetId })
    .from(pageLinks)
    .where(eq(pageLinks.pageId, pageId))
    .orderBy(...oldestFirst)
    .all()
    .map(({ id }) => id);

export function listPageLinks(db: DbLike, userId: string, pageId: string): PageLinks {
  const { page, role } = requirePageRole(db, userId, pageId, "viewer");
  const linked = targetsOf(db, page.id);
  const from = db
    .select({ id: pageLinks.pageId })
    .from(pageLinks)
    .where(eq(pageLinks.targetId, page.id))
    .orderBy(...oldestFirst)
    .all()
    .map(({ id }) => id);
  const shown = entries(db, userId, [...linked, ...from]);
  const listed = (ids: string[]) => ids.flatMap((id) => shown.get(id) ?? []);
  return { links: listed(linked), linkedFrom: listed(from), canEdit: atLeast(role, "editor") && !page.locked && canHold(db, userId, page) };
}

const write = <T>(db: DbLike, userId: string, pageId: string, run: (tx: DbLike, page: PageMeta) => T): T =>
  db.transaction(
    (tx) => {
      const { page } = requirePageRole(tx, userId, pageId, "editor");
      assertUnlocked(page);
      return run(tx, page);
    },
    { behavior: "immediate" },
  );

export const addPageLink = (db: DbLike, userId: string, pageId: string, targetId: string): PageLinkEntry =>
  write(db, userId, pageId, (tx, page) => {
    // First of all: whatever is said below of the other page, its reader may know.
    const { page: target } = requirePageRole(tx, userId, targetId, "viewer");
    if (target.id === page.id) throw new HttpError(400, "page_link_self", t("error.pageLinkSelf"));
    // Neither Home nor a synced block shows which pages link to it.
    if (!canHold(tx, userId, page) || target.kind === "block" || homePageOf(tx, userId) === target.id)
      throw new HttpError(400, "page_link_kind", t("error.pageLinkKind"));
    const between = (from: string, to: string) => and(eq(pageLinks.pageId, from), eq(pageLinks.targetId, to));
    // Either way round: both pages show it already.
    if (
      tx
        .select()
        .from(pageLinks)
        .where(or(between(page.id, target.id), between(target.id, page.id)))
        .get()
    )
      throw new HttpError(409, "link_exists", t("error.pageLinkExists"));
    // Only what this person can read counts, or the refusal would tell of the others.
    const held = targetsOf(tx, page.id);
    if (held.length >= PAGE_LINKS_MAX && held.filter(pageReader(tx, userId, held)).length >= PAGE_LINKS_MAX)
      throw new HttpError(409, "too_many_links", t("error.pageLinksFull", { max: PAGE_LINKS_MAX }));
    tx.insert(pageLinks).values({ pageId: page.id, targetId: target.id, createdBy: userId }).run();
    return entries(tx, userId, [target.id]).get(target.id)!;
  });

/** `mayBeGone`: a link that isn't there is no refusal, as for a device whose removal arrives after somebody else's. */
export const removePageLink = (db: DbLike, userId: string, pageId: string, targetId: string, { mayBeGone = false } = {}) =>
  write(db, userId, pageId, (tx, page) => {
    // A link to a page that they can't read is to them as if it weren't there.
    requirePageRole(tx, userId, targetId, "viewer");
    const removed = tx
      .delete(pageLinks)
      .where(and(eq(pageLinks.pageId, page.id), eq(pageLinks.targetId, targetId)))
      .run().changes;
    if (!removed && !mayBeGone) throw notFound();
  });
