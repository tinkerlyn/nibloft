import type { MobileCatalogEntry } from "../reuse/contracts";
import { documentBodySelection } from "../downloads/store";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { oweLogScrub } from "../storage/base/log";
import { storageTransaction } from "../storage/transaction";
import { readSearchedRows } from "../document/edit/shown";
import { documentPageReferenceIds, prosemirrorToText } from "../reuse/search";
import { indexableDocument, projectDocument, type IndexableDocument } from "./document";
import { purgeBatchSize } from "./migration";
import { fold } from "./text";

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
// The page index holds the text as the server's pages_fts does (no normalization: the tokenizer folds it). NUL and
// the extract markers are separators to the tokenizer either way.
const indexedText = (text: string) => text.replace(/[\x00-\x02]/g, " ");

/** Replace one source on an authorized page, inside the write that publishes it. */
export function* indexEntries(tx: WriteTransaction, source: EntrySource, entries: readonly IndexEntry[]): Task<void> {
  const { pageId, kind } = source;
  const writer = storageTransaction(tx);
  const change = { table: "replica_search_entries", key: pageId };
  const existing = new Map(
    (yield* tx.all<{ entry_key: string; original: string; locator: string | null; text: string }>(
      "SELECT entry_key, original, locator, text FROM replica_search_entries WHERE page_id = ? AND source = ?",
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
    // A passage locates a match: its text folded as the web's findText compares a block's text (query.ts, passageOf).
    // The trigram index stored the same, so rows written before the page index are kept.
    const folded = fold(original);
    if (previous?.original === original && previous.locator === location && previous.text === folded) continue;
    changed.push([entryKey, folded, original, location, 0]);
  }
  // New passages first, then the stale ones: a page keeps at least one passage while it has text, so its indexed
  // body is not cleared (and the index not rewritten) by an ordinary edit.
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
  if (existing.size) {
    yield* writer.runInternal(change, "DELETE FROM replica_search_entries WHERE page_id = ? AND entry_key IN (SELECT value FROM json_each(?))", [
      pageId,
      JSON.stringify([...existing.keys()]),
    ]);
  }
  yield* clearBackfill(tx, source);
}

/** The `search_links` entry that names what a page's index holds besides its downloaded body (`staleDocument`). */
const searchedKey = "searched";

/**
 * What a page's index should hold, when it differs from what it holds: the downloaded body with the rows on it that
 * search finds (`readSearchedRows`), under a name (the body's version and the rows' digest) that is stored with the
 * passages. Without a stored name the index holds the body alone. Nothing for a page without a readable body, or one
 * whose rebuild waits in the ledger.
 */
export function* staleDocument(tx: ReadTransaction, pageId: string): Task<{ body: Uint8Array; version: string } | undefined> {
  const [stored] = yield* tx.all<{ version: string; searched: string | null; waits: number }>(
    `SELECT p.version, (SELECT target_id FROM search_links WHERE page_id = p.page_id AND entry_key = '${searchedKey}') AS searched,
       EXISTS (SELECT 1 FROM search_backfill WHERE source = 'document' AND page_id = p.page_id) AS waits ${documentBodySelection}`,
    [pageId],
  );
  if (!stored || stored.waits) return;
  const rows = yield* readSearchedRows(tx, pageId);
  if ((rows ? searchedName(stored.version, rows.rows) : null) === stored.searched) return;
  const [download] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${documentBodySelection}`, [pageId]);
  return download && { ...download, version: stored.version };
}

const searchedName = (version: string | null, rows: string) => `${version ?? ""}+${rows}`;

/**
 * Index a page's downloaded body with the rows on it that search finds (`readSearchedRows`), inside the write that
 * stores the body or follows its rows: read, projected and written in one transaction, so that no lock, Discard or
 * newer body comes between. The page's links in the library stay the downloaded body's. `plain`: the body projected
 * already; "indexed" when the library's links already are this body's.
 */
export function* indexStoredDocument(
  tx: WriteTransaction,
  pageId: string,
  stored: { body: Uint8Array; version: string | null },
  plain?: IndexableDocument | "indexed",
): Task<void> {
  const rows = yield* readSearchedRows(tx, pageId);
  const doc = rows && (yield* rows.layer(stored.body));
  const name = rows && searchedName(stored.version, rows.rows);
  if (!doc) return yield* indexDocumentEntries(tx, pageId, plain && plain !== "indexed" ? plain : indexableDocument(stored.body), name);
  const targets =
    plain === "indexed"
      ? (yield* tx.all<{ target_id: string }>("SELECT target_id FROM search_links WHERE page_id = ? AND entry_key = 'discovery'", [pageId])).map(({ target_id }) => target_id)
      : (plain ?? indexableDocument(stored.body)).targets;
  yield* indexDocumentEntries(tx, pageId, { ...projectDocument(doc), targets }, name);
}

/** The titles of the pages the account can read, from its catalog. */
export function* catalogTitles(tx: ReadTransaction, ids: Iterable<string>): Task<(id: string) => string | undefined> {
  const wanted = [...ids];
  const rows = wanted.length
    ? yield* tx.all<{ id: string; title: string }>(
        "SELECT j.value AS id, f.frame ->> 'title' AS title FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value",
        [JSON.stringify(wanted)],
      )
    : [];
  const titles = new Map(rows.map(({ id, title }) => [id, title]));
  return (id) => titles.get(id);
}

/** `searched`: the name of what `passages` hold besides the downloaded body (`staleDocument`). */
export function* indexDocumentEntries(tx: WriteTransaction, pageId: string, { passages, targets, doc }: IndexableDocument, searched?: string): Task<void> {
  if (targets) {
    // The readable targets. Rewritten only when they changed: a write to the table refreshes the library's links.
    const readableTargets = "SELECT j.value FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value";
    const existing = "SELECT target_id FROM discovery_links WHERE page_id = ?";
    const ids = JSON.stringify(targets);
    const [{ same }] = yield* tx.all<{ same: number }>(
      `SELECT NOT EXISTS (${existing} EXCEPT ${readableTargets}) AND NOT EXISTS (${readableTargets} EXCEPT ${existing}) AS same`,
      [pageId, ids, ids, pageId],
    );
    if (!same) {
      yield* tx.run({ table: "discovery_links", key: pageId }, "DELETE FROM discovery_links WHERE page_id = ?", [pageId]);
      if (targets.length) yield* tx.run({ table: "discovery_links", key: pageId }, `INSERT INTO discovery_links SELECT ?, value FROM (${readableTargets})`, [pageId, ids]);
    }
  }
  const ids = new Set([
    ...passages.flatMap(({ parts }) => parts.flatMap((part) => (typeof part === "string" ? [] : [part.pageId]))),
    ...documentPageReferenceIds(doc),
  ]);
  const pageTitle = yield* catalogTitles(tx, ids);
  const entries: IndexEntry[] = [];
  // The downloaded body can mention an unreadable target. Keep the opaque dependency in the
  // search ledger so discovery can rebuild its authorized edge if that target later arrives.
  const links: [string, string][] = (targets ?? []).map((target) => ["discovery", target]);
  if (searched) links.push([searchedKey, searched]);
  for (const { key, locator, parts } of passages) {
    const targets = new Set<string>();
    const text = parts
      .map((part) => {
        if (typeof part === "string") return part;
        targets.add(part.pageId);
        // As the server's reader text: the page's title while the page is readable, a space otherwise.
        return pageTitle(part.pageId) ?? " ";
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
  // The page's row in the index gets the text the server indexes for it (content_text): the whole body, with the
  // titles of the readable pages it links to. Removing the passages clears it again (triggers of the search migration).
  const body = entries.length ? indexedText(prosemirrorToText(doc, pageTitle).trim()) : "";
  yield* setPageBody(tx, pageId, body);
}

function* hasPageIndex(tx: WriteTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_pages'")).length > 0;
}

/** The body column of a page's row in the index. The row itself follows the page's catalog title (search migration). */
function* setPageBody(tx: WriteTransaction, pageId: string, body: string): Task<void> {
  if (!(yield* hasPageIndex(tx))) return;
  const writer = storageTransaction(tx);
  const change = { table: "replica_search_entries", key: pageId };
  // The same fence as search's documentScope: a current Document download of a page whose body is a Document.
  const [current] = body
    ? yield* tx.all(
        `SELECT 1 FROM download_pages d JOIN sync_catalog c ON c.singleton = 1 AND d.generation = c.watermark ->> 'incarnation'
         JOIN sync_frames f ON f.key = 'page:' || d.page_id
         WHERE d.page_id = ? AND d.kind = 'document' AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'
           AND coalesce(f.frame ->> 'pageType', 'document') = 'document' AND f.frame ->> 'kind' <> 'database'`,
        [pageId],
      )
    : [];
  if (current) yield* writer.runInternal(change, "UPDATE search_pages SET body = ? WHERE page_id = ? AND body IS NOT ?", [body, pageId, body]);
  else yield* writer.runInternal(change, "UPDATE search_pages SET body = '' WHERE page_id = ? AND length(body) > 0", [pageId]);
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

type Runs = WeakMap<Replica, { work: Promise<void>; again: boolean }>;

/**
 * Runs `pass` for a replica, one at a time. A call during a run has it pass once more, so that what a write left in the
 * ledger while the run was ending does not wait for the next one.
 */
function runOnce(runs: Runs, replica: Replica, pass: () => Promise<void>): Promise<void> {
  const existing = runs.get(replica);
  if (existing) {
    existing.again = true;
    return existing.work;
  }
  const run = { work: Promise.resolve(), again: false };
  runs.set(replica, run);
  run.work = (async () => {
    try {
      do {
        run.again = false;
        await pass();
      } while (run.again);
    } finally {
      runs.delete(replica);
    }
  })();
  return run.work;
}

const purging: Runs = new WeakMap();

/**
 * The retired source is the durable deletion ledger. Each write deletes at most one page's slice. Then, if a page's row
 * was removed or its body cleared, the FTS index is rewritten without their words.
 */
export function finishSearchPurges(replica: Replica): Promise<void> {
  return runOnce(purging, replica, async () => {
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
        // The deleted entries' text stays in the log's earlier pages, also for entries the index never held (a database
        // row's body has no search_pages row): paid once, by the scrub at the end.
        if (result.changes) yield* oweLogScrub(tx, { later: true });
        return result.changes > 0;
      });
      if (!changed) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    // Removed pages and cleared bodies leave their words in older FTS segments: rewrite the index without them. Read
    // first, so that nothing is written when there is nothing to scrub.
    if ((await replica.read("SELECT 1 FROM sqlite_schema WHERE name = 'search_scrub'")).length && (await replica.read("SELECT 1 FROM search_scrub")).length) {
      await replica.write(function* (tx) {
        if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_scrub'")).length) return;
        if (!(yield* tx.all("SELECT 1 FROM search_scrub")).length) return;
        const writer = storageTransaction(tx);
        yield* writer.runInternal({ table: "replica_search_entries", key: "retired" }, "INSERT INTO replica_search(replica_search) VALUES ('optimize')");
        yield* writer.runInternal({ table: "replica_search_entries", key: "retired" }, "DELETE FROM search_scrub");
        // The log still holds the index's earlier segments.
        yield* oweLogScrub(tx);
      });
    }
    // After the optimize has committed, outside any write. A reader that keeps the log from being truncated leaves the
    // scrub owed (replica_log_scrub) for the next time this runs and for closing.
    await replica.scrubLog();
  });
}

export function* indexCatalogTitle(tx: WriteTransaction, frame: Extract<MobileCatalogEntry, { type: "page" }>): Task<void> {
  // No place to go to: its items are found, and its projects.
  if (frame.partial) return yield* removeEntries(tx, { pageId: frame.id, kind: "catalog" });
  // The title row is the page's row in the index (same rowid), kept by the search migration's triggers.
  const text = indexedText(frame.title);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: frame.id },
    `INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, search_mask) VALUES (?, 'catalog', 1, 'catalog:title', '', ?, 0)
     ON CONFLICT(page_id, entry_key) DO UPDATE SET source = excluded.source, is_title = excluded.is_title,
       text = excluded.text, original = excluded.original, search_mask = excluded.search_mask
     WHERE original <> excluded.original OR source <> excluded.source OR text <> ''`,
    [frame.id, text],
  );
}

const running: Runs = new WeakMap();

/** Upgrade work comes from the migration ledger. Each small batch commits its own progress. */
export function resumeSearchIndex(replica: Replica, active: () => boolean): Promise<void> {
  return runOnce(running, replica, async () => {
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
            const [download] = yield* tx.all<{ body: Uint8Array; version: string | null }>(
              `SELECT p.body, p.version FROM download_pages p JOIN sync_catalog c ON c.singleton = 1
               AND p.generation = json_extract(c.watermark, '$.incarnation')
               WHERE p.page_id = ? AND p.kind = 'document' AND p.body IS NOT NULL AND p.reason IS NOT 'body_unavailable'
               AND coalesce(json_extract(?, '$.pageType'), 'document') = 'document' AND json_extract(?, '$.kind') <> 'database'`,
              [pageId, frame, frame],
            );
            if (!active() || replica.restoredFromBackup) return false;
            if (download) yield* indexStoredDocument(tx, pageId, download);
          }
          yield* tx.run({ table: "search_backfill", key: pageId }, "DELETE FROM search_backfill WHERE source = ? AND page_id = ?", [source, pageId]);
        }
        return jobs.length === 24;
      });
      if (!pending) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  });
}
