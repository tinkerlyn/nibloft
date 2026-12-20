import { readReferenceDocument } from "../../library/document";
import type { DownloadQueue } from "../../downloads/queue";
import { readBlocks, type ReadBlock } from "./model";

type Queue = Pick<DownloadQueue, "readDocument">;
/** `version`: the body's, for card previews; `shown`: what the blocks show (`DownloadQueue.readDocument`). */
export type LoadedDocument = { version: string; shown: string; blocks: readonly ReadBlock[] };

// Parsing a long Document takes tens of milliseconds; reopening a recent page reuses its blocks.
const cache = new WeakMap<Queue, Map<string, LoadedDocument>>();
const CACHED_PAGES = 6;

/**
 * The blocks of a downloaded Document, or null when this iPad has no readable copy.
 *
 * The body is the verified Yjs snapshot the download queue keeps for offline use (`download_pages.body`), with the
 * page's unsent editor rows on top while it has any (`DownloadQueue.readDocument`); this reads nothing from the
 * network. A body that cannot be decoded reads as null rather than as an empty page.
 */
export async function loadDocument(queue: Queue, pageId: string, issuer?: string): Promise<LoadedDocument | null> {
  const snapshot = await queue.readDocument(pageId);
  if (!snapshot) return null;
  let pages = cache.get(queue);
  if (!pages) cache.set(queue, (pages = new Map()));
  const key = JSON.stringify([issuer, pageId]);
  const cached = pages.get(key);
  if (cached?.shown === snapshot.shown) return cached;
  const doc = readReferenceDocument(snapshot.body);
  if (!doc) return null;
  const loaded = { version: snapshot.version, shown: snapshot.shown, blocks: readBlocks(doc, issuer) };
  pages.delete(key);
  if (pages.size >= CACHED_PAGES) pages.delete(pages.keys().next().value!);
  pages.set(key, loaded);
  return loaded;
}
