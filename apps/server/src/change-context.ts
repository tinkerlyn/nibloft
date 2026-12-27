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

/** What an automation does because of a change: one step further from the person, with the line it reacts to. */
export function reactionTo(db: DbLike, rowId: string, operationId?: string): Pick<ChangeContext, "depth" | "causeId"> {
  const line = lineOf(db, rowId, operationId);
  return { depth: Math.min((line?.depth ?? 0) + 1, 100), causeId: line?.id ?? null };
}
