import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { indexCatalogTitle } from "../../src/search/indexing";
import type { Task, WriteTransaction } from "../../src/storage";
import { frameKey } from "../../src/sync/catalog";

/** Seed the catalog and title rows written by replicas from before space administration. */
export function* seedHistoricalCatalog(tx: WriteTransaction, frames: readonly MobileCatalogEntry[], incarnation: string, readAt: number): Task<void> {
  for (const frame of frames) {
    const key = frameKey(frame);
    yield* tx.run({ table: "sync_frames", key }, "INSERT INTO sync_frames VALUES (?, ?)", [key, JSON.stringify(frame)]);
    if (frame.type === "page") yield* indexCatalogTitle(tx, frame);
  }
  const watermark = { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43), readAt };
  yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES (1, ?, NULL, 'session', NULL)", [JSON.stringify(watermark)]);
}
