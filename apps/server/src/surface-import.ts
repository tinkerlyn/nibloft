import { randomUUID } from "node:crypto";
import { z } from "zod";
import { t } from "@nibloft/shared";
import { isCanonicalId, isOrderKey, KNOWN_ITEM_TYPES, SURFACE_LIMITS, validatePaper, type CapacityLimit } from "@nibloft/surface";
import type { DbLike } from "./db/index.js";
import { pages, surfaceHeads, surfaceItems, surfaceScopes } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { nextPosition } from "./pages.js";
import { assertMayHaveChildren, assertPageTypeCreatable } from "./page-types.js";
import { CAN_CREATE_ROOT_PAGES, requirePageRole, requireWorkspaceRole } from "./permissions.js";
import { checkSurfaceStorageGrowth } from "./storage-quota.js";
import { SURFACE_ARCHIVE_MAX_BYTES, SURFACE_ARCHIVE_VERSION } from "./surface-export.js";
import { isMeteredSurfaceItem, itemStorageBytes, validatedPayload } from "./surface-payload.js";
import { idBytes, invalidSurfaceInput } from "./surface-store.js";

export const invalidSurfaceArchive = invalidSurfaceInput;
export const unsupportedSurfaceLayout = () => new HttpError(400, "unsupported_surface_layout", t("error.invalidInput"));

const date = z.iso.datetime({ precision: 3 }).refine((value) => Number.isFinite(Date.parse(value)));
const sourceId = z.string().refine(isCanonicalId);
const order = z.string().refine(isOrderKey);
const archiveHeader = z.strictObject({
  format: z.literal("nibloft-surface"),
  version: z.literal(SURFACE_ARCHIVE_VERSION),
  pageId: sourceId,
  pageType: z.enum(["notebook", "whiteboard"]),
  title: z.string().max(10_000),
  exportedAt: date,
  scopes: z.array(z.unknown()),
  items: z.array(z.unknown()),
});
const archiveScope = z.strictObject({
  id: sourceId,
  kind: z.enum(["sheet", "board"]),
  order,
  height: z
    .number()
    .min(100)
    .max(10_000)
    .refine((value) => Math.round(value * 100) / 100 === value)
    .nullable(),
  paper: z.unknown(),
});
const archiveItem = z.strictObject({
  id: sourceId,
  scopeId: sourceId,
  type: z.string().min(1).max(100),
  order,
  payload: z.unknown(),
  createdAt: date,
});

type ImportedItem = Omit<typeof surfaceItems.$inferInsert, "head" | "scope" | "id" | "rev" | "seq" | "createdBy" | "updatedAt"> & { sourceId: string };
type ImportedScope = Pick<typeof surfaceScopes.$inferInsert, "kind" | "height" | "paper"> & {
  sourceId: string;
  orderKey: string;
  bytes: number;
  items: ImportedItem[];
};

export type ImportedSurface = Pick<z.infer<typeof archiveHeader>, "pageId" | "pageType" | "title"> & {
  scopes: ImportedScope[];
  bytes: number;
  drawingBytes: number;
  itemCount: number;
  textDirty: boolean;
};

function limitExceeded(limit: CapacityLimit): never {
  throw new HttpError(409, "limit_exceeded", t("error.surfaceLimit"), { limit });
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareRecords = (a: { orderKey: string; sourceId: string }, b: typeof a) => compare(a.orderKey, b.orderKey) || compare(a.sourceId, b.sourceId);

export function parseSurfaceArchive(raw: unknown): ImportedSurface {
  if (
    raw &&
    typeof raw === "object" &&
    "format" in raw &&
    raw.format === "nibloft-surface" &&
    "version" in raw &&
    Number.isInteger(raw.version) &&
    raw.version !== SURFACE_ARCHIVE_VERSION
  ) {
    throw new HttpError(400, "unsupported_surface_version", t("error.surfaceUnsupportedVersion"), { version: raw.version });
  }
  const header = archiveHeader.safeParse(raw);
  if (!header.success) throw invalidSurfaceArchive();
  const { pageId, pageType, title } = header.data;
  const board = pageType === "whiteboard";
  if (!header.data.scopes.length || (board && header.data.scopes.length !== 1)) throw invalidSurfaceArchive();
  if (header.data.scopes.length > SURFACE_LIMITS.notebookSheets) limitExceeded("notebookSheets");
  if (header.data.items.length > SURFACE_LIMITS.issuedItemIds) limitExceeded("issuedItemIds");

  const scopes = new Map<string, ImportedScope>();
  for (const rawScope of header.data.scopes) {
    const parsed = archiveScope.safeParse(rawScope);
    if (!parsed.success) throw invalidSurfaceArchive();
    const { id, kind, order, height, paper } = parsed.data;
    if (scopes.has(id)) throw invalidSurfaceArchive();
    const value = validatePaper(paper);
    if (board ? id !== pageId || kind !== "board" || height !== null || paper !== null : kind !== "sheet" || height === null || !value.ok) {
      throw invalidSurfaceArchive();
    }
    scopes.set(id, { sourceId: id, kind, orderKey: order, height, paper: value.ok ? value.value : null, bytes: 0, items: [] });
  }

  const itemIds = new Set<string>();
  let bytes = 0;
  let drawingBytes = 0;
  let textDirty = false;
  for (const rawItem of header.data.items) {
    const parsed = archiveItem.safeParse(rawItem);
    if (!parsed.success) throw invalidSurfaceArchive();
    const { id, scopeId, type, order, payload, createdAt } = parsed.data;
    const scope = scopes.get(scopeId);
    if (!scope || itemIds.has(id)) throw invalidSurfaceArchive();
    itemIds.add(id);
    const knownType = KNOWN_ITEM_TYPES.find((known) => known === type);
    if (!knownType) throw new HttpError(400, "unsupported_item_type", t("error.surfaceUnsupportedItem"), { itemType: type });
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw invalidSurfaceArchive();
    const checked = validatedPayload(knownType, payload as Record<string, unknown>);
    if (!checked.ok) {
      if (checked.code === "too_large") throw new HttpError(413, "too_large", t("error.surfaceLimit"));
      throw invalidSurfaceArchive();
    }
    const {
      bounds: [minX, minY, maxX, maxY],
      payload: stored,
      data,
    } = checked.value;
    const size = itemStorageBytes(stored, data);
    scope.bytes += size;
    bytes += size;
    if (isMeteredSurfaceItem(type)) drawingBytes += size;
    else textDirty = true;
    scope.items.push({ sourceId: id, type, orderKey: order, payload: stored, data, minX, minY, maxX, maxY, createdAt: new Date(createdAt) });
    const itemLimit = board ? "boardItems" : "sheetItems";
    const byteLimit = board ? "boardBytes" : "sheetBytes";
    if (scope.items.length > SURFACE_LIMITS[itemLimit]) limitExceeded(itemLimit);
    if (scope.bytes > SURFACE_LIMITS[byteLimit]) limitExceeded(byteLimit);
    if (bytes > SURFACE_LIMITS.pageBytes) limitExceeded("pageBytes");
  }
  const ordered = [...scopes.values()].sort(compareRecords);
  for (const scope of ordered) scope.items.sort(compareRecords);
  return { pageId, pageType, title, scopes: ordered, bytes, drawingBytes, itemCount: itemIds.size, textDirty };
}

export function assertSurfaceArchiveSize(bytes: number) {
  if (bytes > SURFACE_ARCHIVE_MAX_BYTES) throw new HttpError(413, "too_large", t("error.surfaceLimit"));
}

export function readSurfaceArchive(bytes: Buffer) {
  assertSurfaceArchiveSize(bytes.length);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidSurfaceArchive();
  }
  return parseSurfaceArchive(raw);
}

