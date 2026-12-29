import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { ChangeContext, ChangeSource } from "@nibloft/shared/row-events";
import type { DbLike } from "./db/index.js";
import { requireUser } from "./http.js";
import { lineOf } from "./row-change-log.js";
import { isViaMcp } from "./usage-limits.js";

/** Who changes rows, and by which way: what an operation of the change record starts with (row-changes.ts). */

export const newOperation = (source: ChangeSource, actorId: string | null, more: Partial<ChangeContext> = {}): ChangeContext => ({
  operationId: randomUUID(),
  source,
  depth: 0,
  causeId: null,
  actorId,
  executor: null,
  ...more,
});

type Origin = Pick<ChangeContext, "source" | "executor"> & Partial<Pick<ChangeContext, "depth" | "causeId">>;

// The server calls its own API for buttons, automations, recurring templates and plugins. Kept in the process: a request
// from outside can't claim to come from one of them.
const origin = new AsyncLocalStorage<Origin>();

/** The requests that `run` makes to the server's own API come from here. */
export const withChangeOrigin = <T>(from: Origin, run: () => T): T => origin.run(from, run);

/** The context of what a request changes. Each call is an operation of its own. */
export function requestChange(req: FastifyRequest): ChangeContext {
  const { id } = requireUser(req);
  const from = origin.getStore();
  // A form's steps run as the author of its link, who didn't fill it in.
  if (from) return newOperation(from.source, from.source === "form" ? null : id, from);
  if (req.tokenScope) return newOperation(isViaMcp(req.headers) ? "agent" : "api", id, { executor: { type: "token", id: req.tokenScope.tokenId } });
  return newOperation(req.mobilePrincipal ? "ipad" : "web", id);
}

/** The same operation as a copy: of a row, a page, a template, the gallery or the example content. */
export const copying = (change: ChangeContext): ChangeContext => ({ ...change, source: "copy" });

/** A command of the iPad is one operation, under the command's own id. */
export function commandChange(actor: { userId: string }, command: { id: string; type: string }): ChangeContext {
  const change = newOperation("ipad", actor.userId, { operationId: command.id });
  return ["row.duplicate", "page.duplicate", "gallery.create"].includes(command.type) ? copying(change) : change;
}

/** The same operation as an import. The row says "import", also when a script or an automation started it. */
export const importing = (change: ChangeContext): ChangeContext => ({ ...change, source: "import", executor: { type: "import", id: null } });

/** What an automation does because of a change: one step further from the person, with the line it reacts to. */
export function reactionTo(db: DbLike, rowId: string, operationId?: string): Pick<ChangeContext, "depth" | "causeId"> {
  const line = lineOf(db, rowId, operationId);
  return { depth: Math.min((line?.depth ?? 0) + 1, 100), causeId: line?.id ?? null };
}
