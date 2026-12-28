import type { Migration } from "../storage/migrations";

export const purgeBatchSize = 64;

const removeDocumentSearch = `
      UPDATE replica_search_entries SET source = 'retired', entry_key = 'retired:' || id
        WHERE page_id = old.page_id AND source = 'document' AND EXISTS (
          SELECT 1 FROM replica_search_entries WHERE page_id = old.page_id AND source = 'document'
          LIMIT 1 OFFSET ${purgeBatchSize}
        );
      DELETE FROM replica_search_entries WHERE page_id = old.page_id AND source = 'document';
      DELETE FROM search_backfill WHERE page_id = old.page_id AND source = 'document';
      DELETE FROM search_links WHERE page_id = old.page_id;
`;

export const searchMigration: Migration = {
  owner: "R05",
  id: 400,
  statements: [
    "ALTER TABLE replica_search_entries ADD COLUMN source TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE replica_search_entries ADD COLUMN original TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE replica_search_entries ADD COLUMN locator TEXT",
    "ALTER TABLE replica_search_entries ADD COLUMN search_mask INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE replica_search_entries ADD COLUMN is_title INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE replica_search_entries ADD COLUMN title_text TEXT GENERATED ALWAYS AS (CASE WHEN is_title = 1 THEN text END)",
    "ALTER TABLE replica_search_entries ADD COLUMN passage_text TEXT GENERATED ALWAYS AS (CASE WHEN is_title = 0 THEN text END)",
    "CREATE INDEX search_entries_source ON replica_search_entries(source, page_id, search_mask)",
    "CREATE INDEX search_entries_exact ON replica_search_entries(text, source)",
    "DROP TRIGGER replica_search_insert",
    "DROP TRIGGER replica_search_delete",
    "DROP TRIGGER replica_search_update",
    "DROP TABLE replica_search",
    `CREATE VIRTUAL TABLE replica_search USING fts5(
      passage_text, title_text, text UNINDEXED, content='replica_search_entries', content_rowid='id',
      tokenize='trigram case_sensitive 0 remove_diacritics 1'
    )`,
    "INSERT INTO replica_search(replica_search, rank) VALUES ('secure-delete', 1)",
    "INSERT INTO replica_search(replica_search) VALUES ('rebuild')",
    `CREATE TRIGGER replica_search_insert AFTER INSERT ON replica_search_entries BEGIN
      INSERT INTO replica_search(rowid, title_text, passage_text) VALUES (new.id, new.title_text, new.passage_text);
    END`,
    `CREATE TRIGGER replica_search_delete AFTER DELETE ON replica_search_entries BEGIN
      INSERT INTO replica_search(replica_search, rowid, title_text, passage_text) VALUES ('delete', old.id, old.title_text, old.passage_text);
    END`,
    `CREATE TRIGGER replica_search_update AFTER UPDATE OF text, is_title ON replica_search_entries
      WHEN old.text <> new.text OR old.is_title <> new.is_title BEGIN
      INSERT INTO replica_search(replica_search, rowid, title_text, passage_text) VALUES ('delete', old.id, old.title_text, old.passage_text);
      INSERT INTO replica_search(rowid, title_text, passage_text) VALUES (new.id, new.title_text, new.passage_text);
    END`,
    `CREATE TABLE search_links (
      page_id TEXT NOT NULL,
      entry_key TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (page_id, entry_key, target_id)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX search_links_target ON search_links(target_id)",
    `CREATE TABLE search_backfill (
      source TEXT NOT NULL CHECK (source IN ('catalog', 'document')),
      page_id TEXT NOT NULL,
      PRIMARY KEY (source, page_id)
    ) STRICT, WITHOUT ROWID`,
    `INSERT INTO search_backfill SELECT 'catalog', substr(key, 6)
      FROM sync_frames WHERE key >= 'page:' AND key < ('page' || char(59))`,
    `INSERT INTO search_backfill SELECT 'document', page_id FROM download_pages
      WHERE kind = 'document' AND body IS NOT NULL AND reason IS NOT 'body_unavailable'`,
    `CREATE TRIGGER search_download_removed AFTER DELETE ON download_pages BEGIN ${removeDocumentSearch} END`,
    `CREATE TRIGGER search_download_unavailable AFTER UPDATE OF reason ON download_pages
      WHEN new.reason = 'body_unavailable' AND old.reason IS NOT 'body_unavailable' BEGIN ${removeDocumentSearch} END`,
  ],
};

// A deleted passage clears the body only when it was the page's last: its download was removed or became unavailable.
// A new version of a readable page that drops a block keeps its other passages, and its new body is written in the
// same transaction.
const clearLastBody = `
      UPDATE search_pages SET body = '' WHERE page_id = old.page_id AND length(body) > 0
        AND NOT EXISTS (SELECT 1 FROM replica_search_entries WHERE page_id = old.page_id AND source = 'document');
`;
// A retired passage always clears the body. Passages are retired only when their page is removed, when a page they
// link to gains or loses access (refreshLinkedDocuments), or when the page's unsent edits are locked or discarded
// (retireDocumentSearch): the body may hold the title of a page it links to, or typed words, that must not stay searchable, and
// the page is queued to be indexed again in the same transaction.
const clearBody = `
      UPDATE search_pages SET body = '' WHERE page_id = old.page_id AND length(body) > 0;
`;
// A page's creation order, from its catalog frame (written before its title entry).
const createdOrder = `coalesce(f.frame ->> '$.tree.createdAt', unixepoch(f.frame ->> '$.library.createdAt', 'subsec') * 1000, 0), f.frame ->> '$.tree.spaceRow'`;
const removePage = `
      DELETE FROM search_pages WHERE id = old.id;
`;

/**
 * One row per page, as the server's pages_fts: the same tokenizer and columns, so that BM25 ranks the same way
 * (packages/shared/src/search.ts). A page's row has the rowid of its catalog title entry and follows it. The body is
 * written with the downloaded Document, and cleared when its last passage is deleted or any of its passages is retired. `created` and `space_row`
 * keep the page's creation order, read once when the row is added, which breaks equal scores as the server's FTS rowids
 * (handed out when a page is created) do. The old trigram index is
 * dropped; titles are copied at once and bodies are projected again by the backfill, after the app has opened.
 *
 * The index is external-content and changes only by FTS5 'delete' and insert. It does not use secure-delete: in SQLite
 * 3.54, with secure-delete on, some sequences of deletes left a removed row matching, and the FTS5 checksum wrong
 * (test/search/fts5.test.ts, and the fact recorded by test/search/parity.corpus.ts). Instead, removing a page's row or clearing its body marks the index for a scrub
 * (search_scrub), which the removal worker runs as an FTS5 'optimize' (finishSearchPurges): it rewrites the index
 * without the removed words.
 */
export const searchPagesMigration: Migration = {
  owner: "R05",
  id: 402,
  statements: [
    "DROP TRIGGER replica_search_insert",
    "DROP TRIGGER replica_search_delete",
    "DROP TRIGGER replica_search_update",
    "DROP TABLE replica_search",
    "DROP INDEX search_entries_exact",
    "DROP INDEX search_entries_source",
    "CREATE INDEX search_entries_source ON replica_search_entries(source, page_id)",
    "UPDATE replica_search_entries SET text = '', search_mask = 0 WHERE source = 'catalog'",
    `CREATE TABLE search_pages (
      id INTEGER PRIMARY KEY,
      page_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      cells TEXT NOT NULL DEFAULT '',
      created REAL NOT NULL DEFAULT 0,
      space_row INTEGER
    ) STRICT`,
    `INSERT INTO search_pages(id, page_id, title, created, space_row) SELECT e.id, e.page_id, e.original, ${createdOrder}
      FROM replica_search_entries e LEFT JOIN sync_frames f ON f.key = 'page:' || e.page_id WHERE e.source = 'catalog'`,
    `CREATE VIRTUAL TABLE replica_search USING fts5(
      title, body, cells, content = 'search_pages', content_rowid = 'id',
      tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
    )`,
    "INSERT INTO replica_search(replica_search) VALUES ('rebuild')",
    "CREATE TABLE search_scrub (pending INTEGER PRIMARY KEY CHECK (pending = 1)) STRICT",
    `CREATE TRIGGER search_pages_insert AFTER INSERT ON search_pages BEGIN
      INSERT INTO replica_search(rowid, title, body, cells) VALUES (new.id, new.title, new.body, new.cells);
    END`,
    `CREATE TRIGGER search_pages_delete AFTER DELETE ON search_pages BEGIN
      INSERT INTO replica_search(replica_search, rowid, title, body, cells) VALUES ('delete', old.id, old.title, old.body, old.cells);
      INSERT OR IGNORE INTO search_scrub VALUES (1);
    END`,
    `CREATE TRIGGER search_pages_cleared AFTER UPDATE OF body ON search_pages WHEN new.body = '' AND old.body <> '' BEGIN
      INSERT OR IGNORE INTO search_scrub VALUES (1);
    END`,
    `CREATE TRIGGER search_pages_update AFTER UPDATE OF title, body, cells ON search_pages BEGIN
      INSERT INTO replica_search(replica_search, rowid, title, body, cells) VALUES ('delete', old.id, old.title, old.body, old.cells);
      INSERT INTO replica_search(rowid, title, body, cells) VALUES (new.id, new.title, new.body, new.cells);
    END`,
    `CREATE TRIGGER search_page_insert AFTER INSERT ON replica_search_entries WHEN new.source = 'catalog' BEGIN
      INSERT INTO search_pages(id, page_id, title, created, space_row) SELECT new.id, new.page_id, new.original, ${createdOrder}
      FROM (SELECT 1) LEFT JOIN sync_frames f ON f.key = 'page:' || new.page_id;
    END`,
    `CREATE TRIGGER search_page_title AFTER UPDATE OF original ON replica_search_entries
      WHEN new.source = 'catalog' AND old.source = 'catalog' AND old.original IS NOT new.original BEGIN
      UPDATE search_pages SET title = new.original WHERE id = new.id;
    END`,
    `CREATE TRIGGER search_page_delete AFTER DELETE ON replica_search_entries WHEN old.source = 'catalog' BEGIN ${removePage} END`,
    `CREATE TRIGGER search_page_retire AFTER UPDATE OF source ON replica_search_entries
      WHEN old.source = 'catalog' AND new.source <> 'catalog' BEGIN ${removePage} END`,
    `CREATE TRIGGER search_body_delete AFTER DELETE ON replica_search_entries WHEN old.source = 'document' BEGIN ${clearLastBody} END`,
    `CREATE TRIGGER search_body_retire AFTER UPDATE OF source ON replica_search_entries
      WHEN old.source = 'document' AND new.source <> 'document' BEGIN ${clearBody} END`,
    `INSERT OR IGNORE INTO search_backfill SELECT 'catalog', page_id FROM replica_search_entries WHERE source = 'catalog'`,
    `INSERT OR IGNORE INTO search_backfill SELECT 'document', page_id FROM download_pages
      WHERE kind = 'document' AND body IS NOT NULL AND reason IS NOT 'body_unavailable'`,
  ],
};

/**
 * A link to a page is indexed with the title the catalog has for the page, no longer with one saved in the Document. The
 * Documents that hold a link are projected again in the background; until then they are found as before.
 */
export const searchLinkTitlesMigration: Migration = {
  owner: "R05",
  id: 403,
  statements: [
    `INSERT OR IGNORE INTO search_backfill SELECT DISTINCT 'document', l.page_id FROM search_links l
      JOIN download_pages d ON d.page_id = l.page_id AND d.kind = 'document' AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'
      WHERE l.entry_key <> 'searched'`,
  ],
};
