import { createHash } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db, DbLike } from "../db/index.js";
import { machineIdempotency } from "../db/machine-schema.js";
import { teams, users } from "../db/schema.js";
import { HttpError } from "../http.js";
import { RESOURCES_BY_ACTION, scopeReaches, type MachineAction, type MachineResource } from "./actions.js";
import { currentReceipt, writeMachineAudit } from "./audit.js";
import type { MachineKeyRow } from "./keys.js";

/** The machine key a request was made with, and what the call addresses once its route has checked it. */
export interface MachineContext {
  key: MachineKeyRow;
  resource: MachineResource | null;
  action: MachineAction | null;
  /** What the activity line calls a successful call ("policy.read"). */
  event: string;
  /** Set once a write logged its own line in its transaction. */
  audited: boolean;
  idempotencyKey: string | null;
  replayed: boolean;
  target: { type: string; id: string | null } | null;
  details: Record<string, unknown> | null;
}

declare module "fastify" {
  interface FastifyRequest {
    machine: MachineContext | null;
  }
}

export const keyScope = (key: MachineKeyRow): MachineResource =>
  key.scopeKind === "instance" || !key.scopeId ? { kind: "instance" } : { kind: key.scopeKind, id: key.scopeId };

export const notFound = () => new HttpError(404, "not_found", t("error.notFound"));

function resourceExists(db: DbLike, resource: MachineResource): boolean {
  if (resource.kind === "instance") return true;
  const table = resource.kind === "team" ? teams : users;
  return !!db.select({ id: table.id }).from(table).where(eq(table.id, resource.id)).get();
}

/**
 * Checks that the request's key holds `action` and reaches `resource`, and records both for the activity line. A
 * resource outside the key's scope answers "not found", exactly like one that doesn't exist, so a key can't learn which
 * teams or accounts exist elsewhere.
 */
export function authorize(db: DbLike, req: FastifyRequest, action: MachineAction | null, resource: MachineResource, event: string): MachineContext {
  const ctx = req.machine;
  if (!ctx) throw new HttpError(401, "machine_key_invalid", t("error.badToken"));
  ctx.event = event;
  // What the line names: the resource, once it is known to be within reach; the key's own scope until then.
  if (!scopeReaches({ kind: ctx.key.scopeKind, id: ctx.key.scopeId }, resource) || !resourceExists(db, resource)) throw notFound();
  ctx.resource = resource;
  ctx.action = action;
  if (action) {
    if (!RESOURCES_BY_ACTION[action].includes(resource.kind)) throw notFound();
    if (!ctx.key.actions.includes(action)) throw new HttpError(403, "machine_action_not_allowed", t("error.tokenNotAllowed"));
  }
  return ctx;
}

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** The Idempotency-Key header, if sent; refused when malformed. */
export function idempotencyKeyOf(req: FastifyRequest): string | null {
  const raw = req.headers["idempotency-key"];
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !IDEMPOTENCY_KEY.test(raw)) throw new HttpError(400, "idempotency_key_invalid", t("error.creationKey"));
  return raw;
}

function requestHash(req: FastifyRequest): string {
  const payload = JSON.stringify([req.method, req.routeOptions.url ?? "", req.params ?? null, req.query ?? null, req.body ?? null]);
  return createHash("sha256").update(payload).digest("hex");
}

export interface WriteResult {
  status: number;
  body?: unknown;
  /** Fields of the first answer only, such as a new secret. They replace those of `body` and are never stored. */
  once?: Record<string, unknown>;
  etag?: string;
  target?: { type: string; id: string | null } | null;
  details?: Record<string, unknown> | null;
  /** The line's event when it differs from the route's (e.g. "account.restored" vs "account.disabled"). */
  event?: string;
  /** The request was refused for now but kept: the ID of what waits. The same key then asks again (see runWrite). */
  waitingFor?: string;
}

/**
 * Runs a write in one immediate transaction with its activity line and, when the caller sent an Idempotency-Key, the
 * stored answer. Sending the same key again with the same request returns that answer without writing again; with a
 * different request, it is refused. A write that fails leaves nothing behind, so it may be retried with the same key.
 *
 * A write that was refused but kept (`waitingFor`) is tried again instead of answered from the store. `write` then gets
 * the ID the first attempt left waiting, and must refuse when that request has ended: a late retry is no new request.
 */
