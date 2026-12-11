import type { Migration } from "../storage/migrations";

export const discoveryMigration: Migration = {
  owner: "Discovery",
  id: 800,
  statements: [
    `CREATE TABLE discovery_links (
      page_id TEXT NOT NULL REFERENCES download_pages(page_id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      PRIMARY KEY (page_id, target_id)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX discovery_links_target ON discovery_links(target_id, page_id)",
    `CREATE TRIGGER discovery_catalog_target_removed AFTER DELETE ON sync_frames
      WHEN old.key >= 'page:' AND old.key < ('page' || char(59)) BEGIN
        DELETE FROM discovery_links WHERE target_id = substr(old.key, 6);
      END`,
    `CREATE TRIGGER discovery_catalog_target_added AFTER INSERT ON sync_frames
      WHEN new.key >= 'page:' AND new.key < ('page' || char(59)) BEGIN
        INSERT OR IGNORE INTO discovery_links
          SELECT l.page_id, l.target_id FROM search_links l JOIN download_pages d ON d.page_id = l.page_id
          WHERE l.target_id = substr(new.key, 6) AND l.entry_key = 'discovery' AND d.kind = 'document'
            AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable';
      END`,
    `CREATE INDEX discovery_catalog_parent ON sync_frames((frame ->> 'parentId'), key)
      WHERE key >= 'page:' AND key < ('page' || char(59))`,
    `CREATE TRIGGER discovery_download_unavailable AFTER UPDATE OF reason ON download_pages
      WHEN new.reason = 'body_unavailable' AND old.reason IS NOT 'body_unavailable' BEGIN
        DELETE FROM discovery_links WHERE page_id = old.page_id;
      END`,
    `INSERT OR IGNORE INTO search_backfill SELECT 'document', page_id FROM download_pages
      WHERE kind = 'document' AND body IS NOT NULL AND reason IS NOT 'body_unavailable'`,
  ],
};
