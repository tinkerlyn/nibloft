import {
  MOBILE_COMMAND_REORDER_IDS_MAX,
  t,
  type MobileCommand,
  type MobileCommandTarget,
  type MobileDeviceCommand,
  type MobilePageCommand,
  type MobileSidebarCommand,
} from "@nibloft/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { audit } from "../../audit.js";
import type { DbLike } from "../../db/index.js";
import { effectiveWorkspaceMembers, pages, users } from "../../db/schema.js";
import { HttpError, notFound } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { isTrashed, requirePageRole } from "../../permissions.js";
import { duplicateRow } from "../../row-duplication.js";
import {
  addFavorite,
  assertTrashablePage,
  duplicatePage,
  removeFavorite,
  reorderFavorites,
  reorderSpaces,
  requireDuplicateSource,
  restorablePage,
  restorePage,
  trashPage,
  verifyRestoreFiles,
} from "../../sidebar-actions.js";
import { reservedPageId } from "../../surface-creation.js";
import { enqueueEffect } from "./effects.js";
import type { CommandContext } from "./handlers.js";
import { invalidCommand, type Actor } from "./revisions.js";

type AsyncSidebarCommand = Extract<MobileSidebarCommand | MobilePageCommand, { type: "page.duplicate" | "page.restore" | "row.duplicate" }>;
export type SidebarPreparation =
  | { type: "page.duplicate"; write: (tx: DbLike) => void; parentId: string | null; filesCopied: boolean; hasTypedRows: boolean }
  | { type: "row.duplicate"; write: (tx: DbLike) => void; filesCopied: boolean; hasTypedRows: boolean }
  | { type: "page.restore" }
  | { type: "failed"; error: unknown };

export class PrepareSidebarCommand extends Error {
  constructor(
    readonly command: AsyncSidebarCommand,
    readonly actor: Actor,
  ) {
    super("This sidebar command needs file preparation.");
  }
}

export function assertCopyId(tx: DbLike, copyId: string) {
  if (tx.select({ id: pages.id }).from(pages).where(eq(pages.id, copyId)).get() || reservedPageId(tx, copyId)) {
    throw invalidCommand(t("error.surfacePageIdUnavailable"));
  }
}

function assertNoBlocks(tx: DbLike, ids: string[]) {
  if (
    tx
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.kind, "block"), inArray(pages.id, ids)))
      .get()
  )
    throw notFound();
}

export function requireLifecyclePage(tx: DbLike, userId: string, id: string) {
  const target = requirePageRole(tx, userId, id, "full", { includeTrashed: true });
  if (target.page.kind === "block") throw notFound();
  return target;
}

export function excessSidebarReorders(commands: MobileDeviceCommand[]) {
  const excess = new Set<MobileDeviceCommand>();
  let total = 0;
  for (const command of commands) {
    if (command.type === "favorites.reorder") total += command.payload.pageIds.length;
    else if (command.type === "spaces.reorder") total += command.payload.workspaceIds.length;
    else continue;
    if (total > MOBILE_COMMAND_REORDER_IDS_MAX) excess.add(command);
  }
  return excess;
}

export async function prepareSidebarCommand(
  req: Pick<FastifyRequest, "server">,
  { command, actor }: PrepareSidebarCommand,
  commit: (preparation: SidebarPreparation) => boolean,
) {
  const { db, collab, config } = req.server;
  const { id } = command.payload;
  let committing = false;
  function finish(preparation: SidebarPreparation) {
    committing = true;
    return commit(preparation);
  }
  try {
    if (command.type === "page.restore") {
      const { page } = restorablePage(requireLifecyclePage(db, actor.userId, id));
      await verifyRestoreFiles(db, config.dataDir, page);
      finish({ type: "page.restore" });
    } else if (command.type === "row.duplicate") {
      await duplicateRow(db, collab, config.dataDir, actor.userId, command.payload.databaseId, id, {
        rootId: command.payload.copyId,
        commitCopy: (write, effects) => finish({ type: "row.duplicate", write, ...effects }),
      });
    } else {
      const page = requireDuplicateSource(db, actor.userId, id);
      if (page.kind === "block") throw notFound();
      await duplicatePage(db, collab, config.dataDir, page, actor.userId, {
        rootId: command.payload.copyId,
        beforeCommit: (tx) => assertNoBlocks(tx, [id]),
        commitCopy: (write, effects) => finish({ type: "page.duplicate", write, parentId: page.parentId, ...effects }),
      });
    }
  } catch (error) {
    if (committing || !(error instanceof HttpError) || error.statusCode >= 500) throw error;
    // Apply the usual refusal rules, after rechecking credentials, generation and grants in the write transaction.
    finish({ type: "failed", error });
  }
}

export function requireEmptyBase(base: MobileCommand["base"]) {
  if (Object.keys(base).length) throw invalidCommand("This command has no base fields.");
}

