import { t, type movePageInput } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { DbLike } from "./db/index.js";
import { attachments, pages } from "./db/schema.js";
import { forbidden, HttpError, notFound } from "./http.js";
import { assertMayHaveChildren } from "./page-types.js";
import { getPageMeta, pageMeta, placeAmongSiblings, type PageMeta } from "./pages.js";
import { CAN_CREATE_ROOT_PAGES, getWorkspaceRole, requirePageRole, requireWorkspaceRole } from "./permissions.js";
import { moveSubtreeToSpace, subtreeIds } from "./spaces-move.js";
import { isAccountSpace } from "./own-space.js";
import { assertNotBlock } from "./sidebar-actions.js";
import { users } from "./db/schema.js";
import { checkStorageTransfer } from "./storage-quota.js";
import { grantRestrictedTeam } from "./team-workspaces.js";

/** The user's home page: it stays in the account space. */
function isAccountPage(db: DbLike, userId: string, pageId: string) {
  const user = db.select({ home: users.homePageId }).from(users).where(eq(users.id, userId)).get();
  return pageId === user?.home;
}

type Move = z.infer<typeof movePageInput>;

export function writePageEdit(db: DbLike, id: string, userId: string, changes: Partial<typeof pages.$inferInsert>) {
  return db
    .update(pages)
    .set({ ...changes, updatedAt: new Date(), updatedBy: userId })
    .where(eq(pages.id, id))
    .returning(pageMeta)
    .get();
}

export function assertPageCover(db: DbLike, pageId: string, cover: string | null | undefined) {
  const file = cover?.match(/^\/api\/attachments\/(.+)$/)?.[1];
  if (file && db.select({ pageId: attachments.pageId }).from(attachments).where(eq(attachments.id, file)).get()?.pageId !== pageId) {
    throw new HttpError(400, "bad_cover", t("error.badCover"));
  }
}

/** Why the user may not take pages from one space to another; undefined when they may. Page roles are checked apart. */
export function spaceMoveRefusal(db: DbLike, userId: string, from: string, to: string): HttpError | undefined {
  const organises = (workspaceId: string) => {
    const role = getWorkspaceRole(db, userId, workspaceId);
    return role !== null && CAN_CREATE_ROOT_PAGES.includes(role);
  };
  // Taking a page out of a space takes it away from its members: only those who can organise the space may,
  // not someone it was only shared with. And it goes only into a space where they can add pages.
  if (!organises(from)) return new HttpError(403, "space_move_source", t("error.moveSpaceSource"));
  if (!organises(to)) return notFound();
  // Moving carries shares, links and history. Keep that operation within its current team boundary.
  if (grantRestrictedTeam(db, from) !== grantRestrictedTeam(db, to)) return forbidden();
  return undefined;
}

export function checkPageMove(db: DbLike, userId: string, page: PageMeta, input: Move) {
  assertNotBlock(page);
  if (page.kind === "row") throw new HttpError(400, "row_move", t("error.rowMove"));
  const from = page.workspaceId;
  const to = input.workspaceId ?? from;
  const crossing = to !== from;
  if (crossing && (isAccountPage(db, userId, page.id) || (!input.parentId && isAccountSpace(db, to)))) {
    throw new HttpError(400, "account_page", t("error.accountPageMove"));
  }
  if (crossing) {
    const refusal = spaceMoveRefusal(db, userId, from, to);
    if (refusal) throw refusal;
  }
  if (input.parentId) {
    const { page: parent, chain } = requirePageRole(db, userId, input.parentId, "editor");
    assertNotBlock(parent);
    if (parent.workspaceId !== to) throw notFound();
    assertMayHaveChildren(parent);
    if (parent.kind === "database") throw new HttpError(400, "database_parent", t("error.moveIntoDatabase"));
    if (chain.some((c) => c.id === page.id)) {
      throw new HttpError(400, "cycle", t("error.moveCycle"));
    }
  } else if (!crossing) {
    requireWorkspaceRole(db, userId, page.workspaceId, CAN_CREATE_ROOT_PAGES);
  }
  const ids = crossing ? subtreeIds(db, page.id) : [];
  return { userId, page, to, crossing, ids };
}

export function writePageMove(tx: DbLike, { userId, page, to, crossing, ids }: ReturnType<typeof checkPageMove>, input: Move) {
  if (crossing) {
    checkStorageTransfer(tx, ids, to, userId);
    moveSubtreeToSpace(tx, ids, to);
  }
  tx.update(pages).set({ parentId: input.parentId }).where(eq(pages.id, page.id)).run();
  const moved = getPageMeta(tx, page.id)!;
  placeAmongSiblings(tx, moved, input.index);
}
