import { t, type MobileCaptureCommand, type MobileCaptureResult } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { rowSnapshot } from "../../automations.js";
import { writeInitialContent } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { pages, users } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { insertCapturePage, planCapture, retryWithoutCapturePresets } from "../../capture.js";
import { newOperation } from "../../change-context.js";
import { parseMarkdown } from "../../markdown-in.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { standardRowTemplate, withStandardRowCreation, writeStandardBlankRow, type StandardRow, type StandardRowWrite } from "../../standard-row-creation.js";
import { reservedPageId } from "../../page-ids.js";
import { enqueueEffect, enqueueRowEffect } from "./effects.js";
import type { CommandContext } from "./handlers.js";
import { invalidCommand } from "./revisions.js";

type CaptureStage = { key: string; row: StandardRow; discardPresets: boolean };
export type CapturePreparation = { type: "capture"; stage: CaptureStage } & ({ write: StandardRowWrite } | { error: HttpError });

export class PrepareCaptureCommand extends Error {
  constructor(
    readonly command: MobileCaptureCommand,
    readonly stage: CaptureStage,
  ) {
    super("This capture needs row template preparation.");
  }
}

export async function prepareCaptureCommand(
  app: FastifyInstance,
  { command, stage }: PrepareCaptureCommand,
  commit: (preparation: CapturePreparation) => boolean,
) {
  let committing = false;
  try {
    await withStandardRowCreation(
      app,
      stage.row,
      newOperation("ipad", stage.row.userId, { operationId: command.id }),
      false,
      (write) => {
        committing = true;
        let used = false;
        const committed = commit({
          type: "capture",
          stage,
          write(tx) {
            const id = write(tx);
            used = true;
            return id;
          },
        });
        return { value: undefined, created: used && committed };
      },
      command.payload.id,
    );
  } catch (error) {
    if (committing || !(error instanceof HttpError) || error.statusCode >= 500) throw error;
    commit({ type: "capture", stage, error });
  }
}

function assertCaptureId(tx: DbLike, id: string) {
  if (tx.select({ id: pages.id }).from(pages).where(eq(pages.id, id)).get() || reservedPageId(tx, id)) {
    throw invalidCommand(t("error.surfacePageIdUnavailable"));
  }
}

function writeCaptureRow(ctx: CommandContext, command: MobileCaptureCommand, row: StandardRow) {
  const { tx, capturePreparation } = ctx;
  const { database, template } = standardRowTemplate(tx, row);
  const rowId = command.payload.id;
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
  const withTemplate = { ...row, templateId: template.id };
  const key = canonicalPayloadHash([database.workspaceId, withTemplate]);
  if (capturePreparation?.stage.key !== key) {
    throw new PrepareCaptureCommand(command, { key, row: withTemplate, discardPresets: false });
  }
  const { stage } = capturePreparation;
  try {
    if ("error" in capturePreparation) throw capturePreparation.error;
    tx.transaction(capturePreparation.write);
    return stage.discardPresets;
  } catch (error) {
    retryWithoutCapturePresets(error, stage.row.values);
    throw new PrepareCaptureCommand(command, { key, row: { ...withTemplate, values: {} }, discardPresets: true });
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
    if (after) enqueueRowEffect(tx, actor, command.id, { databaseId: parentId, rowId: id, before: null, after }, !!ctx.capturePreparation);
  } else {
    enqueueEffect(tx, actor, command.id, { type: "relocate_link", pageId: id, previousParent: null, parentId, closePages: false });
  }
  return { target: revisions.snapshot(tx, id), capture };
}
