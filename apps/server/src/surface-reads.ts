import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, or, placeholder } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  canonicalJson,
  KNOWN_ITEM_TYPES,
  SURFACE_LIMITS,
  type PublicSurfaceManifest,
  type ResyncReason,
  type SurfaceEpoch,
  type SurfaceItem,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfaceTombstone,
} from "@nibloft/surface";
import { t } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { surfaceItems } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { itemId, invalidSurfaceInput, readScope, scopesInOrder, surfaceEpoch, wireItem, wireScope, type Head } from "./surface-store.js";

export function surfaceManifest(db: DbLike, head: Head, actions?: SurfaceManifest["actions"]): SurfaceManifest | PublicSurfaceManifest {
  const snapshot = {
    pageId: head.pageId,
    pageType: head.pageType,
    schemaVersion: 1 as const,
    epoch: surfaceEpoch(db, head),
    seq: head.seq,
    lowWater: head.lowWater,
    scopes: scopesInOrder(db, head.pk, !actions).map((row) => wireScope(row, !actions)),
    itemTypes: [...KNOWN_ITEM_TYPES],
  };
  return actions ? { ...snapshot, actions, limits: SURFACE_LIMITS } : snapshot;
}

export function sendSurfaceManifest(req: FastifyRequest, reply: FastifyReply, manifest: SurfaceManifest | PublicSurfaceManifest) {
  const tag = '"' + createHash("sha256").update(canonicalJson(manifest)).digest("hex") + '"';
  const condition = req.headers["if-none-match"];
  reply.header("etag", "W/" + tag);
  if (condition?.trim() === "*" || condition?.match(/(?:W\/)?"[^"]*"/g)?.some((candidate) => candidate === tag || candidate === "W/" + tag)) {
    return reply.code(304).send();
  }
  return reply.send(manifest);
}

type Position = {
  v: 1;
  page: string;
  scope: string;
  binding: string;
  mode: "full" | "delta";
  epoch: SurfaceEpoch;
  base: number;
  after: number;
  limit: number;
  expires: number;
};

const TOKEN_LIFETIME = 15 * 60_000;
const unsigned = (value: string) => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalidSurfaceInput();
  return Number(value);
};

function signedPosition(key: Buffer, fields: Position) {
  const segment = Buffer.from(JSON.stringify(fields)).toString("base64url");
  return segment + "." + createHmac("sha256", key).update(segment).digest("base64url");
}

function readPosition(url: string, key: Buffer, page: string, scope: string, binding: string, epoch: SurfaceEpoch, seq: number, now: number): Position {
  const params = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
  const keys = new Set<string>();
  for (const name of params.keys()) {
    if (keys.has(name) || !["since", "epoch", "limit", "next"].includes(name)) throw invalidSurfaceInput();
    keys.add(name);
  }
  const token = params.get("next");
  if (token !== null) {
    if (keys.size !== 1 || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) throw invalidSurfaceInput();
    const [segment, mac] = token.split(".");
    const expected = createHmac("sha256", key).update(segment).digest("base64url");
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw invalidSurfaceInput();
    const position: Position = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (position.v !== 1 || position.page !== page || position.scope !== scope || position.binding !== binding) throw invalidSurfaceInput();
    return position;
  }

  const max = params.get("limit");
  const limit = max === null ? 1000 : unsigned(max);
  if (limit < 1 || limit > SURFACE_LIMITS.itemsPerPage) throw invalidSurfaceInput();
  const since = params.get("since");
  const starting = { v: 1 as const, page, scope, binding, limit, expires: now + TOKEN_LIFETIME };
  if (since === null) {
    if (keys.has("epoch")) throw invalidSurfaceInput();
    return { ...starting, mode: "full", epoch, base: seq, after: 0 };
  }
  const wireEpoch = params.get("epoch");
  const match = wireEpoch && /^([0-9a-f]{32})\.([1-9][0-9]*)$/.exec(wireEpoch);
  if (!match) throw invalidSurfaceInput();
  const base = unsigned(since);
  return { ...starting, mode: "delta", epoch: { incarnation: match[1], generation: unsigned(match[2]) }, base, after: base };
}

