CREATE TABLE mobile_saved_search_order (
  search_id TEXT PRIMARY KEY NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
  position INTEGER NOT NULL
) WITHOUT ROWID;

-- Baseline and pending publication share one row. Further edits leave its deadline in place.
CREATE TABLE mobile_library_page_metadata (
  page_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  due_at INTEGER
) WITHOUT ROWID;
CREATE INDEX mobile_library_metadata_due ON mobile_library_page_metadata(due_at, page_id) WHERE due_at IS NOT NULL;

CREATE TRIGGER mobile_library_page_edit AFTER UPDATE OF updated_at, updated_by, created_by ON pages
WHEN NEW.kind <> 'block' AND (
  OLD.updated_at IS NOT NEW.updated_at OR OLD.updated_by IS NOT NEW.updated_by OR OLD.created_by IS NOT NEW.created_by
) BEGIN
  INSERT INTO mobile_library_page_metadata(page_id, updated_at, updated_by, due_at)
  VALUES (NEW.id, OLD.updated_at, OLD.updated_by, CAST(unixepoch('subsec') * 1000 AS INTEGER) + 60000)
  ON CONFLICT(page_id) DO UPDATE SET due_at = excluded.due_at WHERE due_at IS NULL;
END;

CREATE TABLE mobile_library_metadata_sessions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE VIEW mobile_library_active_metadata_sessions AS
  SELECT s.id FROM mobile_library_metadata_sessions m JOIN mobile_device_sessions s ON s.id = m.session_id
  WHERE s.revoked_at IS NULL AND min(s.expires_at, s.absolute_expires_at) > unixepoch('subsec') * 1000;

-- Keep the latest publication per subject. Multiple saves to one page never
-- consume the catalog replay window or discard another page's position.
CREATE TABLE mobile_library_metadata_clock (id INTEGER PRIMARY KEY CHECK(id = 1), seq INTEGER NOT NULL);
INSERT INTO mobile_library_metadata_clock VALUES (1, 0);
CREATE TABLE mobile_library_metadata_changes (
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (entity, entity_id)
) WITHOUT ROWID;
CREATE INDEX mobile_library_metadata_change_seq ON mobile_library_metadata_changes(entity, seq);
CREATE VIEW mobile_library_metadata_publications AS SELECT entity, entity_id FROM mobile_library_metadata_changes;
CREATE TRIGGER mobile_library_metadata_publish INSTEAD OF INSERT ON mobile_library_metadata_publications BEGIN
  UPDATE mobile_library_metadata_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_library_metadata_changes SELECT NEW.entity, NEW.entity_id, seq FROM mobile_library_metadata_clock WHERE id = 1
    ON CONFLICT(entity, entity_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TABLE mobile_library_metadata_checkpoints (
  session_id TEXT NOT NULL REFERENCES mobile_library_metadata_sessions(session_id) ON DELETE CASCADE,
  projection INTEGER NOT NULL,
  incarnation TEXT NOT NULL,
  seq TEXT NOT NULL,
  revision TEXT NOT NULL,
  metadata_seq TEXT NOT NULL,
  digest TEXT NOT NULL,
  actors TEXT NOT NULL,
  spaces TEXT NOT NULL,
  UNIQUE(session_id, projection, incarnation, seq, revision)
);

CREATE TRIGGER mobile_library_author_updated AFTER UPDATE OF name, disabled, role, home_page_id ON users
WHEN OLD.name IS NOT NEW.name OR OLD.disabled IS NOT NEW.disabled OR OLD.role IS NOT NEW.role OR OLD.home_page_id IS NOT NEW.home_page_id BEGIN
  INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_identity', NEW.id WHERE EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions);
END;

CREATE TRIGGER mobile_library_author_removed AFTER DELETE ON users BEGIN
  INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_identity', OLD.id WHERE EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions);
END;

-- Guest names can also come from the sharing history of a readable ancestor.
CREATE TRIGGER mobile_library_directory_page_insert AFTER INSERT ON page_permissions BEGIN
  INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_directory_page', NEW.page_id WHERE EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions);
END;
CREATE TRIGGER mobile_library_directory_page_update AFTER UPDATE OF granted_by, user_id, page_id ON page_permissions
WHEN OLD.granted_by IS NOT NEW.granted_by OR OLD.user_id IS NOT NEW.user_id OR OLD.page_id IS NOT NEW.page_id BEGIN
  INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_directory_page', NEW.page_id WHERE EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions)
    UNION ALL SELECT 'library_directory_page', OLD.page_id WHERE OLD.page_id IS NOT NEW.page_id AND EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions);
