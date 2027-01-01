import { t } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import { and, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { hasLinkLine, linkChildPage, type Collab } from "./collab.js";
import type { Db, DbLike } from "./db/index.js";
import { favorites, pages, users } from "./db/schema.js";
import { assertOriginalPdfStored, getOriginalPdf } from "./file-page-assets.js";
import { fileStore } from "./files.js";
import { homePageOf } from "./home.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { assertPageTypeUnspecified } from "./page-types.js";
import { getPageMeta, listDescendants, pageMeta, placeAmongSiblings, sortPages, type PageMeta } from "./pages.js";
import { CAN_CREATE_ROOT_PAGES, isTrashed, requirePageRole, requireWorkspaceRole } from "./permissions.js";
import { requirePluginRequestDescendants } from "./plugin-policy.js";
import { assertLifecycleOfRow, roleToTrash } from "./row-rights.js";
import { copyTree, type CopyTarget } from "./templates.js";

/**
 * A synced block's content lives in a hidden page (kind "block", synced-blocks.ts) that comes and goes with the page
 * holding it. It has no sidebar life of its own: it can't be starred, trashed, restored, deleted, moved, used as a
 * parent or copied by its id, from the browser or a device. It answers as if it didn't exist.
 */
export function assertNoBlocks(db: DbLike, ids: string[]) {
  if (
    ids.length &&
    db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.kind, "block"), inArray(pages.id, ids)))
      .get()
  )
    throw notFound();
}

export function assertNotBlock(page: Pick<PageMeta, "kind">) {
  if (page.kind === "block") throw notFound();
}

/** A page whose place in the sidebar the user may change (trash, restore, delete), the trash included. */
export function requireLifecyclePage(db: DbLike, userId: string, id: string) {
  const target = requirePageRole(db, userId, id, "full", { includeTrashed: true });
  assertNotBlock(target.page);
  assertLifecycleOfRow(db, userId, target.page);
  return target;
}

/** The same for the way to the trash alone, which an editor of a row may send it. One that is there already is for those who can restore it. */
export function requireLifecycleToTrash(db: DbLike, userId: string, id: string) {
  const target = requirePageRole(db, userId, id, roleToTrash(getPageMeta(db, id)), { includeTrashed: true });
  if (isTrashed(target.chain)) return requireLifecyclePage(db, userId, id);
  assertNotBlock(target.page);
  assertLifecycleOfRow(db, userId, target.page);
  return target;
}

export function addFavorite(db: DbLike, userId: string, pageId: string) {
  assertNotBlock(requirePageRole(db, userId, pageId, "viewer").page);
  const last =
    db
      .select({ n: max(favorites.position) })
      .from(favorites)
      .where(eq(favorites.userId, userId))
      .get()?.n ?? -1;
  db.insert(favorites)
    .values({ userId, pageId, position: last + 1 })
    .onConflictDoNothing()
    .run();
}

export function removeFavorite(db: DbLike, userId: string, pageId: string) {
  assertNoBlocks(db, [pageId]);
  db.delete(favorites)
    .where(and(eq(favorites.userId, userId), eq(favorites.pageId, pageId)))
    .run();
}

export function reorderFavorites(db: DbLike, userId: string, pageIds: string[]) {
  assertNoBlocks(db, pageIds);
  pageIds.forEach((pageId, position) =>
    db
      .update(favorites)
      .set({ position })
      .where(and(eq(favorites.userId, userId), eq(favorites.pageId, pageId)))
      .run(),
  );
}

export function reorderSpaces(db: DbLike, userId: string, workspaceIds: string[]) {
  db.update(users)
    .set({ spaceOrder: [...new Set(workspaceIds)] })
    .where(eq(users.id, userId))
    .run();
}

export function requireTrashablePage(db: DbLike, userId: string, id: string) {
  const { page } = requirePageRole(db, userId, id, roleToTrash(getPageMeta(db, id)));
  assertNotBlock(page);
  assertLifecycleOfRow(db, userId, page);
  assertTrashablePage(db, userId, id);
  return page;
}

export function assertTrashablePage(db: DbLike, userId: string, id: string) {
  if (homePageOf(db, userId) === id) throw new HttpError(400, "home_page", t("error.homePage"));
}

export function trashPage(db: DbLike, userId: string, id: string) {
  requirePluginRequestDescendants(db, id);
  writeLifecycle(db, id, { deletedAt: new Date(), deletedBy: userId });
}

export function deleteTrashedPage(db: DbLike, page: PageMeta) {
  if (!page.deletedAt) throw new HttpError(400, "not_trashed", t("error.trashFirst"));
  const ids = [page.id, ...listDescendants(db, page.id, { includeTrashed: true }).map((p) => p.id)];
  db.delete(pages).where(inArray(pages.id, ids)).run();
  return ids;
}

