import type { MobileCaptureCommand, MobileCommand } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { commandChange } from "../../change-context.js";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import {
  standardRowTemplate,
  withStandardRowCreation,
  writeStandardBlankRow,
  writeTemplateCells,
  type StandardRow,
  type StandardRowWrite,
} from "../../standard-row-creation.js";
import type { CommandContext } from "./handlers.js";

type RowCommand = MobileCaptureCommand | Extract<MobileCommand, { type: "row.create" }>;
type TemplateRow = StandardRow & { templateId: string };
type RowStage = { key: string; row: TemplateRow; discardPresets: boolean };
export type RowPreparation = { type: "template"; stage: RowStage } & ({ write: StandardRowWrite } | { error: HttpError });

/** A command that makes a row from a template: its files are copied before the transaction that writes it. */
export class PrepareRowCommand extends Error {
  constructor(
    readonly command: RowCommand,
    readonly stage: RowStage,
  ) {
    super("This row needs its template prepared.");
  }
}

export async function prepareRowCommand(app: FastifyInstance, { command, stage }: PrepareRowCommand, commit: (preparation: RowPreparation) => boolean) {
  let committing = false;
  try {
    await withStandardRowCreation(
      app,
      stage.row,
      commandChange(stage.row, command),
      false,
      (write) => {
        committing = true;
        let used = false;
        const committed = commit({
          type: "template",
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
    commit({ type: "template", stage, error });
  }
}

/** The template this row is made from by now, and what was prepared for it. Without that, or for another one, it is asked for. */
export function preparedTemplate(ctx: CommandContext, command: RowCommand, row: StandardRow) {
  const { database, template } = standardRowTemplate(ctx.tx, row);
  if (!template) return undefined;
  const withTemplate: TemplateRow = { ...row, templateId: template.id };
  const key = canonicalPayloadHash([database.workspaceId, withTemplate]);
  const again = (values: StandardRow["values"], discardPresets: boolean) =>
    new PrepareRowCommand(command, { key, row: { ...withTemplate, values }, discardPresets });
  const preparation = ctx.rowPreparation;
  if (preparation?.stage.key !== key) throw again(row.values, false);
  const write = (tx: DbLike) => {
    if ("error" in preparation) throw preparation.error;
    return tx.transaction(preparation.write);
  };
  return { row: withTemplate, discardPresets: preparation.stage.discardPresets, write, again };
}

/**
 * A row made on a device, from the template its database has now. It is there already, with what was written on it since, so a
 * template that can't be copied (no storage left, a page of it that this person can't read) doesn't keep it from arriving: then
 * it has the template's cells, or is blank. What is wrong with the row itself is refused all the same, by the last of these.
 */
export function writeTemplateRow(tx: DbLike, { row, write }: NonNullable<ReturnType<typeof preparedTemplate>>, id: string) {
  const { templateId: _, ...blank } = row;
  const attempts = [write, () => tx.transaction((tx) => writeTemplateCells(tx, row, id))];
  for (const attempt of attempts) {
    try {
      return void attempt(tx);
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
    }
  }
  writeStandardBlankRow(tx, { ...blank, templateId: null }, id);
}
