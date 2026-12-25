import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import {
  A4_PORTRAIT,
  KNOWN_ITEM_TYPES,
  SURFACE_LIMITS,
  type SurfaceActions,
  type SurfaceBodyDescriptor,
  type SurfaceEpoch,
  type SurfaceItem,
  type SurfaceScope,
} from "@nibloft/surface";
import { atLeast, t, type PageRole } from "@nibloft/shared";
import { currentTokenScope } from "./api-tokens.js";
import type { DbLike } from "./db/index.js";
import { pages, surfaceHeads, surfaceItems, surfaceScopes, syncInstance } from "./db/schema.js";
import { HttpError } from "./http.js";
import { registerJsonBodyCreator, unsupportedPageType } from "./page-types.js";
import { checkSurfaceStorageGrowth } from "./storage-quota.js";
import { isMeteredSurfaceItem, itemStorageBytes } from "./surface-payload.js";

export type Head = typeof surfaceHeads.$inferSelect;
export type Scope = typeof surfaceScopes.$inferSelect;
export type Item = typeof surfaceItems.$inferSelect;
type Page = typeof pages.$inferSelect;
export const RETENTION_MS = SURFACE_LIMITS.retentionDays * 86_400_000;

export const idBytes = (id: string) => Buffer.from(id.replaceAll("-", ""), "hex");
export const itemId = (bytes: Buffer) => {
  const hex = bytes.toString("hex");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
};

export function nextSurfaceNumber(value: number) {
  if (!Number.isSafeInteger(value + 1)) throw new Error("Surface sequence or revision overflow");
  return value + 1;
}

export const invalidSurfaceInput = () => new HttpError(400, "invalid_input", t("error.invalidInput"));

export function surfaceIncarnation(db: DbLike) {
  return db.select({ incarnation: syncInstance.incarnation }).from(syncInstance).where(eq(syncInstance.id, 1)).get()!.incarnation;
}

export function surfaceEpoch(db: DbLike, head: Head): SurfaceEpoch {
  return { incarnation: surfaceIncarnation(db), generation: head.generation };
}

export function surfaceHead(db: DbLike, page: Pick<Page, "id" | "kind" | "pageType">, log?: { error: (context: object, message: string) => void }) {
  if (page.pageType !== "notebook" && page.pageType !== "whiteboard") throw unsupportedPageType(page);
  const head = db.select().from(surfaceHeads).where(eq(surfaceHeads.pageId, page.id)).get();
  if (!head || head.pageType !== page.pageType) {
    log?.error({ pageId: page.id }, "Surface page lacks its matching head");
    throw new HttpError(409, "surface_body_unavailable", t("error.surfaceBodyUnavailable"));
  }
  return head;
}

export function surfaceActions(page: Pick<Page, "locked">, role: PageRole): SurfaceActions {
  if (currentTokenScope()?.readOnly) return { edit: false, reason: "read_only_token" };
  if (!atLeast(role, "editor")) return { edit: false, reason: "role" };
  return page.locked ? { edit: false, reason: "locked" } : { edit: true };
}

export function surfaceDescriptor(
  db: DbLike,
  page: Pick<Page, "id" | "kind" | "pageType" | "locked">,
  role: PageRole,
  log: NonNullable<Parameters<typeof surfaceHead>[2]>,
  base = "/api/pages/" + page.id + "/surface",
  manifest = base,
): SurfaceBodyDescriptor {
  const head = surfaceHead(db, page, log);
  return {
    pageType: head.pageType,
    schemaVersion: head.schemaVersion,
    epoch: surfaceEpoch(db, head),
    seq: head.seq,
    surface: {
      manifest,
      items: base + "/scopes/{scopeId}/items",
      ops: base + "/ops",
      scopeCount: head.liveScopes,
      itemCount: head.liveItems,
      boardScopeId: head.pageType === "whiteboard" ? page.id : null,
    },
    actions: { read: true, ...surfaceActions(page, role) },
  };
}

