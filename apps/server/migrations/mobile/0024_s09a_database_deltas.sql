-- Keep the existing public clock and revision stamps. This journal records the
-- identities lost when a database's revision stamp is overwritten.
CREATE TABLE mobile_database_delta_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  database_id TEXT NOT NULL,
  row_id TEXT,
  order_changed INTEGER NOT NULL DEFAULT 0,
  input_bytes_delta INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX mobile_database_delta_events_db_idx ON mobile_database_delta_events (database_id, seq);
CREATE TRIGGER mobile_database_delta_events_trim AFTER INSERT ON mobile_database_delta_events
BEGIN
  DELETE FROM mobile_database_delta_events WHERE seq <= NEW.seq - 100000;
END;

ALTER TABLE mobile_database_index_heads ADD COLUMN delta TEXT;
ALTER TABLE mobile_database_index_frames ADD COLUMN delta TEXT;
ALTER TABLE mobile_database_index_frames ADD COLUMN after_id TEXT;
CREATE INDEX mobile_database_index_after_idx ON mobile_database_index_frames (session_id, selection, after_id) WHERE after_id IS NOT NULL;

-- The extra predicate keeps the mobile sort index out of the web and full
-- projection queries, whose stable sort preserves SQLite's order for ties.
CREATE INDEX mobile_database_delta_order_idx ON pages (parent_id, position, created_at)
WHERE kind = 'row' AND template = 0 AND deleted_at IS NULL AND position + 0 IS NOT NULL;

-- Record string array members independently of column definitions. The reader
-- joins them to its current relation definitions and checked database scope.
-- This also covers a column being retyped, without reindexing all of its rows.
CREATE TABLE mobile_database_delta_links (
  database_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  row_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  PRIMARY KEY (database_id, target_id, property_id, row_id)
) WITHOUT ROWID;
CREATE INDEX mobile_database_delta_links_row_idx ON mobile_database_delta_links (row_id);
CREATE VIEW mobile_database_delta_live_links AS
SELECT p.parent_id AS database_id, item.value AS target_id, field.key AS property_id, p.id AS row_id
FROM pages p
JOIN json_each(CASE WHEN json_valid(p.props) THEN p.props ELSE '{}' END) field ON field.type = 'array'
JOIN json_each(CASE WHEN field.type = 'array' THEN field.value ELSE '[]' END) item ON item.type = 'text'
WHERE p.kind = 'row' AND p.parent_id IS NOT NULL AND p.deleted_at IS NULL AND p.template = 0;

INSERT OR IGNORE INTO mobile_database_delta_links SELECT * FROM mobile_database_delta_live_links;

CREATE TRIGGER mobile_database_delta_links_insert AFTER INSERT ON pages WHEN NEW.kind = 'row'
BEGIN
  INSERT OR IGNORE INTO mobile_database_delta_links SELECT * FROM mobile_database_delta_live_links WHERE row_id = NEW.id;
END;

CREATE TRIGGER mobile_database_delta_links_update AFTER UPDATE OF parent_id, props, kind, template, deleted_at ON pages
WHEN (OLD.kind = 'row' OR NEW.kind = 'row') AND
  (OLD.parent_id IS NOT NEW.parent_id OR OLD.props IS NOT NEW.props OR OLD.kind IS NOT NEW.kind OR OLD.template IS NOT NEW.template OR OLD.deleted_at IS NOT NEW.deleted_at)
BEGIN
  DELETE FROM mobile_database_delta_links WHERE row_id = OLD.id;
  INSERT OR IGNORE INTO mobile_database_delta_links SELECT * FROM mobile_database_delta_live_links WHERE row_id = NEW.id;
END;

CREATE TRIGGER mobile_database_delta_page_insert AFTER INSERT ON pages
WHEN (NEW.kind = 'row' AND NEW.parent_id IS NOT NULL) OR NEW.kind = 'database'
BEGIN
  INSERT INTO mobile_database_delta_events (database_id, row_id, order_changed, input_bytes_delta)
  VALUES (
    CASE WHEN NEW.kind = 'row' THEN NEW.parent_id ELSE NEW.id END,
    CASE WHEN NEW.kind = 'row' THEN NEW.id END,
    NEW.kind = 'row' AND NEW.deleted_at IS NULL AND NEW.template = 0,
    CASE WHEN NEW.kind = 'row' AND NEW.deleted_at IS NULL AND NEW.template = 0 THEN
      coalesce(length(CAST(NEW.props AS BLOB)), 0)
      + length(CAST(NEW.title AS BLOB))
      + coalesce(length(CAST(NEW.cover AS BLOB)), 0)
    ELSE 0 END
  );
END;

CREATE TRIGGER mobile_database_delta_page_delete AFTER DELETE ON pages
WHEN (OLD.kind = 'row' AND OLD.parent_id IS NOT NULL) OR OLD.kind = 'database'
BEGIN
  INSERT INTO mobile_database_delta_events (database_id, row_id, order_changed, input_bytes_delta)
  VALUES (
    CASE WHEN OLD.kind = 'row' THEN OLD.parent_id ELSE OLD.id END,
    CASE WHEN OLD.kind = 'row' THEN OLD.id END,
    OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0,
    CASE WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0 THEN
      -coalesce(length(CAST(OLD.props AS BLOB)), 0)
      - length(CAST(OLD.title AS BLOB))
      - coalesce(length(CAST(OLD.cover AS BLOB)), 0)
    ELSE 0 END
  );
