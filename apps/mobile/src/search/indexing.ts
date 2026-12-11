import type { MobileCatalogEntry } from "../reuse/contracts";
import type { Replica, Task, WriteTransaction } from "../storage";
import { storageTransaction } from "../storage/transaction";
import { indexableDocument, type DocumentPassage } from "./document";
import { purgeBatchSize } from "./migration";
import { fold, searchMask } from "./text";

export type EntrySource = { pageId: string; kind: "catalog" | "document" | "row" | "annotation" };
export type IndexEntry = { key: string; text: string; locator?: { block?: string; file?: string; annotation?: string } };

function* clearBackfill(tx: WriteTransaction, { pageId, kind }: EntrySource): Task<void> {
  if (kind === "catalog" || kind === "document") {
    yield* tx.run({ table: "search_backfill", key: pageId }, "DELETE FROM search_backfill WHERE source = ? AND page_id = ?", [kind, pageId]);
  }
}

/** Call in the same replica write that removes content for this source. */
export function* removeEntries(tx: WriteTransaction, source: EntrySource): Task<void> {
  const { pageId, kind } = source;
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: "removed:" + pageId },
    "DELETE FROM replica_search_entries WHERE page_id = ? AND source = ?",
    [pageId, kind],
  );
  if (kind === "document") yield* tx.run({ table: "search_links", key: pageId }, "DELETE FROM search_links WHERE page_id = ?", [pageId]);
  yield* clearBackfill(tx, source);
}

const cleanText = (text: string) => text.normalize("NFC").replace(/[\x00-\x02]/g, " ");

/** Replace one source on an authorized page, inside the write that publishes it. */
export function* indexEntries(tx: WriteTransaction, source: EntrySource, entries: readonly IndexEntry[]): Task<void> {
  const { pageId, kind } = source;
  const writer = storageTransaction(tx);
  const change = { table: "replica_search_entries", key: pageId };
  const existing = new Map(
    (yield* tx.all<{ entry_key: string; original: string; locator: string | null }>(
      "SELECT entry_key, original, locator FROM replica_search_entries WHERE page_id = ? AND source = ?",
      [pageId, kind],
    )).map((entry) => [entry.entry_key, entry]),
  );
  const changed = [];
  for (const { key, text, locator } of entries) {
    const entryKey = kind + ":" + key;
    const original = cleanText(text);
    const location = locator ? JSON.stringify(locator) : null;
    const previous = existing.get(entryKey);
    existing.delete(entryKey);
    if (previous?.original === original && previous.locator === location) continue;
    const folded = fold(original);
    changed.push([entryKey, folded, original, location, searchMask(folded)]);
  }
  if (existing.size) {
    yield* writer.runInternal(change, "DELETE FROM replica_search_entries WHERE page_id = ? AND entry_key IN (SELECT value FROM json_each(?))", [
      pageId,
      JSON.stringify([...existing.keys()]),
    ]);
  }
  for (let i = 0; i < changed.length; i += 100) {
    yield* writer.runInternal(
      change,
      `INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, locator, search_mask)
       SELECT ?, ?, ?, value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4 FROM json_each(?) WHERE true
       ON CONFLICT(page_id, entry_key) DO UPDATE SET source = excluded.source, is_title = excluded.is_title, text = excluded.text, original = excluded.original,
         locator = excluded.locator, search_mask = excluded.search_mask`,
      [pageId, kind, kind === "catalog" ? 1 : 0, JSON.stringify(changed.slice(i, i + 100))],
    );
  }
  yield* clearBackfill(tx, source);
}

export function* indexDocumentEntries(tx: WriteTransaction, pageId: string, passages: readonly DocumentPassage[], targets?: readonly string[]): Task<void> {
  if (targets) {
    yield* tx.run({ table: "discovery_links", key: pageId }, "DELETE FROM discovery_links WHERE page_id = ?", [pageId]);
    if (targets.length) {
      yield* tx.run(
        { table: "discovery_links", key: pageId },
        `INSERT INTO discovery_links SELECT ?, j.value FROM json_each(?) j
         JOIN sync_frames f ON f.key = 'page:' || j.value`,
        [pageId, JSON.stringify(targets)],
      );
    }
  }
  const ids = new Set(passages.flatMap(({ parts }) => parts.flatMap((part) => (typeof part === "string" ? [] : [part.pageId]))));
  const readable = new Map(
    ids.size
      ? (yield* tx.all<{ id: string; title: string }>(
          `SELECT j.value AS id, f.frame ->> 'title' AS title
         FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value`,
          [JSON.stringify([...ids])],
        )).map(({ id, title }) => [id, title])
      : [],
  );
  const entries: IndexEntry[] = [];
  // The downloaded body can mention an unreadable target. Keep the opaque dependency in the
  // search ledger so discovery can rebuild its authorized edge if that target later arrives.
  const links: [string, string][] = (targets ?? []).map((target) => ["discovery", target]);
  for (const { key, locator, parts } of passages) {
    const targets = new Set<string>();
    const text = parts
      .map((part) => {
        if (typeof part === "string") return part;
        targets.add(part.pageId);
        return readable.get(part.pageId) ?? " ";
      })
      .join("")
      .replace(/\n{2,}/g, "\n");
    if (text.trim()) {
      // The overlap covers a 200-character query without returning entire long blocks from SQLite.
      const chars = Array.from(text);
      for (let from = 0; from < chars.length; from += 1_000) {
        const chunk = JSON.stringify([key, from]);
        entries.push({ key: chunk, text: chars.slice(from, from + 1_200).join(""), locator });
        for (const target of targets) links.push(["document:" + chunk, target]);
        if (from + 1_200 >= chars.length) break;
      }
    } else {
      for (const target of targets) links.push(["document:" + JSON.stringify([key, 0]), target]);
    }
  }
  yield* indexEntries(tx, { pageId, kind: "document" }, entries);
  yield* tx.run({ table: "search_links", key: pageId }, "DELETE FROM search_links WHERE page_id = ?", [pageId]);
  if (links.length) {
    yield* tx.run({ table: "search_links", key: pageId }, "INSERT INTO search_links SELECT ?, value ->> 0, value ->> 1 FROM json_each(?)", [
      pageId,
      JSON.stringify(links),
    ]);
  }
}

