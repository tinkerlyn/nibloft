import { MOBILE_COMMAND_FUTURE_MS, mobileCatalogWatermarkSchema, t } from "@nibloft/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DbLike } from "../../../db/index.js";
import { HttpError, parseBody } from "../../../http.js";
import { canonicalPayloadHash } from "../../../page-creation.js";
import { recheckMobileAccess, type MobileRouteScope } from "../../access.js";
import { assertMobileGeneration } from "../../changes/assert-generation.js";
import { commandTime } from "../../commands/revisions.js";
import { advanceCommandRetention, commandReceipts } from "../../commands/store.js";

export type Verb = "GET" | "POST" | "PUT" | "DELETE";
type BrowserRoute = { method: Verb; route: string };

export const contentPath = "/v1/content";
export const resourceId = z.string().min(1).max(200);
export const listQuery = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function contentScope(guests: BrowserRoute): MobileRouteScope {
  const { method } = guests;
  // The exact web permission checks cover body kind, compound destinations, and 404 for insufficient access.
  return { credentials: "device", methods: [method], kind: "account", target: "self", minimum: method === "GET" ? "viewer" : "full", guests };
}

export function contentOptions(guests: BrowserRoute) {
  return { exposeHeadRoute: false, config: { mobileScopes: [contentScope(guests)] } };
}

const budgetByDb = new WeakMap<object, { minute: number; buckets: Map<string, number> }>();

export function contentBudget(req: FastifyRequest, reply: FastifyReply, heavy = false) {
  const principal = req.mobilePrincipal;
  if (!principal) return;
  const db = req.server.db;
  const minute = Math.floor(Date.now() / 60_000);
  let window = budgetByDb.get(db);
  if (!window || window.minute !== minute) budgetByDb.set(db, (window = { minute, buckets: new Map() }));
  const key = `${principal.sessionId}:${heavy}`;
  const count = (window.buckets.get(key) ?? 0) + 1;
  window.buckets.set(key, count);
  if (count > (heavy ? 20 : 120)) {
    reply.header("retry-after", Math.ceil(((minute + 1) * 60_000 - Date.now()) / 1000));
    throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
  }
}

const headers = z.object({
  "idempotency-key": z.uuidv7().regex(/^[a-f0-9-]+$/),
  "x-nibloft-generation": mobileCatalogWatermarkSchema.shape.incarnation,
});

export const contentHeaders = (req: FastifyRequest) => parseBody(headers, req.headers);

export function contentReceipt<T extends object>(req: FastifyRequest, payload: unknown = req.body ?? null) {
  const parsed = contentHeaders(req);
  const id = parsed["idempotency-key"];
  const issuedAt = commandTime(id);
  const incarnation = parsed["x-nibloft-generation"];
  const payloadHash = canonicalPayloadHash({ online: req.routeOptions.url, method: req.method, params: req.params, payload });

  const { user, sessionId } = req.mobilePrincipal!;
  const actor = { userId: user.id, sessionId, incarnation };
  const authorize = (tx: DbLike) => {
    recheckMobileAccess(tx, req);
    assertMobileGeneration(tx, incarnation);
  };

  function read(tx: DbLike): T | undefined {
    authorize(tx);
    const now = Date.now();
    const cutoff = advanceCommandRetention(tx, now);
    if (issuedAt <= cutoff) throw new HttpError(409, "expired", t("error.creationKey"));
    if (issuedAt > now + MOBILE_COMMAND_FUTURE_MS) throw new HttpError(400, "clock_skew", t("error.creationKey"));
    const previous = commandReceipts(tx, actor).read(id);
    if (!previous) return undefined;
    if (previous.payloadHash !== payloadHash) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
    return (JSON.parse(previous.outcome) as { online: T }).online;
  }

  return {
    id,
    actor,
    authorize,
    read,
    save(tx: DbLike, result: T) {
      commandReceipts(tx, actor).insert(id, issuedAt, payloadHash, { online: result });
      return result;
    },
  };
}

export function contentWrite<T extends object>(req: FastifyRequest, reply: FastifyReply, write: (tx: DbLike) => T, guard?: (tx: DbLike) => void): T {
  const { db } = req.server;
  if (!req.mobilePrincipal) return write(db);
  contentBudget(req, reply, true);
  const receipt = contentReceipt<T>(req);
  return db.transaction(
    (tx) => {
      const previous = receipt.read(tx);
      if (previous) {
        guard?.(tx);
        return previous;
      }
      return receipt.save(tx, write(tx));
    },
    { behavior: "immediate" },
  );
}