export function surfaceImportTarget(db: DbLike, { userId, workspaceId, parentId }: { userId: string; workspaceId: string; parentId: string | null }) {
  if (!parentId) {
    requireWorkspaceRole(db, userId, workspaceId, CAN_CREATE_ROOT_PAGES);
    return "page";
  }
  const { page } = requirePageRole(db, userId, parentId, "editor");
  if (page.workspaceId !== workspaceId || (page.kind !== "page" && page.kind !== "database")) throw notFound();
  assertMayHaveChildren(page);
  return page.kind === "database" ? "row" : "page";
}

/** Assign IDs in sort order so equal order keys still read in the original order. */
const orderedIds = (count: number) => Array.from({ length: count }, () => randomUUID()).sort();

/** Publish a new head and its live scopes. Call inside the transaction that creates the page. */
export function insertSurfaceArchive(db: DbLike, pageId: string, userId: string, archive: ImportedSurface) {
  const { pageType, scopes, itemCount, bytes, textDirty } = archive;
  const now = new Date();
  const head = db
    .insert(surfaceHeads)
    .values({
      pageId,
      pageType,
      seq: scopes.length + itemCount,
      liveScopes: scopes.length,
      liveItems: itemCount,
      retainedBytes: bytes,
      retainedScopes: scopes.length,
      issuedItems: itemCount,
      issuedScopes: scopes.length,
      textDirty,
      updatedAt: now,
    })
    .returning({ pk: surfaceHeads.pk })
    .get().pk;
  const scopeIds = orderedIds(scopes.length);
  let seq = 0;
  for (const [i, scope] of scopes.entries()) {
    const scopeSeq = ++seq;
    const scopePk = db
      .insert(surfaceScopes)
      .values({
        head,
        id: scope.kind === "board" ? pageId : scopeIds[i]!,
        kind: scope.kind,
        orderKey: scope.orderKey,
        height: scope.height,
        paper: scope.paper,
        rev: 1,
        seq: scopeSeq,
        itemSeq: scope.items.length ? seq + scope.items.length : 0,
        liveItems: scope.items.length,
        liveBytes: scope.bytes,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ pk: surfaceScopes.pk })
      .get().pk;
    const ids = orderedIds(scope.items.length);
    for (const [index, { sourceId: _sourceId, ...item }] of scope.items.entries()) {
      db.insert(surfaceItems)
        .values({ ...item, head, scope: scopePk, id: idBytes(ids[index]!), rev: 1, seq: ++seq, createdBy: userId, updatedAt: now })
        .run();
    }
  }
}

export function importSingleSurface(db: DbLike, target: { userId: string; workspaceId: string; parentId: string | null }, archive: ImportedSurface) {
  const kind = surfaceImportTarget(db, target);
  assertPageTypeCreatable(db, archive.pageType);
  const { workspaceId, parentId, userId } = target;
  const page = db
    .insert(pages)
    .values({
      id: randomUUID(),
      workspaceId,
      parentId,
      kind,
      pageType: archive.pageType,
      title: archive.title,
      position: nextPosition(db, workspaceId, parentId),
      createdBy: userId,
      ...(kind === "row" && { props: {} }),
    })
    .returning()
    .get();
  insertSurfaceArchive(db, page.id, userId, archive);
  if (kind === "row") settleKeys(db, parentId!, [page.id]);
  checkSurfaceStorageGrowth(db, page.id, userId, [{ accountId: userId, at: new Date(), bytes: archive.drawingBytes }]);
  return page;
}
