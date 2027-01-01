import { t, type MobileCaptureCommand, type MobileCaptureResult } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { rowSnapshot } from "../../automations.js";
import { writeInitialContent } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { pages, users } from "../../db/schema.js";
import { insertCapturePage, planCapture, retryWithoutCapturePresets } from "../../capture.js";
import { parseMarkdown } from "../../markdown-in.js";
import { writeStandardBlankRow, type StandardRow } from "../../standard-row-creation.js";
import { reservedPageId } from "../../page-ids.js";
import { enqueueEffect, enqueueRowEffect } from "./effects.js";
import type { CommandContext } from "./handlers.js";
import { invalidCommand } from "./revisions.js";
import { preparedTemplate } from "./row-template.js";

function assertCaptureId(tx: DbLike, id: string) {
  if (tx.select({ id: pages.id }).from(pages).where(eq(pages.id, id)).get() || reservedPageId(tx, id)) {
    throw invalidCommand(t("error.surfacePageIdUnavailable"));
  }
}

function writeCaptureRow(ctx: CommandContext, command: MobileCaptureCommand, row: StandardRow) {
  const { tx } = ctx;
  const rowId = command.payload.id;
  const template = preparedTemplate(ctx, command, row);
  if (!template) {
    try {
      // The row service inserts before finishing relations and numbering. Undo that attempt before retrying the same ID.
      tx.transaction((write) => writeStandardBlankRow(write, row, rowId));
      return false;
    } catch (error) {
      retryWithoutCapturePresets(error, row.values);
      writeStandardBlankRow(tx, { ...row, values: {} }, rowId);
      return true;
    }
  }
  const { discardPresets } = template;
  try {
    template.write(tx);
    return discardPresets;
  } catch (error) {
    retryWithoutCapturePresets(error, discardPresets ? {} : row.values);
    throw template.again({}, true);
  }
}

export function applyCapture(ctx: CommandContext, command: MobileCaptureCommand) {
  const { tx, actor, revisions } = ctx;
  const id = command.payload.id;
  if (Object.keys(command.base).length) throw invalidCommand("A creation has no base fields.");
  assertCaptureId(tx, id);
  const user = tx.select().from(users).where(eq(users.id, actor.userId)).get()!;
  const plan = planCapture(tx, user, command.payload);
  const { destination, parentId, markdown } = plan;
  const capture: MobileCaptureResult = { destination, parentId };
  if (destination === "database") {
    const row = { databaseId: parentId, userId: user.id, title: plan.title, values: plan.values };
    if (writeCaptureRow(ctx, command, row)) capture.presetsDiscarded = true;
  } else {
    insertCapturePage(tx, user.id, id, plan);
  }
  if (markdown) {
    writeInitialContent(tx, id, parseMarkdown(markdown));
    enqueueEffect(tx, actor, command.id, { type: "capture_content", pageId: id });
  }
  if (destination === "database") {
    const after = rowSnapshot(tx, parentId, id);
    if (after) enqueueRowEffect(tx, actor, command.id, { databaseId: parentId, rowId: id, before: null, after }, !!ctx.rowPreparation);
  } else {
    enqueueEffect(tx, actor, command.id, { type: "relocate_link", pageId: id, previousParent: null, parentId, closePages: false });
  }
  return { target: revisions.snapshot(tx, id), capture };
}
