import { A4_PORTRAIT, SURFACE_LIMITS, type SurfaceManifest, type SurfacePageType } from "../../reuse/surface";
import type { Task, WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";

export function* seedSurface(tx: WriteTransaction, id: string, type: SurfacePageType): Task<void> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset) throw new Error("Refresh the account before creating a surface.");
  const board = type === "whiteboard";
  const createdAt = new Date().toISOString();
  const head: SurfaceManifest & { authoredSheets: string[] } = {
    pageId: id,
    pageType: type,
    schemaVersion: 1,
    epoch: { incarnation: catalog.watermark.incarnation, generation: 1 },
    seq: 0,
    lowWater: 0,
    scopes: [{
      id,
      kind: board ? "board" : "sheet",
      order: "a0",
      height: board ? null : A4_PORTRAIT.height,
      paper: board ? null : { kind: "ruled", spacing: 33.33 },
      rev: 1,
      seq: 0,
      itemSeq: 0,
      itemCount: 0,
      createdAt,
      updatedAt: createdAt,
      deletedAt: null,
    }],
    actions: { edit: true },
    itemTypes: [],
    limits: SURFACE_LIMITS,
    authoredSheets: [id],
  };
  yield* tx.run({ table: "surface_ink_heads", key: id },
    "INSERT OR IGNORE INTO surface_ink_heads(page_id, manifest, etag) VALUES (?, ?, NULL)", [id, JSON.stringify(head)]);
}