/** Close passages that borrowed a catalog title before publishing the new grant or title. */
export function* refreshLinkedDocuments(tx: WriteTransaction, targets: readonly string[]): Task<void> {
  if (!targets.length) return;
  const ids = JSON.stringify(targets);
  const references = "SELECT l.page_id, l.entry_key FROM json_each(?) j JOIN search_links l ON l.target_id = j.value WHERE l.entry_key <> 'discovery'";
  yield* tx.run({ table: "search_backfill" }, `INSERT OR IGNORE INTO search_backfill SELECT 'document', page_id FROM (${references})`, [ids]);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: "linked-title" },
    `UPDATE replica_search_entries SET source = 'retired', entry_key = 'retired:' || id
     WHERE (page_id, entry_key) IN (${references})`,
    [ids],
  );
}

const purging = new WeakMap<Replica, Promise<void>>();

/** The retired source is the durable deletion ledger. Each write deletes at most one page's slice. */
export function finishSearchPurges(replica: Replica): Promise<void> {
  const existing = purging.get(replica);
  if (existing) return existing;
  const work = (async () => {
    for (;;) {
      const changed = await replica.write(function* (tx) {
        const result = yield* storageTransaction(tx).runInternal(
          { table: "replica_search_entries", key: "retired" },
          `DELETE FROM replica_search_entries WHERE id IN (
             SELECT id FROM replica_search_entries WHERE source = 'retired' AND page_id = (
               SELECT page_id FROM replica_search_entries WHERE source = 'retired' ORDER BY page_id LIMIT 1
             ) LIMIT ${purgeBatchSize}
           )`,
        );
        return result.changes > 0;
      });
      if (!changed) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  })().finally(() => purging.delete(replica));
  purging.set(replica, work);
  return work;
}

export function* indexCatalogTitle(tx: WriteTransaction, frame: Extract<MobileCatalogEntry, { type: "page" }>): Task<void> {
  const text = cleanText(frame.title);
  const folded = fold(text);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: frame.id },
    `INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, search_mask) VALUES (?, 'catalog', 1, 'catalog:title', ?, ?, ?)
     ON CONFLICT(page_id, entry_key) DO UPDATE SET source = excluded.source, is_title = excluded.is_title,
       text = excluded.text, original = excluded.original, search_mask = excluded.search_mask
     WHERE original <> excluded.original OR source <> excluded.source`,
    [frame.id, folded, text, searchMask(folded)],
  );
}

const running = new WeakMap<Replica, Promise<void>>();

/** Upgrade work comes from the migration ledger. Each small batch commits its own progress. */
export function resumeSearchIndex(replica: Replica, active: () => boolean): Promise<void> {
  const existing = running.get(replica);
  if (existing) return existing;
  const work = (async () => {
    await finishSearchPurges(replica);
    while (active()) {
      const pending = await replica.write(function* (tx) {
        if (!active() || replica.restoredFromBackup) return false;
        const [eligible] = yield* tx.all("SELECT 1 FROM sync_catalog WHERE reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)");
        if (!eligible) return false;
        const jobs = yield* tx.all<{ source: "catalog" | "document"; page_id: string; frame: string | null }>(
          `SELECT j.*, f.frame FROM search_backfill j LEFT JOIN sync_frames f ON f.key = 'page:' || j.page_id
           ORDER BY j.source, j.page_id LIMIT 24`,
        );
        for (const { source, page_id: pageId, frame } of jobs) {
          if (!active() || replica.restoredFromBackup) return false;
          if (frame && source === "catalog") yield* indexCatalogTitle(tx, JSON.parse(frame));
          if (frame && source === "document") {
            const [download] = yield* tx.all<{ body: Uint8Array }>(
              `SELECT p.body FROM download_pages p JOIN sync_catalog c ON c.singleton = 1
               AND p.generation = json_extract(c.watermark, '$.incarnation')
               WHERE p.page_id = ? AND p.kind = 'document' AND p.body IS NOT NULL AND p.reason IS NOT 'body_unavailable'
               AND coalesce(json_extract(?, '$.pageType'), 'document') = 'document' AND json_extract(?, '$.kind') <> 'database'`,
              [pageId, frame, frame],
            );
            if (!active() || replica.restoredFromBackup) return false;
            if (download) {
              const { passages, targets } = indexableDocument(download.body);
              yield* indexDocumentEntries(tx, pageId, passages, targets);
            }
          }
          yield* tx.run({ table: "search_backfill", key: pageId }, "DELETE FROM search_backfill WHERE source = ? AND page_id = ?", [source, pageId]);
        }
        return jobs.length === 24;
      });
      if (!pending) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  })().finally(() => running.delete(replica));
  running.set(replica, work);
  return work;
}
