import type { MobileManyRowsCommand, MobileManyRowsResult } from "@nibloft/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { withoutTokenScope } from "../../api-tokens.js";
import { commandChange } from "../../change-context.js";
import { HttpError } from "../../http.js";
import { changeRowsById, type RowOutcome } from "../../row-operations.js";
import { recheckMobileAccess } from "../access.js";
import { assertCommandGeneration } from "./generation.js";
import type { CommandApplication, CommandContext } from "./handlers.js";
import { requireEmptyBase, sidebarTarget } from "./sidebar.js";
import { asWriter } from "./writer.js";

/**
 * The same values for many rows, from a device: what the browser's route does (row-operations.ts), under the command's id. That
 * goes in steps with pauses, each a transaction of its own, so it runs between two of the command store's: the first finds no
 * receipt, the second writes it. When an answer is lost or the server stops half-way, the same command again finds what was done.
 */
export type ManyRowsPreparation = { type: "rows" } & ({ result: MobileManyRowsResult } | { error: HttpError });

export class PrepareManyRows extends Error {
  constructor(readonly command: MobileManyRowsCommand) {
    super("The rows of this command are changed in steps.");
  }
}

export async function prepareManyRows(
  app: FastifyInstance,
  req: FastifyRequest,
  incarnation: string,
  { command }: PrepareManyRows,
  commit: (preparation: ManyRowsPreparation) => boolean,
) {
  const { user, sessionId } = req.mobilePrincipal!;
  const actor = { userId: user.id, sessionId, incarnation };
  const { databaseId, ids, values } = command.payload;
  let preparation: ManyRowsPreparation;
  try {
    const outcomes = await changeRowsById(
      app,
      {
        userId: user.id,
        change: commandChange(actor, command),
        automations: true,
        checked(tx, step) {
          recheckMobileAccess(tx, req);
          assertCommandGeneration(tx, incarnation);
          return withoutTokenScope(() => asWriter({ tx, actor }, step));
        },
      },
      databaseId,
      { operation: command.id, rowIds: ids, values },
    );
    preparation = { type: "rows", result: otherThanWanted(outcomes) };
  } catch (error) {
    // A session that has ended is told so by the store, which asks again before anything else.
    if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
    preparation = { type: "rows", error: error.code === "operation_reused" ? new HttpError(409, "id_reused", error.message) : error };
  }
  commit(preparation);
}

/** Only the rows that don't have the values now: of 500 rows the whole answer would be a quarter of a megabyte. */
function otherThanWanted(outcomes: ReadonlyMap<string, RowOutcome>): MobileManyRowsResult {
  const refused = new Map<string, MobileManyRowsResult["refused"][number]>();
  const missing: string[] = [];
  for (const [id, outcome] of outcomes) {
    if (outcome.result === "not_found") missing.push(id);
    if (outcome.result !== "refused") continue;
    const { reason, message } = outcome;
    const key = JSON.stringify([reason, message]);
    const same = refused.get(key);
    if (same) same.ids.push(id);
    else refused.set(key, { reason, message, ids: [id] });
  }
  return { refused: [...refused.values()], missing };
}

/** The receipt. It names the database, which the device named, and says nothing of it. */
export function applyManyRows(ctx: CommandContext, command: MobileManyRowsCommand): CommandApplication {
  requireEmptyBase(command.base);
  const done = ctx.manyRows;
  if (!done) throw new PrepareManyRows(command);
  if ("error" in done) throw done.error;
  return { target: sidebarTarget(ctx, command.payload.databaseId), rows: done.result };
}