export function sidebarTarget({ now, revisions }: CommandContext, id: string, favorite?: boolean) {
  const cells = new Map<string, { clock: number; hash: string; value: boolean }>();
  if (favorite !== undefined) cells.set("favorite", { clock: now, hash: canonicalPayloadHash(favorite), value: favorite });
  return revisions.project(id, 0, now, cells).snapshot();
}

function auditLifecycle({ tx, actor, request }: CommandContext, page: { id: string; title: string }, action: "page.trashed" | "page.restored") {
  const person = request?.user ?? tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, actor.userId)).get();
  audit(tx, request ?? null, { actor: person ?? null, action, target: { type: "page", id: page.id, label: page.title } }, { atomic: true });
}

type SidebarHandlers = {
  [K in MobileSidebarCommand["type"]]: (ctx: CommandContext, command: Extract<MobileSidebarCommand, { type: K }>) => MobileCommandTarget;
};

export const sidebarHandlers: SidebarHandlers = {
  "favorite.add": (ctx, { payload, base }) => {
    requireEmptyBase(base);
    assertNoBlocks(ctx.tx, [payload.id]);
    addFavorite(ctx.tx, ctx.actor.userId, payload.id);
    return sidebarTarget(ctx, payload.id, true);
  },
  "favorite.remove": (ctx, { payload, base }) => {
    requireEmptyBase(base);
    assertNoBlocks(ctx.tx, [payload.id]);
    removeFavorite(ctx.tx, ctx.actor.userId, payload.id);
    return sidebarTarget(ctx, payload.id, false);
  },
  "favorites.reorder": (ctx, { payload, base }) => {
    requireEmptyBase(base);
    assertNoBlocks(ctx.tx, payload.pageIds);
    reorderFavorites(ctx.tx, ctx.actor.userId, payload.pageIds);
    return sidebarTarget(ctx, "favorites");
  },
  "spaces.reorder": (ctx, { payload, base }) => {
    requireEmptyBase(base);
    const visible = ctx.tx
      .selectDistinct({ id: effectiveWorkspaceMembers.workspaceId })
      .from(effectiveWorkspaceMembers)
      .innerJoin(users, eq(users.id, effectiveWorkspaceMembers.userId))
      .where(and(eq(users.id, ctx.actor.userId), ne(users.role, "guest"), inArray(effectiveWorkspaceMembers.workspaceId, payload.workspaceIds)))
      .all();
    const allowed = new Set(visible.map(({ id }) => id));
    reorderSpaces(
      ctx.tx,
      ctx.actor.userId,
      payload.workspaceIds.filter((id) => allowed.has(id)),
    );
    return sidebarTarget(ctx, "spaces");
  },
  "page.trash": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id } = command.payload;
    const base = revisions.bases(command, dependency);
    revisions.assertIdentity(tx, id, base);
    const { page, chain } = requireLifecyclePage(tx, actor.userId, id);
    revisions.compareLifecycle(tx, id, base);
    if (isTrashed(chain)) throw new HttpError(409, "target_trashed", t("error.pageTrashed"));
    assertTrashablePage(tx, actor.userId, id);
    trashPage(tx, actor.userId, id);
    auditLifecycle(ctx, page, "page.trashed");
    enqueueEffect(tx, actor, command.id, { type: "sidebar_close_pages", pageId: id });
    return revisions.frameSnapshot(tx, id, ["lifecycle"]);
  },
  "page.restore": (ctx, command) => {
    const { tx, actor, revisions, dependency, preparation } = ctx;
    const { id } = command.payload;
    const base = revisions.bases(command, dependency);
    revisions.assertIdentity(tx, id, base);
    const target = requireLifecyclePage(tx, actor.userId, id);
    revisions.compareLifecycle(tx, id, base);
    const plan = restorablePage(target);
    if (!preparation) throw new PrepareSidebarCommand(command, actor);
    if (preparation.type === "failed") throw preparation.error;
    restorePage(tx, plan);
    auditLifecycle(ctx, plan.page, "page.restored");
    return revisions.frameSnapshot(tx, id, ["lifecycle", "location"]);
  },
  "page.duplicate": ({ tx, actor, revisions, preparation }, command) => {
    const { id, copyId } = command.payload;
    requireEmptyBase(command.base);
    if (!preparation || preparation.type === "failed") {
      const source = requireDuplicateSource(tx, actor.userId, id);
      if (source.kind === "block") throw notFound();
      assertCopyId(tx, copyId);
      if (preparation) throw preparation.error;
      throw new PrepareSidebarCommand(command, actor);
    }
    assertCopyId(tx, copyId);
    if (preparation.type !== "page.duplicate") throw new Error("Missing prepared page copy.");
    preparation.write(tx);
    if (preparation.parentId || preparation.filesCopied || preparation.hasTypedRows) {
      enqueueEffect(tx, actor, command.id, {
        type: "sidebar_duplicate",
        pageId: copyId,
        parentId: preparation.parentId,
        sourceId: id,
        filesCopied: preparation.filesCopied,
        hasTypedRows: preparation.hasTypedRows,
      });
    }
    return revisions.snapshot(tx, copyId);
  },
};