END;

CREATE TRIGGER mobile_database_delta_page_update
AFTER UPDATE OF parent_id, workspace_id, title, icon, props, position, created_at, updated_at, created_by,
  updated_by, deleted_at, locked, kind, template, page_type, cover, cover_position ON pages
WHEN OLD.kind IN ('row', 'database') OR NEW.kind IN ('row', 'database')
BEGIN
  INSERT INTO mobile_database_delta_events (database_id, row_id, order_changed, input_bytes_delta)
  SELECT
    CASE WHEN NEW.kind = 'row' THEN NEW.parent_id ELSE NEW.id END,
    CASE WHEN NEW.kind = 'row' AND NOT (OLD.kind = 'database' AND OLD.id = NEW.parent_id) THEN NEW.id END,
    (NEW.kind = 'row' AND NEW.deleted_at IS NULL AND NEW.template = 0)
      IS NOT (OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0 AND OLD.parent_id IS NEW.parent_id)
      OR OLD.position IS NOT NEW.position OR OLD.created_at IS NOT NEW.created_at,
    (CASE WHEN NEW.kind = 'row' AND NEW.deleted_at IS NULL AND NEW.template = 0 THEN
      coalesce(length(CAST(NEW.props AS BLOB)), 0)
      + length(CAST(NEW.title AS BLOB))
      + coalesce(length(CAST(NEW.cover AS BLOB)), 0)
    ELSE 0 END)
    - (CASE WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0 AND OLD.parent_id IS NEW.parent_id THEN
      coalesce(length(CAST(OLD.props AS BLOB)), 0)
      + length(CAST(OLD.title AS BLOB))
      + coalesce(length(CAST(OLD.cover AS BLOB)), 0)
    ELSE 0 END)
  WHERE (NEW.kind = 'row' AND NEW.parent_id IS NOT NULL) OR NEW.kind = 'database';

  INSERT INTO mobile_database_delta_events (database_id, row_id, order_changed, input_bytes_delta)
  SELECT
    CASE WHEN OLD.kind = 'row' THEN OLD.parent_id ELSE OLD.id END,
    CASE WHEN OLD.kind = 'row' THEN OLD.id END,
    OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0,
    CASE WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL AND OLD.template = 0 THEN
      -coalesce(length(CAST(OLD.props AS BLOB)), 0)
      - length(CAST(OLD.title AS BLOB))
      - coalesce(length(CAST(OLD.cover AS BLOB)), 0)
    ELSE 0 END
  WHERE ((OLD.kind = 'row' AND OLD.parent_id IS NOT NULL) OR OLD.kind = 'database')
    AND (CASE WHEN OLD.kind = 'row' THEN OLD.parent_id ELSE OLD.id END)
      IS NOT (CASE WHEN NEW.kind = 'row' THEN NEW.parent_id WHEN NEW.kind = 'database' THEN NEW.id END);
END;

-- A replacement can delete a row without firing AFTER DELETE. Use the full path
-- for either affected parent if the insertion collides with an existing page.
CREATE TRIGGER mobile_database_delta_page_replace BEFORE INSERT ON pages
WHEN EXISTS (SELECT 1 FROM pages WHERE id = NEW.id AND kind IN ('row', 'database'))
BEGIN
  INSERT INTO mobile_database_delta_events (database_id)
  SELECT CASE WHEN kind = 'row' THEN parent_id ELSE id END FROM pages
  WHERE id = NEW.id AND (kind = 'database' OR (kind = 'row' AND parent_id IS NOT NULL));
END;

CREATE TRIGGER mobile_database_delta_property_insert AFTER INSERT ON database_properties
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
END;

CREATE TRIGGER mobile_database_delta_property_update AFTER UPDATE OF database_id, name, type, config, position ON database_properties
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
  INSERT INTO mobile_database_delta_events (database_id)
  SELECT OLD.database_id WHERE OLD.database_id IS NOT NEW.database_id;
END;

CREATE TRIGGER mobile_database_delta_property_delete AFTER DELETE ON database_properties
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (OLD.database_id);
END;

CREATE TRIGGER mobile_database_delta_view_insert AFTER INSERT ON database_views
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
END;

CREATE TRIGGER mobile_database_delta_view_update AFTER UPDATE OF database_id, name, type, config, position, owner_page_id, owner_block_id, orphaned_at ON database_views
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
  INSERT INTO mobile_database_delta_events (database_id)
  SELECT OLD.database_id WHERE OLD.database_id IS NOT NEW.database_id;
END;

CREATE TRIGGER mobile_database_delta_view_delete AFTER DELETE ON database_views
BEGIN
  INSERT INTO mobile_database_delta_events (database_id) VALUES (OLD.database_id);
END;
