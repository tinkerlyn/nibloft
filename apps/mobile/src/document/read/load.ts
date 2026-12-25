import * as Y from "yjs";
import { readReferenceDocument } from "../../library/document";
import type { DownloadQueue } from "../../downloads/queue";
import { locate, readPath, type Place } from "../places";
import { readBlocks, type ReadBlock } from "./model";

type Queue = Pick<DownloadQueue, "readDocument">;
/** `version`: the body's, for card previews; `shown`: what the blocks show (`DownloadQueue.readDocument`). */
export type LoadedDocument = { version: string; shown: string; blocks: readonly ReadBlock[] };

// Parsing a long Document takes tens of milliseconds; reopening a recent page reuses its blocks.
const cache = new WeakMap<Queue, Map<string, LoadedDocument>>();
const CACHED_PAGES = 6;

/** Keeps each block that reads as before, so that a page others type on draws only what they changed. */
function keepUnchanged(before: readonly ReadBlock[], after: readonly ReadBlock[]): readonly ReadBlock[] {
  const known = new Map(before.map((block) => [block.key, block]));
  return after.map((block) => {
    const old = known.get(block.key);
    return old && JSON.stringify(old) === JSON.stringify(block) ? old : block;
  });
}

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
  const blocks = readBlocks(doc, issuer);
  const loaded = { version: snapshot.version, shown: snapshot.shown, blocks: cached ? keepUnchanged(cached.blocks, blocks) : blocks };
  pages.delete(key);
  if (pages.size >= CACHED_PAGES) pages.delete(pages.keys().next().value!);
  pages.set(key, loaded);
  return loaded;
}

/**
 * The path of a place in the copy of the page on screen (`shown` of its `LoadedDocument`), or undefined when that copy
 * does not hold it or is no longer the one stored. A place can be a Yjs ID, which the read view's blocks do not keep:
 * the body is decoded once more for it.
 */
export async function findPlace(queue: Queue, pageId: string, shown: string, place: Place): Promise<string | undefined> {
  const snapshot = await queue.readDocument(pageId);
  if (snapshot?.shown !== shown) return;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, snapshot.body);
    const element = locate(doc, place);
    return element && readPath(element);
  } catch {
    return;
  } finally {
    doc.destroy();
  }
}
