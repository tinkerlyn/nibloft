import {
  isLinkChange,
  t,
  type MobileCaptureResult,
  type MobileActionCommand,
  type MobileActionResult,
  type MobileCommand,
  type MobileDeviceCommand,
  type MobilePageCommand,
  type MobileGalleryCommand,
  type MobileLinkCommand,
  type MobileManyRowsResult,
  type MobileDatabaseCommand,
  type MobileCommandOutcome,
  type MobileCommandTarget,
  type MobileStructuredCommand,
  type MobileSidebarCommand,
  placeOf,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { rowSnapshot } from "../../automations.js";
import { commandChange } from "../../change-context.js";
import { recordChanges } from "../../row-changes.js";
import { InvalidDatabaseCell } from "../../databases.js";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { publishFileCellUpload } from "../../file-cell-uploads.js";
import { deviceFileCellUpload, checkDeviceFileCell } from "../assets/file-cell.js";
import { checkWorkspaceStorageCapacity } from "../../storage-quota.js";
import { assertUnlocked } from "../../locks.js";
import { assertJsonPageType, insertPage, requireNewPageDestination } from "../../page-creation.js";
import { checkPageMove, writePageEdit, writePageMove } from "../../page-editing.js";
import { initJsonBody } from "../../page-types.js";
import { checkPlace, insertRow, prepareRow, prepareRowEdit, requireRow, writeRowEdit } from "../../row-creation.js";
import { placeRow } from "../../row-order.js";
import { plannedRowValues } from "../../standard-row-creation.js";
import { getChain, isTrashed, roleFromChain } from "../../permissions.js";
import { reservedPageId } from "../../page-ids.js";
import { makesRowsInPart } from "../../row-rights.js";
import { databaseHandlers, retypedCellBases } from "./database.js";
import { recordDatabaseReceipt } from "./database-receipts.js";
import { enqueueEffect, enqueueRowEffect } from "./effects.js";
import { onlineOnly } from "../parity/actions/definitions.js";
import { preferenceCommands } from "../parity/account-admin/preferences.js";
import { CommandAlreadyCreated, createRevisions, invalidCommand, InvalidCommandCell, type Actor } from "./revisions.js";
import { sidebarHandlers, type SidebarPreparation } from "./sidebar.js";
import { applyCapture } from "./capture.js";
import { applyManyRows, type ManyRowsPreparation } from "./many-rows.js";
import { preparedTemplate, writeTemplateRow, type RowPreparation } from "./row-template.js";
import { resolveRelationBases, type signedRelationBases, trackRelationBases } from "./relation-bases.js";
import { linkHandlers } from "./links.js";
import { pageHandlers } from "./page-commands.js";

type Applied = Extract<MobileCommandOutcome, { outcome: "applied" }>;
export type CommandContext = {
  tx: DbLike;
  actor: Actor;
  now: number;
  payloadHash: string;
  revisions: ReturnType<typeof createRevisions>;
  signedBases?: ReturnType<typeof signedRelationBases>;
  dependency: (id: string) => Applied | undefined;
  request?: FastifyRequest;
  preparation?: SidebarPreparation;
  rowPreparation?: RowPreparation;
  manyRows?: ManyRowsPreparation;
  /** What the device says was written on its new rows since they were made, by row (`newRows` of the batch). */
  written?: ReadonlyMap<string, readonly string[]>;
};
type CoreCommand = MobileStructuredCommand | MobileSidebarCommand | MobileDatabaseCommand | MobilePageCommand | MobileGalleryCommand | MobileLinkCommand;
type Handlers = { [K in CoreCommand["type"]]: (ctx: CommandContext, command: Extract<CoreCommand, { type: K }>) => MobileCommandTarget };
export type CommandApplication = { target: MobileCommandTarget; action?: MobileActionResult; capture?: MobileCaptureResult; rows?: MobileManyRowsResult };
export type ActionHandler = (ctx: CommandContext, command: MobileActionCommand) => CommandApplication;

function assertAvailable({ tx, actor, revisions }: CommandContext, id: string, base: MobileCommand["base"], kind: "page" | "row") {
  if (Object.keys(base).length) throw invalidCommand("A creation has no base fields.");
  const found = tx.select({ kind: pages.kind, createdBy: pages.createdBy, template: pages.template }).from(pages).where(eq(pages.id, id)).get();
  if (found?.kind === kind && found.createdBy === actor.userId && !found.template) {
    const chain = getChain(tx, id);
    if (!isTrashed(chain) && roleFromChain(tx, actor.userId, chain)) throw new CommandAlreadyCreated(revisions.snapshot(tx, id));
  }
  if (found || reservedPageId(tx, id)) throw invalidCommand(t("error.surfacePageIdUnavailable"));
}

function initialSheet(payload: { id: string; pageType?: string; initialSheetId?: string }) {
  if (payload.initialSheetId !== undefined && (payload.pageType !== "notebook" || payload.initialSheetId !== payload.id)) {
    throw invalidCommand(t("error.surfacePageIdUnavailable"));
  }
  return payload.initialSheetId;
}

/** The database that a row is made in: as an editor of it, or of one of its projects, which has `prepareRow` ask for it. */
function currentDatabase({ tx, actor, revisions }: CommandContext, id: string) {
  if (!makesRowsInPart(tx, actor.userId, id)) revisions.currentPage(tx, id, "editor");
}

function requireOnline(): never {
  throw onlineOnly();
}

const handlers: Handlers = {
  "history.restore": requireOnline,
  "content.import": requireOnline,
  "content.export": requireOnline,
  ...preferenceCommands,
  ...sidebarHandlers,
  ...databaseHandlers,
  ...pageHandlers,
  ...linkHandlers,
  "page.create": (ctx, { id, payload, base }) => {
    const { tx, actor, revisions } = ctx;
    assertAvailable(ctx, payload.id, base, "page");
    if (payload.parentId) revisions.currentPage(tx, payload.parentId, "editor");
    requireNewPageDestination(tx, actor.userId, payload);
    assertJsonPageType(tx, payload.pageType);
    const page = insertPage(tx, payload.id, actor.userId, payload, initialSheet(payload));
    if (page.parentId && payload.linkInParent) {
      enqueueEffect(tx, actor, id, { type: "relocate_link", pageId: page.id, previousParent: null, parentId: page.parentId, closePages: false });
    }
    return revisions.snapshot(tx, page.id);
  },
  "page.rename": ({ tx, actor, revisions, dependency }, command) => {
    const { id, title } = command.payload;
    const base = revisions.bases(command, dependency);
    const page = revisions.currentPage(tx, id, "editor", base);
    assertUnlocked(page);
    const stamp = revisions.compare(tx, command, base, ["title"]);
    const before = page.kind === "row" && page.parentId ? rowSnapshot(tx, page.parentId, id) : null;
    writePageEdit(tx, id, actor.userId, { title });
    stamp();
    if (before && page.parentId) {
      const after = rowSnapshot(tx, page.parentId, id);
      if (after) enqueueRowEffect(tx, actor, command.id, { databaseId: page.parentId, rowId: id, before, after });
    }
    return revisions.snapshot(tx, id);
  },
  "page.move": ({ tx, actor, revisions, dependency }, command) => {
    const { id, parentId } = command.payload;
    const base = revisions.bases(command, dependency);
    const page = revisions.currentPage(tx, id, "full", base);
    if (parentId) revisions.currentPage(tx, parentId, "editor");
    const plan = checkPageMove(tx, actor.userId, page, command.payload);
    const stamp = revisions.compare(tx, command, base, ["location"]);
    writePageMove(tx, plan, command.payload);
    stamp();
    if (plan.crossing || parentId !== page.parentId) {
      enqueueEffect(tx, actor, command.id, {
        type: "relocate_link",
        pageId: id,
        previousParent: page.parentId,
        parentId,
        closePages: true,
      });
    }
    return revisions.snapshot(tx, id);
  },
  "row.create": (ctx, command) => {
    const { tx, actor, revisions } = ctx;
    const { payload, base } = command;
    assertAvailable(ctx, payload.id, base, "row");
    currentDatabase(ctx, payload.databaseId);
    assertJsonPageType(tx, payload.pageType);
    const input = { ...payload, userId: actor.userId };
    const prepared = (() => {
      try {
        return prepareRow(tx, input);
      } catch (error) {
        // Name the refused cell, as for an edit, so the device can say which value to change.
        if (error instanceof InvalidDatabaseCell) throw new InvalidCommandCell(error.message, payload.id, error.propertyId);
        throw error;
      }
    })();
    const written = ctx.written?.get(payload.id);
    const document = !payload.pageType || payload.pageType === "document";
    const template =
      written && document ? preparedTemplate(ctx, command, { ...input, title: input.title || undefined, pageType: undefined, written }) : undefined;
    const record = trackRelationBases(ctx, template ? { ...prepared, values: plannedRowValues(tx, template.row, prepared) } : prepared, null);
    if (template) writeTemplateRow(tx, template, payload.id);
    else initJsonBody(tx, insertRow(tx, input, prepared), initialSheet(payload));
    const after = rowSnapshot(tx, payload.databaseId, payload.id);
    if (after) enqueueRowEffect(tx, actor, command.id, { databaseId: payload.databaseId, rowId: payload.id, before: null, after }, !!template);
    return record(command.id, revisions.snapshot(tx, payload.id));
  },
  "row.setCells": (ctx, command) => {
    const { tx, actor, revisions } = ctx;
    const { id, databaseId, values, fileUploadId } = command.payload;
    const directProof = Object.fromEntries(Object.entries(command.base).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    revisions.currentPage(tx, id, "editor", directProof);
    const { page: row } = requireRow(tx, actor.userId, databaseId, id, "editor");
    if (row.template) throw new HttpError(400, "validation", t("error.invalidInput"));
    const fields = Object.keys(values).map((key) => `p:${key}`);
    const wanted = placeOf(command.payload);
    const place = wanted && checkPlace(tx, actor.userId, databaseId, id, wanted);
    if (!wanted && fields.length === 0) throw invalidCommand("Supply at least one cell to edit.");
    const putInPlace = () => {
      if (!wanted) return;
      if (place) placeRow(tx, databaseId, id, place);
      // The device keeps showing its own order until its copy has this one: `settledCommands` tells it.
      recordDatabaseReceipt(ctx, command.id, databaseId, false);
    };
    if (fields.length === 0) {
      if (Object.keys(command.base).length) throw invalidCommand("Supply a base revision for each field being edited.");
      putInPlace();
      return revisions.snapshot(tx, id, fields);
    }
    assertUnlocked(row);
    let writeValues = values;
    const before = rowSnapshot(tx, databaseId, id);
    if (fileUploadId) {
      const upload = deviceFileCellUpload(tx, actor, fileUploadId);
      if (!upload) throw new HttpError(409, "file_upload_unavailable", t("error.fileNotFound"));
      const { propertyId, workspaceId, attachmentId, filename } = upload;
      if (upload.rowId !== id || fields.length !== 1 || fields[0] !== `p:${propertyId}`) throw invalidCommand(t("error.invalidInput"));
      checkDeviceFileCell(tx, actor.userId, { kind: "fileCell", databaseId, rowId: id, propertyId, workspaceId });
      const submitted = values[propertyId];
      if (!Array.isArray(submitted) || !submitted.some((file) => file?.id === attachmentId)) throw invalidCommand(t("error.invalidInput"));
      if (upload.committed) return revisions.snapshot(tx, id, fields);
      const current = before?.[propertyId];
      if (upload.size > 0) checkWorkspaceStorageCapacity(tx, workspaceId, actor.userId);
      publishFileCellUpload(tx, upload);
      enqueueEffect(tx, actor, command.id, { type: "row_copy_files" });
      writeValues = { [propertyId]: [...(Array.isArray(current) ? current : []), { id: attachmentId, name: filename }] };
    }
    const edit = (() => {
      try {
        return prepareRowEdit(tx, actor.userId, databaseId, id, { values: writeValues }, true);
      } catch (error) {
        if (error instanceof InvalidDatabaseCell) throw new InvalidCommandCell(error.message, id, error.propertyId);
        throw error;
      }
    })();
    const base = retypedCellBases(ctx, command);
    revisions.assertIdentity(tx, id, base);
    revisions.compareCellTypes(tx, databaseId, id, base, fields);
    resolveRelationBases(ctx, command, edit, base);
    // A whole list of links takes the place of the one the device has seen, and of no other. A change of links goes with any.
    const linked = edit.properties.flatMap(({ id, type }) => (type === "relation" && Object.hasOwn(edit.values, id) ? [id] : []));
    const [changes, exact] = [true, false].map((change) => new Set(linked.filter((id) => isLinkChange(values[id]) === change).map((id) => `p:${id}`)));
    const stamp = revisions.compare(tx, command, base, fields, { exact, changes });
    const record = trackRelationBases(ctx, edit, before);
    writeRowEdit(tx, actor.userId, databaseId, id, edit);
    stamp();
    putInPlace();
    const after = rowSnapshot(tx, databaseId, id);
    if (before && after) enqueueRowEffect(tx, actor, command.id, { databaseId, rowId: id, before, after });
    return record(command.id, revisions.snapshot(tx, id, fields));
  },
};

export function applyCommand(context: CommandContext, command: MobileDeviceCommand, action?: ActionHandler): CommandApplication {
  // In the change record of rows a command is one operation. The steps of a button or an automation have their own (`action`).
  const recorded = <T>(run: () => T) => recordChanges(context.tx, commandChange(context.actor, command), run);
  if (command.type === "inbox.capture") return recorded(() => applyCapture(context, command));
  if (command.type === "rows.setCells") return applyManyRows(context, command);
  const handler = handlers[command.type as CoreCommand["type"]] as ((ctx: CommandContext, input: MobileDeviceCommand) => MobileCommandTarget) | undefined;
  if (handler) return { target: recorded(() => handler(context, command)) };
  if (!action) throw new Error("Mobile command actions are not registered.");
  return action(context, command as MobileActionCommand);
}
