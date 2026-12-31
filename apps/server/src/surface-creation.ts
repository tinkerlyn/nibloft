import { and, eq, sql } from "drizzle-orm";
import { isCanonicalId } from "@nibloft/surface";
import { t, type CreatePageInput, type createRowInput } from "@nibloft/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { queueRowCreation } from "./automations.js";
import type { DbLike } from "./db/index.js";
import { pages, surfaceCreateKeys } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { assertJsonPageType, insertPage, requireNewPageDestination } from "./page-creation.js";
import { reservedPageId } from "./page-ids.js";
import { initJsonBody } from "./page-types.js";
import { databaseAccess, requirePageRole } from "./permissions.js";
import { insertRow, requireDatabase } from "./row-creation.js";
import { requireRowMaker } from "./row-rights.js";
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

export function offlineSurfaceCreate(
  req: Pick<FastifyRequest, "body" | "headers">,
  type: string | undefined,
  userId: string,
  databaseId?: string,
): OfflineCreate | undefined {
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

function checkOfflineCreate(db: DbLike, intent: OfflineCreate) {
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

function recordOfflineCreate(db: DbLike, intent: OfflineCreate) {
  db.insert(surfaceCreateKeys).values({ actor: intent.actor, opId: intent.opId, pageId: intent.id, hash: intent.hash }).run();
}

export function createOfflineSurfacePage(tx: DbLike, intent: OfflineCreate, input: CreatePageInput) {
  const previous = checkOfflineCreate(tx, intent);
  if (previous) return { page: previous, replayed: true };
  requireNewPageDestination(tx, intent.actor, input);
  assertJsonPageType(tx, input.pageType, input.templateId);
  const page = insertPage(tx, intent.id, intent.actor, input, intent.initialSheetId);
  recordOfflineCreate(tx, intent);
  return { page, replayed: false };
}

export function createOfflineSurfaceRow(
  tx: DbLike,
  intent: OfflineCreate,
  databaseId: string,
  input: ReturnType<typeof createRowInput.parse>,
  notify: boolean,
  /** Only for editors of the whole database: see `requireRowMaker`. */
  whole = false,
) {
  const previous = checkOfflineCreate(tx, intent);
  if (previous) {
    // Which of its rows they can read was asked with the page.
    if (whole) requireDatabase(tx, intent.actor, databaseId, "viewer");
    else if (!databaseAccess(tx, intent.actor, databaseId)) throw notFound();
    if (previous.kind !== "row" || previous.parentId !== databaseId || previous.template) throw notFound();
    return { id: previous.id, replayed: true };
  }
  requireRowMaker(tx, intent.actor, databaseId, whole);
  assertJsonPageType(tx, input.pageType, input.templateId);
  const row = insertRow(tx, { ...input, databaseId, userId: intent.actor, id: intent.id, whole });
  initJsonBody(tx, row, intent.initialSheetId);
  recordOfflineCreate(tx, intent);
  if (notify) queueRowCreation(tx, databaseId, row.id);
  return { id: row.id, replayed: false };
}

export async function dispatchSurfaceRowCreation(app: FastifyInstance, req: FastifyRequest) {
  const dispatch = app.automations.drainRowCreations().catch((err) => req.log.warn({ err }, "Couldn't dispatch a row creation"));
  await Promise.race([dispatch, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
}
