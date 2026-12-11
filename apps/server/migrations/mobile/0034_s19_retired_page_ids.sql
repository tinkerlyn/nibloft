-- Use the existing Notebook and Whiteboard reservation for every kind of page.
-- The primary key is the whole table, with no rowid or second copy of each ID.
DROP TRIGGER surface_retire_page_id;
DROP TRIGGER surface_reserved_page_id;
ALTER TABLE surface_retired_pages RENAME TO old_surface_retired_pages;
CREATE TABLE surface_retired_pages (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
INSERT INTO surface_retired_pages SELECT id FROM old_surface_retired_pages;
DROP TABLE old_surface_retired_pages;

-- An offline creation key for an absent page or a permanent-delete audit entry
-- identifies a retired ID even when the change journals no longer have it.
INSERT INTO surface_retired_pages (id)
SELECT id FROM (
  SELECT page_id AS id FROM surface_create_keys
  UNION ALL
  SELECT target_id FROM audit_events WHERE action = 'page.deleted' AND target_type = 'page'
) AS known
WHERE id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages WHERE pages.id = known.id)
ON CONFLICT (id) DO NOTHING;

-- Desktop journal deletes also describe moves to another space. A live page
-- keeps its ID. On old desktop replicas, a removal pulled from 'server' could
-- be either a move or a permanent delete. The journals cannot tell those apart.
INSERT INTO surface_retired_pages (id)
SELECT id FROM (
  SELECT entity_id AS id FROM sync_changes WHERE entity = 'page' AND deleted = 1
  UNION ALL
  SELECT entity_id FROM mobile_catalog_changes WHERE entity = 'page_delete' AND deleted = 1
) AS known
WHERE NOT EXISTS (SELECT 1 FROM pages WHERE pages.id = known.id)
  AND (SELECT origin FROM sync_changes
       WHERE entity_id = known.id AND entity = 'page' ORDER BY seq DESC LIMIT 1) IS NOT 'server'
ON CONFLICT (id) DO NOTHING;

CREATE TRIGGER surface_retire_page_id BEFORE DELETE ON pages
WHEN NOT EXISTS (SELECT 1 FROM sync_state WHERE key = 'evicting_page' AND value = OLD.id)
BEGIN
  INSERT INTO surface_retired_pages (id)
  SELECT OLD.id WHERE NOT EXISTS (SELECT 1 FROM surface_retired_pages WHERE id = OLD.id);
END;

CREATE TRIGGER surface_reserved_page_id BEFORE INSERT ON pages
WHEN EXISTS (SELECT 1 FROM surface_retired_pages WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'page_id_unavailable');
END;
