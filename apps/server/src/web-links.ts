import { randomUUID } from "node:crypto";
import { atLeast, t, WEB_LINK_URL_MAX, WEB_LINKS_MAX, webLinkAddress, type WebLink, type WebLinks } from "@nibloft/shared";
import { and, eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { externalLinks } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { fallbackPreview, fetchLinkPreview } from "./link-preview.js";
import { assertUnlocked } from "./locks.js";
import { requirePageRole } from "./permissions.js";

/**
 * The web links of a page, in the section "Links" of an item. Only the role on this page is asked for, never one on its database:
 * somebody can have a single item of one. Nothing copies them with a page, on purpose: of two items with the same pull request
 * both would follow it. Public pages never have them.
 */

/** A title as one line: without control characters and those that turn the direction of the text. Null when nothing of it shows. */
function shownTitle(title: string): string | null {
  const line = title
    .replace(/\p{Cc}+/gu, " ")
    .replace(/[\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, "")
    .trim();
  return /[^\p{C}\p{Default_Ignorable_Code_Point}\s\u2800]/u.test(line) ? line : null;
}

const toWebLink = ({ id, url, title, name }: typeof externalLinks.$inferSelect): WebLink => ({ id, url, title: name ?? title });

/** For who may read the page: that is asked before. */
export const webLinksOf = (db: DbLike, pageId: string): WebLink[] =>
  db
    .select()
    .from(externalLinks)
    .where(eq(externalLinks.pageId, pageId))
    .orderBy(externalLinks.createdAt, sql`rowid`)
    .all()
    .map(toWebLink);

export function listWebLinks(db: DbLike, userId: string, pageId: string): WebLinks {
  const { page, role } = requirePageRole(db, userId, pageId, "viewer");
  return { links: webLinksOf(db, page.id), canEdit: atLeast(role, "editor") && !page.locked };
}

const write = <T>(db: DbLike, userId: string, pageId: string, run: (tx: DbLike, pageId: string) => T): T =>
  db.transaction(
    (tx) => {
      const { page } = requirePageRole(tx, userId, pageId, "editor");
      assertUnlocked(page);
      return run(tx, page.id);
    },
    { behavior: "immediate" },
  );

/** Added at once, without a title: `findTitle` looks for that afterwards. */
export const addWebLink = (db: DbLike, userId: string, pageId: string, url: URL): WebLink =>
  write(db, userId, pageId, (tx, pageId) => {
    // Letters that aren't ASCII are written out in it, and make it longer than what was sent.
    if (url.href.length > WEB_LINK_URL_MAX) throw new HttpError(400, "bad_url", t("link.invalid"));
    const address = webLinkAddress(url);
    const there = tx.select({ address: externalLinks.address }).from(externalLinks).where(eq(externalLinks.pageId, pageId)).all();
    if (there.some((link) => link.address === address)) throw new HttpError(409, "link_exists", t("error.webLinkExists"));
    if (there.length >= WEB_LINKS_MAX) throw new HttpError(409, "too_many_links", t("error.webLinksFull", { max: WEB_LINKS_MAX }));
    return toWebLink(tx.insert(externalLinks).values({ id: randomUUID(), pageId, url: url.href, address }).returning().get());
  });

const oneOf = (pageId: string, linkId: string) => and(eq(externalLinks.pageId, pageId), eq(externalLinks.id, linkId));

/** An empty title takes the given name away. */
export const renameWebLink = (db: DbLike, userId: string, pageId: string, linkId: string, title: string): WebLink =>
  write(db, userId, pageId, (tx, pageId) => {
    const link = tx
      .update(externalLinks)
      .set({ name: shownTitle(title) })
      .where(oneOf(pageId, linkId))
      .returning()
      .get();
    if (!link) throw notFound();
    return toWebLink(link);
  });

export const removeWebLink = (db: DbLike, userId: string, pageId: string, linkId: string) =>
  write(db, userId, pageId, (tx, pageId) => {
    if (!tx.delete(externalLinks).where(oneOf(pageId, linkId)).run().changes) throw notFound();
  });

/**
 * Reads the title of the page that a new link leads to, as the preview of a link in a text does, and with the same limits. It
 * happens once, after the link was added, and never because somebody opens the page. A site without a title leaves the
 * link as it is; a name that somebody gave it meanwhile stays.
 */
export async function findTitle(db: DbLike, linkId: string, url: URL) {
  const { title, site } = await fetchLinkPreview(url);
  // The preview has the site's name where it found nothing, after a redirection that of the site it ended on.
  const found = title !== fallbackPreview(url).title && !(title === site && URL.parse(`https://${title}`)?.hostname === title);
  db.update(externalLinks)
    .set({ title: found ? shownTitle(title) : null, checkedAt: new Date() })
    .where(eq(externalLinks.id, linkId))
    .run();
}
