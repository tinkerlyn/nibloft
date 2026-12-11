-- Revisions for device commands are independent of the desktop sync wall clocks.
CREATE TABLE mobile_database_view_fields (
  view_id TEXT NOT NULL REFERENCES database_views(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (view_id, field)
) WITHOUT ROWID;

CREATE TRIGGER mobile_database_view_command_identity AFTER INSERT ON database_views BEGIN
  INSERT INTO mobile_database_view_fields VALUES (NEW.id, 'identity', 1 + abs(random() >> 12));
END;

CREATE TRIGGER mobile_database_view_command_fields AFTER UPDATE OF name, type, config, position ON database_views
WHEN OLD.name IS NOT NEW.name OR OLD.type IS NOT NEW.type OR OLD.config IS NOT NEW.config OR OLD.position IS NOT NEW.position
BEGIN
  INSERT INTO mobile_database_view_fields
    SELECT NEW.id, field, 1 FROM (
      SELECT 'view' AS field
      UNION ALL SELECT 'name' WHERE OLD.name IS NOT NEW.name
      UNION ALL SELECT 'type' WHERE OLD.type IS NOT NEW.type
      UNION ALL SELECT 'position' WHERE OLD.position IS NOT NEW.position
      UNION ALL
      SELECT 'config:' || coalesce(a.key, b.key)
      FROM json_each(OLD.config) a FULL OUTER JOIN json_each(NEW.config) b ON a.key = b.key
      WHERE OLD.config IS NOT NEW.config AND (a.type IS NOT b.type OR a.value IS NOT b.value)
    ) WHERE true
    ON CONFLICT(view_id, field) DO UPDATE SET version = version + 1;
END;

CREATE TABLE mobile_database_property_versions (
  property_id TEXT PRIMARY KEY NOT NULL REFERENCES database_properties(id) ON DELETE CASCADE,
  identity INTEGER NOT NULL DEFAULT 0,
  definition INTEGER NOT NULL DEFAULT 0,
  type_epoch INTEGER NOT NULL DEFAULT 0,
  cells INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE mobile_database_property_order (
  database_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  version INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER mobile_database_property_command_insert AFTER INSERT ON database_properties BEGIN
  INSERT INTO mobile_database_property_versions (property_id, identity, type_epoch)
    VALUES (NEW.id, 1 + abs(random() >> 12), 1 + abs(random() >> 12));
  INSERT INTO mobile_database_property_order VALUES (NEW.database_id, 1)
    ON CONFLICT(database_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER mobile_database_property_command_delete AFTER DELETE ON database_properties BEGIN
  INSERT INTO mobile_database_property_order
    SELECT id, 1 FROM pages WHERE id = OLD.database_id
    ON CONFLICT(database_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER mobile_database_property_command_update AFTER UPDATE OF database_id, name, type, config, position ON database_properties
WHEN OLD.database_id IS NOT NEW.database_id OR OLD.name IS NOT NEW.name OR OLD.type IS NOT NEW.type
  OR OLD.config IS NOT NEW.config OR OLD.position IS NOT NEW.position
BEGIN
  INSERT INTO mobile_database_property_versions (property_id, definition, type_epoch)
    SELECT NEW.id, 1, CASE WHEN OLD.type IS NOT NEW.type THEN 1 + abs(random() >> 12) ELSE 0 END
    WHERE OLD.database_id IS NOT NEW.database_id OR OLD.name IS NOT NEW.name OR OLD.type IS NOT NEW.type OR OLD.config IS NOT NEW.config
    ON CONFLICT(property_id) DO UPDATE SET
      definition = definition + 1,
      type_epoch = CASE WHEN excluded.type_epoch <> 0 THEN excluded.type_epoch ELSE type_epoch END;
  INSERT INTO mobile_database_property_order
    SELECT id, 1 FROM pages WHERE id IN (OLD.database_id, NEW.database_id)
      AND (OLD.position IS NOT NEW.position OR OLD.database_id IS NOT NEW.database_id)
    ON CONFLICT(database_id) DO UPDATE SET version = version + 1;
END;

-- A destructive schema edit must see changes to that column's inputs, including cells
-- populated or removed through row insertion, trash, restore or desktop sync.
CREATE TRIGGER mobile_database_command_cells_insert AFTER INSERT ON pages
WHEN NEW.kind = 'row' AND NOT NEW.template AND NEW.deleted_at IS NULL AND NEW.props IS NOT NULL
BEGIN
  INSERT INTO mobile_database_property_versions (property_id, cells)
    SELECT p.id, 1 FROM json_each(NEW.props) c JOIN database_properties p ON p.id = c.key
    WHERE p.database_id = NEW.parent_id
    ON CONFLICT(property_id) DO UPDATE SET cells = cells + 1;
END;

CREATE TRIGGER mobile_database_command_cells_delete AFTER DELETE ON pages
WHEN OLD.kind = 'row' AND NOT OLD.template AND OLD.deleted_at IS NULL AND OLD.props IS NOT NULL
BEGIN
  INSERT INTO mobile_database_property_versions (property_id, cells)
    SELECT p.id, 1 FROM json_each(OLD.props) c JOIN database_properties p ON p.id = c.key
    WHERE p.database_id = OLD.parent_id
    ON CONFLICT(property_id) DO UPDATE SET cells = cells + 1;
END;

CREATE TRIGGER mobile_database_command_cells_update AFTER UPDATE OF props, parent_id, deleted_at, kind, template ON pages
WHEN (OLD.kind = 'row' OR NEW.kind = 'row') AND (
  OLD.props IS NOT NEW.props OR OLD.parent_id IS NOT NEW.parent_id OR OLD.deleted_at IS NOT NEW.deleted_at
  OR OLD.kind IS NOT NEW.kind OR OLD.template IS NOT NEW.template
)
BEGIN
  INSERT INTO mobile_database_property_versions (property_id, cells)
    SELECT p.id, 1 FROM (
      SELECT OLD.parent_id AS database_id, key, type, value FROM json_each(OLD.props)
      WHERE OLD.kind = 'row' AND NOT OLD.template AND OLD.deleted_at IS NULL
      UNION ALL
      SELECT NEW.parent_id, key, type, value FROM json_each(NEW.props)
      WHERE NEW.kind = 'row' AND NOT NEW.template AND NEW.deleted_at IS NULL
    ) c JOIN database_properties p ON p.database_id = c.database_id AND p.id = c.key
    GROUP BY p.id HAVING count(*) = 1 OR min(c.type) IS NOT max(c.type) OR min(c.value) IS NOT max(c.value)
    ON CONFLICT(property_id) DO UPDATE SET cells = cells + 1;
END;

CREATE TABLE mobile_database_row_order_fields (
  row_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  version INTEGER NOT NULL
) WITHOUT ROWID;

-- placeRow rewrites a run of integer positions. Only its explicit target
-- gets a new revision. Direct and desktop position writes remain conservative.
CREATE TABLE mobile_database_row_reorder (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

CREATE TRIGGER mobile_database_row_command_order AFTER UPDATE OF position, parent_id, props ON pages
WHEN NEW.kind = 'row' AND (
  (OLD.position IS NOT NEW.position AND NOT EXISTS (SELECT 1 FROM mobile_database_row_reorder))
  OR OLD.parent_id IS NOT NEW.parent_id OR (OLD.props IS NOT NEW.props AND EXISTS (
    SELECT 1 FROM database_properties p WHERE p.database_id = NEW.parent_id
      AND p.type = 'relation' AND p.config ->> 'role' = 'parent'
      AND (SELECT value FROM json_each(OLD.props) WHERE key = p.id) IS NOT (SELECT value FROM json_each(NEW.props) WHERE key = p.id)
  ))
)
BEGIN
  INSERT INTO mobile_database_row_order_fields VALUES (NEW.id, 1)
    ON CONFLICT(row_id) DO UPDATE SET version = version + 1;
END;

CREATE TABLE mobile_database_command_receipts (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  page_id TEXT,
  block_id TEXT,
  view_command INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id, incarnation, command_id),
  FOREIGN KEY (user_id, session_id, incarnation, command_id)
    REFERENCES mobile_command_receipts(user_id, session_id, incarnation, command_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) WITHOUT ROWID;


CREATE TABLE mobile_database_create_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  identity INTEGER NOT NULL,
  database_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('view', 'property')),
  owner_page_id TEXT,
  owner_block_id TEXT,
  revisions TEXT NOT NULL CHECK (json_valid(revisions)),
  PRIMARY KEY (user_id, incarnation, command_id)
) WITHOUT ROWID;

CREATE INDEX mobile_database_create_receipts_expiry ON mobile_database_create_receipts (issued_at);