function checkPosition(position: Position, epoch: SurfaceEpoch, head: Head, now: number) {
  let reason: ResyncReason | undefined;
  if (position.epoch.incarnation !== epoch.incarnation || position.epoch.generation !== epoch.generation) reason = "epoch_changed";
  else if (position.base > head.seq || position.after > head.seq) reason = "cursor_ahead";
  else if (position.base < head.lowWater) reason = "cursor_expired";
  else if (position.expires <= now) reason = "continuation_expired";
  if (reason) throw new HttpError(410, "resync_required", t("error.surfaceResync"), { reason, epoch, lowWater: head.lowWater, seq: head.seq });
}

export function surfaceItemsPage(
  db: DbLike,
  head: Head,
  scopeId: string,
  url: string,
  key: Buffer,
  binding: string,
  publicLink: boolean,
  now = Date.now(),
): SurfaceItemsPage {
  const scope = readScope(db, head.pk, scopeId);
  if (!scope || (publicLink && scope.deletedAt !== null)) throw notFound();
  const epoch = surfaceEpoch(db, head);
  const position = readPosition(url, key, head.pageId, scopeId, binding, epoch, head.seq, now);
  checkPosition(position, epoch, head, now);
  const { mode, base, after, limit } = position;
  const items: SurfaceItem[] = [];
  const deleted: SurfaceTombstone[] = [];
  const rows = db
    .select()
    .from(surfaceItems)
    .where(
      and(
        eq(surfaceItems.head, head.pk),
        eq(surfaceItems.scope, scope.pk),
        gt(surfaceItems.seq, placeholder("after")),
        mode === "full" ? or(isNull(surfaceItems.deletedAt), gt(surfaceItems.seq, base)) : undefined,
        publicLink ? inArray(surfaceItems.type, KNOWN_ITEM_TYPES) : undefined,
      ),
    )
    .orderBy(asc(surfaceItems.seq))
    .limit(1)
    .prepare();
  let next: string | null = null;
  let last = after;
  const envelope = { scopeId, epoch, mode, items, deleted };
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...envelope, next: null, cursor: null }));
  let bytes = 0;
  let tokenAfterLast = "";
  for (let row = rows.get({ after: last }); row; row = rows.get({ after: last })) {
    if (items.length + deleted.length === limit) {
      next = tokenAfterLast;
      break;
    }
    const record = row.deletedAt ? { id: itemId(row.id), rev: row.rev } : wireItem(row, scopeId, publicLink);
    const recordBytes = Buffer.byteLength(JSON.stringify(record)) + Number((row.deletedAt ? deleted : items).length > 0);
    const tentative = signedPosition(key, { ...position, after: row.seq });
    const tailBytes = Math.max(tentative.length - 2, String(head.seq).length - 4);
    if (envelopeBytes + bytes + recordBytes + tailBytes > SURFACE_LIMITS.readPageBytes) {
      if (last === after) throw new Error("Surface record exceeds the read page limit");
      next = tokenAfterLast;
      break;
    }
    if (row.deletedAt) deleted.push(record as SurfaceTombstone);
    else items.push(record as SurfaceItem);
    last = row.seq;
    tokenAfterLast = tentative;
    bytes += recordBytes;
  }
  return next ? { ...envelope, next, cursor: null } : { ...envelope, next: null, cursor: head.seq };
}

export function surfaceRateLimit(max: number) {
  const hits = new Map<string, number[]>();
  let sweep = 0;
  return (key: string, reply: FastifyReply, now = Date.now()) => {
    const floor = now - 60_000;
    if (now >= sweep) {
      for (const [id, times] of hits) if (times.at(-1)! <= floor) hits.delete(id);
      sweep = now + 60_000;
    }
    const recent = (hits.get(key) ?? []).filter((time) => time > floor);
    if (recent.length >= max) {
      reply.header("retry-after", Math.max(1, Math.ceil((recent[0] - floor) / 1000)));
      throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    }
    recent.push(now);
    hits.set(key, recent);
  };
}

type SurfaceRateCheck = ReturnType<typeof surfaceRateLimit>;
const readers = new WeakMap<object, SurfaceRateCheck>();
export function surfaceReadLimit(db: DbLike, userId: string, reply: FastifyReply) {
  let limit = readers.get(db);
  if (!limit) {
    limit = surfaceRateLimit(600);
    readers.set(db, limit);
  }
  limit(userId, reply);
}
