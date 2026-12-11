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
