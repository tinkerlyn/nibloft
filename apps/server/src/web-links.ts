import { randomUUID } from "node:crypto";
import { atLeast, t, WEB_LINK_URL_MAX, WEB_LINKS_MAX, webLinkAddress, type WebLink, type WebLinks } from "@nibloft/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { externalLinks, pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { fallbackPreview, fetchLinkPreview } from "./link-preview.js";
import { shownTitle, type LinkProviders } from "./link-providers.js";
import { assertUnlocked } from "./locks.js";
import { getWorkspaceRole, requirePageRole } from "./permissions.js";

/**
 * The web links of a page, in the section "Links" of an item. Only the role on this page is asked for, never one on its database:
 * somebody can have a single item of one. Nothing copies them with a page, on purpose: of two items with the same pull request
 * both would follow it. Public pages never have them.
 */

/** For who may read the page: that is asked before. */
export const webLinksOf = (db: DbLike, providers: LinkProviders, pageId: string): WebLink[] =>
  providers.shown(
    db,
    () => db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get()!.workspaceId,
    db
      .select()
      .from(externalLinks)
      .where(eq(externalLinks.pageId, pageId))
      .orderBy(externalLinks.createdAt, sql`rowid`)
      .all(),
  );

export function listWebLinks(db: DbLike, providers: LinkProviders, userId: string, pageId: string): WebLinks {
  const { page, role } = requirePageRole(db, userId, pageId, "viewer");
  return { links: webLinksOf(db, providers, page.id), canEdit: atLeast(role, "editor") && !page.locked };
}

const write = <T>(db: DbLike, userId: string, pageId: string, run: (tx: DbLike, page: { id: string; workspaceId: string }) => T): T =>
  db.transaction(
    (tx) => {
      const { page } = requirePageRole(tx, userId, pageId, "editor");
      assertUnlocked(page);
      return run(tx, page);
    },
    { behavior: "immediate" },
  );

/** Added at once, without a title: its `provider` is asked for that afterwards, and without one `findTitle` looks for it. */
export const addWebLink = (
  db: DbLike,
  providers: LinkProviders,
  userId: string,
  pageId: string,
  url: URL,
  /** The id that a device gave the link, so that it can name it before it has the answer. */
  id: string = randomUUID(),
): { link: WebLink; provider: string | null } =>
  write(db, userId, pageId, (tx, { id: pageId, workspaceId }) => {
    // Letters that aren't ASCII are written out in it, and make it longer than what was sent.
    if (url.href.length > WEB_LINK_URL_MAX) throw new HttpError(400, "bad_url", t("link.invalid"));
    const address = webLinkAddress(url);
    const byMember = getWorkspaceRole(tx, userId, workspaceId) !== null;
    const known = providers.recognise(tx, workspaceId, url.href, byMember);
    const there = tx.select().from(externalLinks).where(eq(externalLinks.pageId, pageId)).all();
    /** The same thing at its provider, in another spelling. */
    const same = (link: (typeof there)[number]) => known !== null && link.provider === known.provider && link.reference === known.reference;
    if (there.some((link) => link.address === address || same(link))) throw new HttpError(409, "link_exists", t("error.webLinkExists"));
    if (there.length >= WEB_LINKS_MAX) throw new HttpError(409, "too_many_links", t("error.webLinksFull", { max: WEB_LINKS_MAX }));
    if (tx.select({ id: externalLinks.id }).from(externalLinks).where(eq(externalLinks.id, id)).get())
      throw new HttpError(409, "id_reused", t("error.surfacePageIdUnavailable"));
    // Before others that wait for the provider, but those that have waited for an hour: who adds many doesn't hold them up for ever.
    const asked = known && { ...known, refreshAt: new Date(Date.now() - 60 * 60 * 1000) };
    const link = tx
      .insert(externalLinks)
      .values({ id, pageId, url: url.href, address, byMember, ...asked })
      .returning()
      .get();
    return { link: providers.shown(tx, () => workspaceId, [link])[0]!, provider: known?.provider ?? null };
  });

/**
 * A link that a provider of this server makes by itself, in the name of a member: with their rights on the page, and only while it knows the address. A plain link
 * to it that is there already, such as a guest's, becomes that one. Fails as `addWebLink` does.
 */
export const addKnownLink = (db: DbLike, providers: LinkProviders, userId: string, pageId: string, url: URL) =>
  write(db, userId, pageId, (tx, page) => {
    const known = getWorkspaceRole(tx, userId, page.workspaceId) !== null && providers.recognise(tx, page.workspaceId, url.href, true);
    if (!known) throw notFound();
    const plain = and(eq(externalLinks.pageId, page.id), eq(externalLinks.address, webLinkAddress(url)), isNull(externalLinks.provider));
    const isTaken = tx
      .update(externalLinks)
      .set({ ...known, byMember: true, refreshAt: new Date() })
      .where(plain)
      .run().changes;
    if (!isTaken) addWebLink(tx, providers, userId, page.id, url);
  });

const oneOf = (pageId: string, linkId: string) => and(eq(externalLinks.pageId, pageId), eq(externalLinks.id, linkId));

/** An empty title takes the given name away. */
export const renameWebLink = (db: DbLike, providers: LinkProviders, userId: string, pageId: string, linkId: string, title: string): WebLink =>
  write(db, userId, pageId, (tx, { id: pageId, workspaceId }) => {
    const link = tx
      .update(externalLinks)
      .set({ name: shownTitle(title) })
      .where(oneOf(pageId, linkId))
      .returning()
      .get();
    if (!link) throw notFound();
    return providers.shown(tx, () => workspaceId, [link])[0]!;
  });

/** `mayBeGone`: a link that isn't there is no refusal, as for a device whose removal arrives after somebody else's. */
export const removeWebLink = (db: DbLike, userId: string, pageId: string, linkId: string, { mayBeGone = false } = {}) =>
  write(db, userId, pageId, (tx, { id: pageId }) => {
    if (!tx.delete(externalLinks).where(oneOf(pageId, linkId)).run().changes && !mayBeGone) throw notFound();
  });

/**
 * Reads the title of the page that a new link leads to, as the preview of a link in a text does, and with the same limits. It
 * happens once, after the link was added, and never because somebody opens the page. A site without a title leaves the
 * link as it is; a name that somebody gave it meanwhile stays, and so does what a provider said that knows it by now.
 */
export async function findTitle(db: DbLike, linkId: string, url: URL) {
  const { title, site } = await fetchLinkPreview(url);
  // The preview has the site's name where it found nothing, after a redirection that of the site it ended on.
  const found = title !== fallbackPreview(url).title && !(title === site && URL.parse(`https://${title}`)?.hostname === title);
  db.update(externalLinks)
    .set({ title: found ? shownTitle(title) : null, checkedAt: new Date() })
    .where(and(eq(externalLinks.id, linkId), isNull(externalLinks.provider)))
    .run();
}
