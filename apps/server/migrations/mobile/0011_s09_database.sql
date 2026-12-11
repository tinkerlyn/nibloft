CREATE TABLE mobile_database_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL,
  people_seq INTEGER NOT NULL DEFAULT 0,
  plugins_seq INTEGER NOT NULL DEFAULT 0
);
INSERT INTO mobile_database_clock (id, seq) VALUES (1, 0);

CREATE TABLE mobile_database_revisions (
  database_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
);

CREATE TABLE mobile_database_checkpoints (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX mobile_database_checkpoints_session_idx ON mobile_database_checkpoints (session_id, expires_at);
CREATE INDEX mobile_database_checkpoints_expiry_idx ON mobile_database_checkpoints (expires_at);

CREATE TABLE mobile_database_index_heads (
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  selection TEXT NOT NULL,
  cursor_id TEXT NOT NULL REFERENCES mobile_database_checkpoints(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  used_at INTEGER NOT NULL,
  frame_count INTEGER NOT NULL,
  PRIMARY KEY (session_id, selection)
) WITHOUT ROWID;
CREATE INDEX mobile_database_index_heads_cursor_idx ON mobile_database_index_heads (cursor_id);
CREATE INDEX mobile_database_index_heads_account_idx ON mobile_database_index_heads (account_id, used_at);
CREATE INDEX mobile_database_index_heads_database_idx ON mobile_database_index_heads (database_id);
CREATE INDEX mobile_database_index_heads_age_idx ON mobile_database_index_heads (used_at);

CREATE TABLE mobile_database_index_frames (
  session_id TEXT NOT NULL,
  selection TEXT NOT NULL,
  frame_key TEXT NOT NULL,
  digest BLOB NOT NULL,
  row_id TEXT,
  parent_id TEXT,
  PRIMARY KEY (session_id, selection, frame_key),
  FOREIGN KEY (session_id, selection) REFERENCES mobile_database_index_heads(session_id, selection) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TRIGGER mobile_database_page_insert AFTER INSERT ON pages
WHEN NEW.kind IN ('row', 'database')
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = CASE WHEN NEW.kind = 'row' THEN NEW.parent_id ELSE NEW.id END AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_page_update AFTER UPDATE OF parent_id, workspace_id, title, icon, props, position, created_at, updated_at, created_by, updated_by, deleted_at, locked, kind, template, page_type, cover, cover_position ON pages
WHEN (NEW.kind IN ('row', 'database') OR OLD.kind IN ('row', 'database'))
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = CASE WHEN NEW.kind = 'row' THEN NEW.parent_id ELSE NEW.id END AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = CASE WHEN OLD.kind = 'row' THEN OLD.parent_id ELSE OLD.id END AND kind = 'database'
    AND id IS NOT CASE WHEN NEW.kind = 'row' THEN NEW.parent_id ELSE NEW.id END
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_row_delete AFTER DELETE ON pages
WHEN OLD.kind = 'row'
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.parent_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_property_insert AFTER INSERT ON database_properties
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_property_delete AFTER DELETE ON database_properties
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_property_update AFTER UPDATE OF database_id, name, type, config, position ON database_properties
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.database_id AND kind = 'database' AND OLD.database_id IS NOT NEW.database_id
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_view_insert AFTER INSERT ON database_views
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_view_delete AFTER DELETE ON database_views
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_view_update AFTER UPDATE OF database_id, name, type, config, position, owner_page_id, owner_block_id, orphaned_at ON database_views
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.database_id AND kind = 'database' AND OLD.database_id IS NOT NEW.database_id
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_database_person_update AFTER UPDATE OF name ON users
WHEN NEW.name IS NOT OLD.name
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, people_seq = people_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_database_person_insert AFTER INSERT ON users BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, people_seq = people_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_database_person_delete AFTER DELETE ON users BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, people_seq = people_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_database_plugin_insert AFTER INSERT ON plugins BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, plugins_seq = plugins_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_database_plugin_update AFTER UPDATE ON plugins BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, plugins_seq = plugins_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_database_plugin_delete AFTER DELETE ON plugins BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1, plugins_seq = plugins_seq + 1 WHERE id = 1;
END;