END;
CREATE TRIGGER mobile_library_directory_page_delete AFTER DELETE ON page_permissions BEGIN
  INSERT INTO mobile_library_metadata_publications(entity, entity_id)
    SELECT 'library_directory_page', OLD.page_id WHERE EXISTS (SELECT 1 FROM mobile_library_active_metadata_sessions);
END;

CREATE TABLE mobile_library_link_work (
  page_id TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;

CREATE TABLE mobile_library_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('body', 'child')),
  graph INTEGER NOT NULL,
  UNIQUE(body_id, target_id, kind)
);

CREATE INDEX mobile_library_link_source ON mobile_library_links(source_id, id);
CREATE INDEX mobile_library_link_target ON mobile_library_links(target_id);
CREATE TABLE mobile_library_link_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  link_id INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
);
CREATE INDEX mobile_library_link_change_source ON mobile_library_link_changes(source_id, seq);
CREATE INDEX mobile_library_link_change_expiry ON mobile_library_link_changes(recorded_at, seq);
CREATE INDEX mobile_library_link_change_key ON mobile_library_link_changes(link_id, seq);
CREATE TABLE mobile_library_link_heads (
  source_id TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER mobile_library_link_change_head AFTER INSERT ON mobile_library_link_changes BEGIN
  INSERT INTO mobile_library_link_heads VALUES (NEW.source_id, NEW.seq)
    ON CONFLICT(source_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TABLE mobile_library_link_pruned (
  source_id TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL
) WITHOUT ROWID;

-- The counter is private. Readers compare only the latest events for their own scopes.
CREATE TABLE mobile_library_link_access (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  seq INTEGER NOT NULL,
  readers_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO mobile_library_link_access(id, seq) VALUES (1, 0);
CREATE TABLE mobile_library_link_scopes (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

INSERT INTO mobile_library_link_work
SELECT id FROM pages WHERE content_json IS NOT NULL OR (parent_id IS NOT NULL AND kind NOT IN ('row', 'block'));

CREATE TRIGGER mobile_library_link_insert AFTER INSERT ON pages
-- Blank row imports need a reach clock only while an existing stream can depend on one.
WHEN NEW.kind <> 'row' OR NEW.content_json IS NOT NULL OR EXISTS (
  SELECT 1 FROM mobile_library_link_access WHERE readers_until > unixepoch('subsec') * 1000
) BEGIN
  INSERT OR IGNORE INTO mobile_library_link_work
    SELECT NEW.id WHERE NEW.content_json IS NOT NULL OR (NEW.parent_id IS NOT NULL AND NEW.kind NOT IN ('row', 'block'));
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes
    SELECT 'page', NEW.id, seq FROM mobile_library_link_access UNION ALL
    SELECT 'children', NEW.parent_id, seq FROM mobile_library_link_access WHERE NEW.parent_id IS NOT NULL UNION ALL
    SELECT 'space', NEW.workspace_id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_page_update AFTER UPDATE OF content_json, workspace_id, parent_id, deleted_at, kind ON pages
WHEN OLD.content_json IS NOT NEW.content_json OR OLD.parent_id IS NOT NEW.parent_id
  OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.kind IS NOT NEW.kind BEGIN
  INSERT OR IGNORE INTO mobile_library_link_work
    SELECT NEW.id WHERE OLD.content_json IS NOT NEW.content_json OR OLD.kind IS NOT NEW.kind
      OR (OLD.parent_id IS NOT NEW.parent_id AND (NEW.content_json IS NOT NULL OR NEW.kind NOT IN ('row', 'block')));
  UPDATE mobile_library_link_access SET seq = seq + 1
    WHERE OLD.parent_id IS NOT NEW.parent_id OR OLD.workspace_id IS NOT NEW.workspace_id
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.kind IS NOT NEW.kind;
  INSERT INTO mobile_library_link_scopes
    SELECT touched.kind, touched.id, clock.seq FROM (
      SELECT 'page' AS kind, NEW.id AS id UNION ALL
      SELECT 'children', NEW.parent_id WHERE NEW.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id UNION ALL
      SELECT 'children', OLD.parent_id WHERE OLD.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id UNION ALL
      SELECT 'space', NEW.workspace_id UNION ALL SELECT 'space', OLD.workspace_id WHERE NEW.workspace_id IS NOT OLD.workspace_id
    ) touched CROSS JOIN mobile_library_link_access clock
    WHERE OLD.parent_id IS NOT NEW.parent_id OR OLD.workspace_id IS NOT NEW.workspace_id
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.kind IS NOT NEW.kind
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_page_delete AFTER DELETE ON pages BEGIN
  INSERT OR IGNORE INTO mobile_library_link_work VALUES (OLD.id);
  DELETE FROM mobile_library_metadata_changes WHERE entity IN ('library_metadata', 'library_directory_page') AND entity_id = OLD.id;
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes
    SELECT 'page', OLD.id, seq FROM mobile_library_link_access UNION ALL
    SELECT 'children', OLD.parent_id, seq FROM mobile_library_link_access WHERE OLD.parent_id IS NOT NULL UNION ALL
    SELECT 'space', OLD.workspace_id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_home_update AFTER UPDATE OF home_page_id ON users
WHEN OLD.home_page_id IS NOT NEW.home_page_id BEGIN
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes SELECT 'user', NEW.id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_grants AFTER INSERT ON mobile_catalog_changes
-- Page and ancestor lifecycle changes also cover cascaded user page grant deletion.
WHEN NEW.entity IN ('user_grants', 'user_page_grant_delete', 'group_grants', 'group_page_grant_delete') BEGIN
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes
    SELECT CASE WHEN NEW.entity LIKE 'user%' THEN 'user' ELSE 'group' END, NEW.entity_id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_record_insert AFTER INSERT ON mobile_library_links BEGIN
  INSERT INTO mobile_library_link_changes(source_id, target_id, link_id) VALUES (NEW.source_id, NEW.target_id, NEW.id);
END;
CREATE TRIGGER mobile_library_link_record_update AFTER UPDATE ON mobile_library_links BEGIN
  INSERT INTO mobile_library_link_changes(source_id, target_id, link_id)
    SELECT OLD.source_id, OLD.target_id, OLD.id WHERE OLD.source_id IS NOT NEW.source_id OR OLD.target_id IS NOT NEW.target_id;
  INSERT INTO mobile_library_link_changes(source_id, target_id, link_id) VALUES (NEW.source_id, NEW.target_id, NEW.id);
END;
CREATE TRIGGER mobile_library_link_record_delete AFTER DELETE ON mobile_library_links BEGIN
  INSERT INTO mobile_library_link_changes(source_id, target_id, link_id) VALUES (OLD.source_id, OLD.target_id, OLD.id);
END;
CREATE TABLE mobile_saved_search_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (user_id, incarnation, command_id)
) WITHOUT ROWID;
CREATE INDEX mobile_saved_search_receipt_expiry ON mobile_saved_search_receipts(issued_at);

CREATE TABLE mobile_saved_search_versions (
  id TEXT PRIMARY KEY NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
  version INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE mobile_saved_search_order_versions (
  id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER mobile_saved_search_version_insert AFTER INSERT ON saved_searches BEGIN
  INSERT INTO mobile_saved_search_order_versions VALUES (NEW.user_id, 1)
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_saved_search_version_update AFTER UPDATE OF name, query, filters ON saved_searches
WHEN OLD.name IS NOT NEW.name OR OLD.query IS NOT NEW.query OR OLD.filters IS NOT NEW.filters BEGIN
  INSERT INTO mobile_saved_search_versions VALUES (NEW.id, 1)
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  INSERT INTO mobile_saved_search_order_versions SELECT NEW.user_id, 1 WHERE OLD.name IS NOT NEW.name
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_saved_search_version_delete AFTER DELETE ON saved_searches BEGIN
  INSERT INTO mobile_saved_search_order_versions SELECT OLD.user_id, 1 WHERE EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_saved_search_order_insert AFTER INSERT ON mobile_saved_search_order BEGIN
  INSERT INTO mobile_saved_search_order_versions SELECT user_id, 1 FROM saved_searches WHERE id = NEW.search_id
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_saved_search_order_update AFTER UPDATE OF position ON mobile_saved_search_order
WHEN OLD.position IS NOT NEW.position BEGIN
  INSERT INTO mobile_saved_search_order_versions SELECT user_id, 1 FROM saved_searches WHERE id = NEW.search_id
    ON CONFLICT(id) DO UPDATE SET version = version + 1;
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