export function requireRestorablePage(db: DbLike, userId: string, id: string) {
  return restorablePage(requireLifecyclePage(db, userId, id));
}

export function restorablePage({ page, chain }: ReturnType<typeof requirePageRole>) {
  if (!page.deletedAt) throw new HttpError(400, "not_trashed", t("error.notInTrash"));
  const parentTrashed = isTrashed(chain.slice(1));
  if (page.kind === "row" && (parentTrashed || chain[1]?.kind !== "database")) {
    throw new HttpError(409, "row_database_unavailable", t("error.rowDatabaseUnavailable"));
  }
  return { page, parentTrashed };
}

export async function verifyRestoreFiles(db: DbLike, dataDir: string, page: PageMeta) {
  const originals = [page, ...listDescendants(db, page.id)].filter((descendant) => descendant.pageType === "file").map((file) => getOriginalPdf(db, file.id));
  const store = fileStore(dataDir);
  for (const pdf of originals) await assertOriginalPdfStored(store, pdf);
}

export function restorePage(db: DbLike, { page, parentTrashed }: ReturnType<typeof requireRestorablePage>) {
  writeLifecycle(db, page.id, { deletedAt: null, deletedBy: null, ...(parentTrashed ? { parentId: null } : {}) });
  if (parentTrashed) placeAmongSiblings(db, getPageMeta(db, page.id)!, undefined);
  // It keeps its number. One added to its database meanwhile left it out.
  if (page.kind === "row") settleKeys(db, page.parentId!, [page.id]);
}

function writeLifecycle(db: DbLike, id: string, changes: Pick<typeof pages.$inferInsert, "deletedAt" | "deletedBy" | "parentId">) {
  const where = eq(pages.id, id);
  const previous = db.select({ clock: pages.fieldClock }).from(pages).where(where).get()?.clock?.deletedAt ?? 0;
  db.update(pages).set(changes).where(where).run();
  // The sync trigger records wall time. A trash/restore pair can happen in the same millisecond.
  const clock = sql`coalesce(json_extract(${pages.fieldClock}, '$.deletedAt'), 0)`;
  db.update(pages)
    .set({ fieldClock: sql`json_set(coalesce(${pages.fieldClock}, '{}'), '$.deletedAt', ${previous + 1})` })
    .where(and(where, sql`${clock} <= ${previous}`))
    .run();
}

export function requireDuplicateSource(db: DbLike, userId: string, id: string, body?: unknown) {
  const { page } = requirePageRole(db, userId, id, "viewer");
  assertNotBlock(page);
  assertPageTypeUnspecified(body);
  assertDuplicateKind(db, userId, page);
  if (page.parentId) requirePageRole(db, userId, page.parentId, "editor");
  else requireWorkspaceRole(db, userId, page.workspaceId, CAN_CREATE_ROOT_PAGES);
  return page;
}

function assertDuplicateKind(db: DbLike, userId: string, page: PageMeta) {
  assertNotBlock(page);
  if (page.kind === "row" || page.id === homePageOf(db, userId)) throw new HttpError(400, "not_a_page", t("error.notAPage"));
}

export function duplicatePage(
  db: Db,
  collab: Collab,
  dataDir: string,
  change: ChangeContext,
  page: PageMeta,
  userId: string,
  options: Pick<CopyTarget, "rootId" | "commitCopy" | "onFilesCopied" | "beforeCommit"> = {},
) {
  return copyTree(db, collab, dataDir, page.id, {
    ...options,
    change,
    workspaceId: page.workspaceId,
    parentId: page.parentId,
    position: page.position + 1,
    userId,
    template: page.template,
    title: page.title ? t("page.copyTitle", { title: page.title }) : "",
    beforeCommit(tx) {
      // copyTree checks the live source and destination grants for every copy.
      const current = getPageMeta(tx, page.id);
      if (!current) throw notFound();
      assertDuplicateKind(tx, userId, current);
      options.beforeCommit?.(tx);
    },
    onCreate(tx, id) {
      const siblings = sortPages(
        tx
          .select(pageMeta)
          .from(pages)
          .where(
            and(eq(pages.workspaceId, page.workspaceId), page.parentId ? eq(pages.parentId, page.parentId) : isNull(pages.parentId), isNull(pages.deletedAt)),
          )
          .all(),
      ).filter((sibling) => sibling.id !== id);
      placeAmongSiblings(tx, getPageMeta(tx, id)!, siblings.findIndex((sibling) => sibling.id === page.id) + 1);
    },
  });
}

export async function linkDuplicate(db: Db, collab: Collab, parentId: string, sourceId: string, copyId: string) {
  const copy = getPageMeta(db, copyId);
  if (copy?.parentId === parentId && hasLinkLine(collab, db, parentId, sourceId) && !hasLinkLine(collab, db, parentId, copyId)) {
    await linkChildPage(collab, db, parentId, copy.id);
  }
}
