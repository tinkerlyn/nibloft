import {
  BUILTIN_TEMPLATES,
  GALLERY_BLUEPRINT_VERSION,
  type MobileCommandOutcome,
  type MobileCommandTarget,
  type MobileDeviceCommand,
  type MobileGalleryCommand,
  type MobilePageCommand,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { audit } from "../../audit.js";
import { rowSnapshot } from "../../automations.js";
import { writeInitialContent } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { deviceFileCellUpload, checkDeviceFileCell } from "../assets/file-cell.js";
import { users, workspaces } from "../../db/schema.js";
import { insertBuiltin, requireGalleryParent } from "../../gallery.js";
import { builtinTemplate } from "../../gallery-builtins.js";
import { notFound } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { assertPageCover, writePageEdit } from "../../page-editing.js";
import { reservedPageId } from "../../page-ids.js";
import { getPageMeta } from "../../pages.js";
import { CAN_CREATE_ROOT_PAGES, databaseAccess, requirePageRole, requireWorkspaceRole } from "../../permissions.js";
import { requireRow } from "../../row-creation.js";
import { requireRowDuplicate } from "../../row-duplication.js";
import { rowLeft } from "../../row-rights.js";
import { deleteTrashedPage, requireLifecyclePage } from "../../sidebar-actions.js";
import { definitionEdited } from "../parity/actions/definitions.js";
import { enqueueEffect, enqueueRowEffect } from "./effects.js";
import { recordDatabaseReceipt } from "./database-receipts.js";
import type { CommandContext } from "./handlers.js";
import { createRevisions, type Actor } from "./revisions.js";
import { assertCopyId, PrepareSidebarCommand, requireEmptyBase, sidebarTarget } from "./sidebar.js";

type PageCommand = MobilePageCommand | MobileGalleryCommand;
type PageHandlers = {
  [K in PageCommand["type"]]: (ctx: CommandContext, command: Extract<PageCommand, { type: K }>) => MobileCommandTarget;
};

function requireGalleryAccess(tx: DbLike, userId: string, workspaceId: string) {
  const user = tx.select({ role: users.role, disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
  if (!user || user.disabled || (user.role !== "member" && user.role !== "admin")) throw notFound();
  const space = tx.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, workspaceId)).get();
  if (space?.kind !== "shared") throw notFound();
}

function editPageField(ctx: CommandContext, command: Extract<MobilePageCommand, { type: "page.setIcon" | "page.setCover" }>, field: "icon" | "cover") {
  const { tx, revisions, dependency } = ctx;
  const { id } = command.payload;
  const base = revisions.bases(command, dependency);
  const page = revisions.currentPage(tx, id, "editor", base);
  assertUnlocked(page);
  revisions.comparePageField(tx, id, base, field);
  return page;
}

export const pageHandlers: PageHandlers = {
  "gallery.create": ({ tx, actor, revisions }, { id: commandId, base, payload }) => {
    const { id, workspaceId, parentId, templateId, locale, anchorDate, blueprintVersion } = payload;
    const { userId } = actor;
    requireEmptyBase(base);
    requireGalleryAccess(tx, userId, workspaceId);
    requireWorkspaceRole(tx, userId, workspaceId, CAN_CREATE_ROOT_PAGES);
    if (parentId) requireGalleryParent(tx, userId, workspaceId, parentId);
    const key = BUILTIN_TEMPLATES.find((name) => `builtin:${name}` === templateId);
    if (!key || blueprintVersion !== GALLERY_BLUEPRINT_VERSION) throw definitionEdited();
    assertCopyId(tx, id);
    insertBuiltin(tx, builtinTemplate(key, locale, anchorDate), { workspaceId, userId, newRootId: id, parentId }, writeInitialContent);
    if (parentId) enqueueEffect(tx, actor, commandId, { type: "relocate_link", pageId: id, previousParent: null, parentId, closePages: false });
    return revisions.frameSnapshot(tx, id, []);
  },
  "page.deletePermanently": (ctx, command) => {
    const { tx, actor, revisions, dependency, request } = ctx;
    const { id } = command.payload;
    const base = revisions.bases(command, dependency);
    revisions.assertIdentity(tx, id, base);
    const { page } = requireLifecyclePage(tx, actor.userId, id);
    revisions.compareLifecycle(tx, id, base);
    const ids = deleteTrashedPage(tx, page);
    audit(
      tx,
      request ?? null,
      {
        actor: request?.mobilePrincipal?.user,
        action: "page.deleted",
        target: { type: "page", id, label: page.title },
        details: { pages: ids.length },
      },
      { atomic: true },
    );
    enqueueEffect(tx, actor, command.id, { type: "page_deleted", pageIds: ids });
    return sidebarTarget(ctx, id);
  },
  "page.setIcon": (ctx, command) => {
    const { tx, actor, revisions } = ctx;
    const { id, icon } = command.payload;
    editPageField(ctx, command, "icon");
    writePageEdit(tx, id, actor.userId, { icon });
    return revisions.frameSnapshot(tx, id, ["icon"]);
  },
  "page.setCover": (ctx, command) => {
    const { tx, actor, revisions } = ctx;
    const { id, cover, coverPosition, coverCredit } = command.payload;
    const current = editPageField(ctx, command, "cover");
    assertPageCover(tx, id, cover);
    const page = writePageEdit(tx, id, actor.userId, { cover, coverPosition, coverCredit: cover !== undefined ? (coverCredit ?? null) : undefined });
    if (cover !== undefined && current.cover !== page.cover && current.cover?.startsWith("/api/attachments/")) {
      enqueueEffect(tx, actor, command.id, { type: "cover_replaced", pageId: id, previous: current.cover });
    }
    return revisions.frameSnapshot(tx, id, ["cover"]);
  },
  "row.duplicate": (ctx, command) => {
    const { tx, actor, revisions, preparation } = ctx;
    const { id, databaseId, copyId } = command.payload;
    requireEmptyBase(command.base);
    requireRowDuplicate(tx, actor.userId, databaseId, id);
    assertCopyId(tx, copyId);
    if (!preparation) throw new PrepareSidebarCommand(command, actor);
    if (preparation.type === "failed") throw preparation.error;
    if (preparation.type !== "row.duplicate") throw new Error("Missing prepared row copy.");
    preparation.write(tx);
    const after = rowSnapshot(tx, databaseId, copyId);
    if (after) enqueueRowEffect(tx, actor, command.id, { databaseId, rowId: copyId, before: null, after }, preparation.hasTypedRows);
    if (preparation.filesCopied) enqueueEffect(tx, actor, command.id, { type: "row_copy_files" });
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    // The database stream supplies the authorized projection, including masked relation values.
    return revisions.frameSnapshot(tx, copyId, []);
  },
};

export function replayPageCommand(
  tx: DbLike,
  actor: Actor,
  command: MobileDeviceCommand,
  outcome: Extract<MobileCommandOutcome, { outcome: "applied" | "conflicted" }>,
  secret: string,
) {
  if (command.type === "row.setCells" && command.payload.fileUploadId) {
    const { id, databaseId, fileUploadId } = command.payload;
    const upload = deviceFileCellUpload(tx, actor, fileUploadId);
    if (!upload || upload.rowId !== id) throw notFound();
    checkDeviceFileCell(tx, actor.userId, { kind: "fileCell", databaseId, rowId: id, propertyId: upload.propertyId, workspaceId: upload.workspaceId });
  }
  const target = outcome.outcome === "applied" ? outcome.target : outcome.current;
  const row = getPageMeta(tx, target.id);
  if (row?.kind === "row" && row.parentId && rowLeft(tx, actor.userId, row.id)) {
    // A row that left the part of its database that they read: that the command was applied stays true, and no value is told again.
    if (outcome.outcome === "conflicted" || databaseAccess(tx, actor.userId, row.parentId)?.kind !== "part") throw notFound();
    return { ...outcome, target: { ...target, fields: {} } };
  }
  if (command.type === "gallery.create" && outcome.outcome === "applied") {
    const { page } = requirePageRole(tx, actor.userId, outcome.target.id, "viewer");
    requireGalleryAccess(tx, actor.userId, page.workspaceId);
    if (page.kind !== "page" || page.template) throw notFound();
    createRevisions(actor, secret).assertTargetIdentity(tx, outcome.target);
    return outcome;
  }
  if (
    outcome.outcome === "applied" &&
    (command.type === "page.create" ||
      command.type === "row.create" ||
      command.type === "page.duplicate" ||
      command.type === "row.duplicate" ||
      command.type === "inbox.capture") &&
    reservedPageId(tx, outcome.target.id)
  ) {
    // Keep the original acknowledgment and proof without returning the deleted page's field values.
    return { ...outcome, target: { ...outcome.target, fields: {} } };
  }
  if (command.type === "row.duplicate" && outcome.outcome === "applied") {
    createRevisions(actor, secret).assertTargetIdentity(tx, outcome.target);
    requireRow(tx, actor.userId, command.payload.databaseId, outcome.target.id, "viewer");
  } else if (command.type === "page.setIcon" || command.type === "page.setCover") {
    const target = outcome.outcome === "applied" ? outcome.target : outcome.current;
    const base = Object.fromEntries(Object.entries(target.fields).map(([field, state]) => [field, state.revision]));
    createRevisions(actor, secret).currentPage(tx, target.id, "viewer", base);
  } else if (command.type === "page.deletePermanently" && outcome.outcome === "conflicted") {
    const { id } = command.payload;
    createRevisions(actor, secret).assertTargetIdentity(tx, outcome.current);
    requireLifecyclePage(tx, actor.userId, id);
  }
  return outcome;
}