export function runWrite(
  db: Db,
  req: FastifyRequest,
  reply: FastifyReply,
  write: (tx: DbLike, waitingFor?: string) => WriteResult,
  guard?: (tx: DbLike) => void,
): FastifyReply {
  const ctx = req.machine;
  if (!ctx?.resource) throw new Error("runWrite before authorize");
  const idempotencyKey = idempotencyKeyOf(req);
  ctx.idempotencyKey = idempotencyKey;
  const hash = idempotencyKey ? requestHash(req) : "";
  const outcome = db.transaction(
    (tx) => {
      guard?.(tx);
      let waitingFor: string | undefined;
      if (idempotencyKey) {
        const receipt = and(eq(machineIdempotency.keyId, ctx.key.id), eq(machineIdempotency.idempotencyKey, idempotencyKey));
        const stored = tx
          .select()
          .from(machineIdempotency)
          .where(and(receipt, currentReceipt()))
          .get();
        if (stored) {
          if (stored.requestHash !== hash) throw new HttpError(422, "idempotency_key_reused", t("error.creationKeyReused"));
          if (stored.state !== "waiting") {
            return {
              replay: true as const,
              status: stored.responseStatus ?? 200,
              body: stored.responseBody,
              etag: stored.responseEtag,
            };
          }
          waitingFor = stored.responseBody!;
        } else {
          // A stale answer under the same key: forget it before storing the new one.
          tx.delete(machineIdempotency).where(receipt).run();
        }
      }
      const result = write(tx, waitingFor);
      const body = result.body === undefined ? null : JSON.stringify(result.body);
      writeMachineAudit(tx, {
        key: { id: ctx.key.id, name: ctx.key.name },
        resource: ctx.resource!,
        action: ctx.action,
        event: result.event ?? ctx.event,
        method: req.method,
        route: req.routeOptions.url ?? "",
        status: result.status,
        target: result.target ?? null,
        details: result.details ?? null,
        idempotencyKey,
        ip: req.ip,
      });
      // Still waiting for the same thing: the first receipt stays, with its date.
      if (idempotencyKey && !(waitingFor && result.waitingFor === waitingFor)) {
        const answer = {
          requestHash: hash,
          state: result.waitingFor ? ("waiting" as const) : ("done" as const),
          responseStatus: result.status,
          responseBody: result.waitingFor ?? body,
          responseEtag: result.etag ?? null,
          createdAt: new Date(),
        };
        tx.insert(machineIdempotency)
          .values({ keyId: ctx.key.id, idempotencyKey, ...answer })
          .onConflictDoUpdate({ target: [machineIdempotency.keyId, machineIdempotency.idempotencyKey], set: answer })
          .run();
      }
      const answer = result.once ? JSON.stringify({ ...(result.body as object), ...result.once }) : body;
      return { replay: false as const, status: result.status, body: answer, etag: result.etag ?? null };
    },
    { behavior: "immediate" },
  );
  ctx.audited = !outcome.replay;
  ctx.replayed = outcome.replay;
  if (outcome.etag) reply.header("etag", outcome.etag);
  if (outcome.replay) reply.header("idempotent-replayed", "true");
  reply.code(outcome.status);
  if (outcome.body === null || outcome.status === 204) return reply.send();
  return reply.header("content-type", "application/json; charset=utf-8").send(outcome.body);
}

/** A strong ETag for a revision: "41". */
export const revisionTag = (revision: number) => `"${revision}"`;

/** The revision an If-Match header names; required for changes that check a revision. */
export function ifMatchRevision(req: FastifyRequest): number {
  const raw = req.headers["if-match"];
  if (raw === undefined) throw new HttpError(428, "precondition_required", t("error.invalidInput"));
  // Strong comparison only (RFC 9110 §13.1.1): a weak tag never matches.
  const match = typeof raw === "string" ? /^"(\d{1,16})"$/.exec(raw.trim()) : null;
  const revision = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(revision)) throw new HttpError(400, "invalid_if_match", t("error.invalidInput"));
  return revision;
}
