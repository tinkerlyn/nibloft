import { confirmedItem, sameEpoch } from "../ink/sync/snapshot";
import {
  base64ToBytes,
  compareByOrder,
  isCanonicalId,
  isOrderKey,
  SURFACE_LIMITS,
  validatePaper,
  validatePayload,
  validateStrokeBytes,
  type SurfaceItem,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfacePageType,
} from "../reuse/surface";
import { DownloadFailure } from "./wire";

const encoder = new TextEncoder();
const cost = (s: string) => encoder.encode(s).length;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number) => count(n) && n > 0;
export const maxStage = 48 * 1024 ** 2;
const maxPages = 1024;
const invalid = (): never => {
  throw new DownloadFailure("integrity");
};

function liveScopes(m: SurfaceManifest, kind: SurfacePageType, id: string, generation: string) {
  const board = kind === "whiteboard";
  if (
    !m ||
    m.pageId !== id ||
    m.pageType !== kind ||
    m.schemaVersion !== 1 ||
    m.epoch?.incarnation !== generation ||
    !positive(m.epoch.generation) ||
    !positive(m.seq) ||
    !count(m.lowWater) ||
    m.lowWater > m.seq ||
    typeof m.actions?.edit !== "boolean" ||
    !positive(m.limits?.opsPerRequest) ||
    !Array.isArray(m.itemTypes) ||
    !Array.isArray(m.scopes) ||
    m.scopes.length > (board ? 1 : SURFACE_LIMITS.retainedSheets)
  )
    invalid();
  const ids = new Set<string>();
  for (const [index, s] of m.scopes.entries()) {
    if (
      !s ||
      !isCanonicalId(s.id) ||
      ids.has(s.id) ||
      !isOrderKey(s.order) ||
      (index && compareByOrder(m.scopes[index - 1]!, s) >= 0) ||
      !positive(s.rev) ||
      !positive(s.seq) ||
      s.seq > m.seq ||
      !count(s.itemSeq) ||
      s.itemSeq > m.seq ||
      !count(s.itemCount) ||
      (s.itemCount > 0 && !s.itemSeq) ||
      s.itemCount > (board ? SURFACE_LIMITS.boardItems : SURFACE_LIMITS.sheetItems) ||
      (s.deletedAt !== null && (typeof s.deletedAt !== "string" || !Number.isFinite(Date.parse(s.deletedAt)))) ||
      (board
        ? s.kind !== "board" || s.id !== id || s.height !== null || s.paper !== null
        : s.kind !== "sheet" ||
          typeof s.height !== "number" ||
          !(s.height >= 100 && s.height <= 10000) ||
          Math.round(s.height * 100) / 100 !== s.height ||
          !validatePaper(s.paper).ok)
    )
      invalid();
    ids.add(s.id);
  }
  const live = m.scopes.filter((s) => s.deletedAt === null);
  if (!live.length || live.length > SURFACE_LIMITS.notebookSheets) invalid();
  return live;
}

function itemRow(item: SurfaceItem, scope: string) {
  if (
    !item ||
    !isCanonicalId(item.id) ||
    item.scopeId !== scope ||
    !positive(item.rev) ||
    !isOrderKey(item.order) ||
    typeof item.type !== "string" ||
    !item.type ||
    typeof item.payload !== "object" ||
    !item.payload ||
    Array.isArray(item.payload)
  )
    invalid();
  // A stroke must be whole: the canvas decodes it. Other kinds are kept as the server sent them, like a type this
  // version doesn't know: a newer version may add a shape kind or change a field, and the board shows what it can't
  // draw as a placeholder and never changes it (src/ink/objects/kinds.ts `objectKind`), as the live pull keeps them.
  if (item.type === "stroke" && !validatePayload("stroke", item.payload).ok) invalid();
  const { id, scopeId, type, order, rev, payload } = confirmedItem(item);
  if (type === "stroke") {
    const bytes = base64ToBytes(payload.data as string);
    if (!bytes || !validateStrokeBytes(bytes).ok) invalid();
  }
  return { id, scope_id: scopeId, type, ord: order, rev, payload: JSON.stringify(payload) };
}

export type ItemRow = ReturnType<typeof itemRow>;
export type SurfaceRead = <T>(suffix: string) => Promise<{ data: T; etag: string | null }>;

// Full reads are not historical snapshots. An item can move forward in the
// continuation, or disappear entirely. Require an unchanged enclosing head,
// every live count and a final cursor at that exact head, or retry via R04.
export async function surfaceSnapshot(read: SurfaceRead, kind: SurfacePageType, id: string, generation: string) {
  const { data: manifest, etag } = await read<SurfaceManifest>("/manifest");
  const live = liveScopes(manifest, kind, id, generation);
  if ("authoredSheets" in manifest || "incompleteSheets" in manifest) invalid();
  const head = JSON.stringify(manifest);
  const items = new Map<string, ItemRow>();
  const cursors = [];
  const pageBytes = cost(id);
  let bytes = pageBytes + cost(head) + cost(etag ?? "");
  let pages = 0;
  for (const scope of live) {
    const seen = new Set<string>();
    const start = items.size;
    let query = "";
    for (;;) {
      if (++pages > maxPages) invalid();
      const { data: page } = await read<SurfaceItemsPage>(`/scopes/${scope.id}/items${query}`);
      if (
        !page ||
        page.scopeId !== scope.id ||
        !page.epoch ||
        !sameEpoch(page.epoch, manifest.epoch) ||
        ("pageId" in page && page.pageId !== id) ||
        page.mode !== "full" ||
        !Array.isArray(page.items) ||
        page.items.length > SURFACE_LIMITS.itemsPerPage ||
        !Array.isArray(page.deleted) ||
        page.deleted.length
      )
        invalid();
      for (const item of page.items) {
        const row = itemRow(item, scope.id);
        if (items.has(row.id) || items.size - start >= scope.itemCount) invalid();
        bytes += pageBytes + cost(row.id) + cost(row.scope_id) + cost(row.type) + cost(row.ord) + 8 + cost(row.payload);
        if (bytes > maxStage) invalid();
        items.set(row.id, row);
      }
      if (page.next === null) {
        if (page.cursor !== manifest.seq || items.size - start !== scope.itemCount) invalid();
        cursors.push({ scope_id: scope.id, cursor: page.cursor, incarnation: generation, generation: manifest.epoch.generation });
        bytes += pageBytes + cost(scope.id) + cost(generation) + 16;
        if (bytes > maxStage) invalid();
        break;
      }
      if (page.cursor !== null || !page.items.length || typeof page.next !== "string" || !page.next || page.next.length > 2048 || seen.has(page.next))
        invalid();
      seen.add(page.next);
      query = "?" + new URLSearchParams({ next: page.next });
    }
  }
  const end = await read<SurfaceManifest>("/manifest");
  if (JSON.stringify(end.data) !== head) invalid();
  return { manifest, head, etag, items, cursors, bytes };
}
