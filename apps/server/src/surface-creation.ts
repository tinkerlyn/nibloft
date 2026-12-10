import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { isCanonicalId } from "@nibloft/surface";
import { t } from "@nibloft/shared";
import type { FastifyRequest } from "fastify";
import type { DbLike } from "./db/index.js";
import { pages, surfaceCreateKeys, surfaceRetiredPages } from "./db/schema.js";
import { HttpError } from "./http.js";
import { requirePageRole } from "./permissions.js";
import { surfaceHash } from "./surface-ops.js";
import { idBytes, invalidSurfaceInput, surfaceIncarnation } from "./surface-store.js";

interface OfflineCreate {
  id: string;
  initialSheetId?: string;
  incarnation: string;
  actor: string;
  opId: Buffer;
  hash: Buffer;
}

const OFFLINE_CREATE_LIMIT = 20_000;

export function offlineSurfaceCreate(req: FastifyRequest, type: string | undefined, userId: string, databaseId?: string): OfflineCreate | undefined {
  const raw = req.body as Record<string, unknown> | null;
  if (type !== "notebook" && type !== "whiteboard") {
    if (raw?.initialSheetId !== undefined) throw invalidSurfaceInput();
    return;
  }
  if (raw?.id === undefined) {
    if (raw?.initialSheetId !== undefined) throw invalidSurfaceInput();
    return;
  }
  const { id, initialSheetId } = raw;
  const pageFields = ["id", "workspaceId", "parentId", "pageType", "title", "icon", "initialSheetId", "linkInParent"];
  const rowFields = ["id", "pageType", "title", "values", "links", "after", "initialSheetId"];
  if (Object.keys(raw).some((field) => !(databaseId ? rowFields : pageFields).includes(field))) throw invalidSurfaceInput();
  if (
    !isCanonicalId(id) ||
    (type === "notebook" ? !isCanonicalId(initialSheetId) : initialSheetId !== undefined) ||
    (!databaseId && raw.linkInParent !== undefined && raw.linkInParent !== false)
  )
    throw invalidSurfaceInput();
  const opId = req.headers["idempotency-key"];
  const incarnation = req.headers["x-nibloft-sync-incarnation"];
  if (!isCanonicalId(opId) || typeof incarnation !== "string" || incarnation.length !== 32 || !/^[0-9a-f]{32}$/.test(incarnation)) {
    throw invalidSurfaceInput();
  }
  let hash: Buffer;
  try {
    hash = surfaceHash([databaseId ? "/api/databases/" + databaseId + "/rows" : "/api/pages", raw]);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw invalidSurfaceInput();
  }
  return { id, initialSheetId: typeof initialSheetId === "string" ? initialSheetId : undefined, incarnation, actor: userId, opId: idBytes(opId), hash };
}

export function reservedPageId(db: DbLike, id: string) {
  return (
    db.select({ id: surfaceCreateKeys.pageId }).from(surfaceCreateKeys).where(eq(surfaceCreateKeys.pageId, id)).get() ??
    db.select({ id: surfaceRetiredPages.id }).from(surfaceRetiredPages).where(eq(surfaceRetiredPages.id, id)).get()
  );
}

export function newUnreservedPageId(db: DbLike) {
  let id: string;
  do {
    id = randomUUID();
  } while (reservedPageId(db, id));
  return id;
}

export function checkOfflineCreate(db: DbLike, intent: OfflineCreate) {
  const incarnation = surfaceIncarnation(db);
  if (incarnation !== intent.incarnation) throw new HttpError(409, "stale_epoch", t("error.surfaceStaleEpoch"), { incarnation });
  const previous = db
    .select()
    .from(surfaceCreateKeys)
    .where(and(eq(surfaceCreateKeys.actor, intent.actor), eq(surfaceCreateKeys.opId, intent.opId)))
    .get();
  if (previous) {
    if (!previous.hash.equals(intent.hash)) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
    return requirePageRole(db, intent.actor, previous.pageId, "viewer").page;
  }
  if (reservedPageId(db, intent.id) || db.select({ id: pages.id }).from(pages).where(eq(pages.id, intent.id)).get()) {
    throw new HttpError(409, "page_id_unavailable", t("error.surfacePageIdUnavailable"));
  }
  const count = db
    .select({ count: sql<number>`count(*)` })
    .from(surfaceCreateKeys)
    .where(eq(surfaceCreateKeys.actor, intent.actor))
    .get()!;
  if (count.count >= OFFLINE_CREATE_LIMIT) throw new HttpError(409, "limit_exceeded", t("error.surfaceLimit"), { limit: "offlinePageCreates" });
}

export function recordOfflineCreate(db: DbLike, intent: OfflineCreate) {
  db.insert(surfaceCreateKeys).values({ actor: intent.actor, opId: intent.opId, pageId: intent.id, hash: intent.hash }).run();
}