function createSurfaceBody(db: DbLike, page: Page, initialSheetId?: string) {
  const pageType = page.pageType as Head["pageType"];
  const now = new Date();
  const head = db
    .insert(surfaceHeads)
    .values({
      pageId: page.id,
      pageType,
      seq: 1,
      liveScopes: 1,
      retainedScopes: 1,
      issuedScopes: 1,
      updatedAt: now,
    })
    .returning({ pk: surfaceHeads.pk })
    .get();
  const board = pageType === "whiteboard";
  db.insert(surfaceScopes)
    .values({
      head: head.pk,
      id: board ? page.id : (initialSheetId ?? randomUUID()),
      kind: board ? "board" : "sheet",
      orderKey: "a0",
      height: board ? null : A4_PORTRAIT.height,
      paper: board ? null : { kind: "ruled", spacing: 33.33 },
      rev: 1,
      seq: 1,
      createdBy: page.createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

registerJsonBodyCreator("notebook", createSurfaceBody);
registerJsonBodyCreator("whiteboard", createSurfaceBody);

export function readScope(db: DbLike, head: number, id: string) {
  return db
    .select()
    .from(surfaceScopes)
    .where(and(eq(surfaceScopes.head, head), eq(surfaceScopes.id, id)))
    .get();
}

export function readItem(db: DbLike, head: number, id: string) {
  return db
    .select()
    .from(surfaceItems)
    .where(and(eq(surfaceItems.head, head), eq(surfaceItems.id, idBytes(id))))
    .get();
}

export function scopesInOrder(db: DbLike, head: number, live: boolean) {
  return db
    .select()
    .from(surfaceScopes)
    .where(and(eq(surfaceScopes.head, head), live ? isNull(surfaceScopes.deletedAt) : undefined))
    .orderBy(asc(surfaceScopes.orderKey), asc(surfaceScopes.id))
    .all();
}

function pick(value: Record<string, unknown>, fields: string[]) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
}

export function wireScope(row: Scope, publicLink: boolean): SurfaceScope {
  return {
    id: row.id,
    kind: row.kind,
    order: row.orderKey,
    height: row.height,
    paper: (publicLink && row.paper ? pick(row.paper, ["kind", "spacing", "color", "margin"]) : row.paper) as SurfaceScope["paper"],
    rev: row.rev,
    seq: row.seq,
    itemSeq: row.itemSeq,
    itemCount: row.liveItems,
    ...(!publicLink && { createdBy: row.createdBy }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
  };
}

const PUBLIC_FIELDS: Record<(typeof KNOWN_ITEM_TYPES)[number], string[]> = {
  stroke: ["data", "transform"],
  text: ["x", "y", "text", "size", "color", "width", "align"],
  sticky: ["rect", "text", "color", "size"],
  shape: ["shape", "from", "to", "rect", "stroke", "fill", "heads"],
};

export function wireItem(row: Item, scopeId: string, publicLink: boolean): SurfaceItem {
  if (!row.payload || row.minX === null || row.minY === null || row.maxX === null || row.maxY === null) {
    throw new Error("Surface item lacks live content");
  }
  let payload = row.data ? { ...row.payload, data: row.data.toString("base64") } : row.payload;
  if (publicLink) {
    payload = pick(payload, PUBLIC_FIELDS[row.type as keyof typeof PUBLIC_FIELDS]);
    if (row.type === "shape") payload.stroke = pick(payload.stroke as Record<string, unknown>, ["color", "width"]);
  }
  return {
    id: itemId(row.id),
    scopeId,
    type: row.type,
    order: row.orderKey,
    rev: row.rev,
    payload,
    bounds: [row.minX, row.minY, row.maxX, row.maxY],
    ...(!publicLink && { createdBy: row.createdBy }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function copySurface(db: DbLike, source: Pick<Page, "id" | "kind" | "pageType">, pageId: string, actor: string) {
  const original = surfaceHead(db, source);
  const now = new Date();
  const head = db.insert(surfaceHeads).values({ pageId, pageType: original.pageType, updatedAt: now }).returning({ pk: surfaceHeads.pk }).get();
  const scopes = scopesInOrder(db, original.pk, true);
  let seq = 0;
  let liveItems = 0;
  let retainedBytes = 0;
  let drawingBytes = 0;
  for (const scope of scopes) {
    const created = db
      .insert(surfaceScopes)
      .values({
        head: head.pk,
        id: scope.kind === "board" ? pageId : randomUUID(),
        kind: scope.kind,
        orderKey: scope.orderKey,
        paper: scope.paper,
        height: scope.height,
        rev: 1,
        seq: ++seq,
        liveItems: scope.liveItems,
        liveBytes: scope.liveBytes,
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ pk: surfaceScopes.pk })
      .get();
    const rows = db
      .select()
      .from(surfaceItems)
      .where(and(eq(surfaceItems.head, original.pk), eq(surfaceItems.scope, scope.pk), isNull(surfaceItems.deletedAt)))
      .orderBy(asc(surfaceItems.orderKey), asc(surfaceItems.id))
      .all();
    for (const row of rows) {
      db.insert(surfaceItems)
        .values({
          ...row,
          head: head.pk,
          scope: created.pk,
          id: idBytes(randomUUID()),
          rev: 1,
          seq: ++seq,
          createdBy: actor,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (isMeteredSurfaceItem(row.type)) drawingBytes += itemStorageBytes(row.payload, row.data);
    }
    if (rows.length) db.update(surfaceScopes).set({ itemSeq: seq }).where(eq(surfaceScopes.pk, created.pk)).run();
    liveItems += rows.length;
    retainedBytes += scope.liveBytes;
  }
  checkSurfaceStorageGrowth(db, pageId, actor, [{ accountId: actor, at: now, bytes: drawingBytes }]);
  if (!scopes.length || (original.pageType === "whiteboard" && scopes.length !== 1)) throw new Error("Cannot copy an invalid surface");
  db.update(surfaceHeads)
    .set({
      seq,
      liveScopes: scopes.length,
      liveItems,
      retainedBytes,
      retainedScopes: scopes.length,
      issuedItems: liveItems,
      issuedScopes: scopes.length,
      textDirty: true,
    })
    .where(eq(surfaceHeads.pk, head.pk))
    .run();
}
