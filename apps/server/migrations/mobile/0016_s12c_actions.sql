CREATE TABLE mobile_action_versions (
  kind TEXT NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  action_id TEXT NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY (kind, page_id, action_id)
) WITHOUT ROWID;

CREATE TABLE mobile_action_block_hashes (
  page_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  hashes TEXT NOT NULL
) WITHOUT ROWID;

-- A body write clears the derived index. The document writer installs the new hashes in the same commit.
CREATE TRIGGER mobile_action_clear_block_hashes AFTER UPDATE OF content_json ON pages
WHEN EXISTS (SELECT 1 FROM mobile_action_block_hashes WHERE page_id = NEW.id)
BEGIN
  DELETE FROM mobile_action_block_hashes WHERE page_id = NEW.id;
END;

-- A reverted edit or a replacement under the same ID still invalidates an offline action.
CREATE TRIGGER mobile_action_automation_insert AFTER INSERT ON automations
BEGIN
  INSERT OR REPLACE INTO mobile_action_versions VALUES ('automation', NEW.database_id, NEW.id, lower(hex(randomblob(16))));
END;

CREATE TRIGGER mobile_action_automation_update AFTER UPDATE OF database_id, name, trigger, steps ON automations
WHEN OLD.database_id IS NOT NEW.database_id OR OLD.name IS NOT NEW.name
  OR OLD.trigger IS NOT NEW.trigger OR OLD.steps IS NOT NEW.steps
BEGIN
  INSERT OR REPLACE INTO mobile_action_versions VALUES ('automation', NEW.database_id, NEW.id, lower(hex(randomblob(16))));
END;

CREATE TRIGGER mobile_action_automation_delete AFTER DELETE ON automations
BEGIN
  DELETE FROM mobile_action_versions WHERE kind = 'automation' AND page_id = OLD.database_id AND action_id = OLD.id;
END;

CREATE TRIGGER mobile_action_column_insert AFTER INSERT ON database_properties WHEN NEW.type = 'button'
BEGIN
  INSERT OR REPLACE INTO mobile_action_versions VALUES ('column', NEW.database_id, NEW.id, lower(hex(randomblob(16))));
END;

CREATE TRIGGER mobile_action_column_update AFTER UPDATE OF database_id, type, config, name ON database_properties
WHEN (NEW.type = 'button' OR OLD.type = 'button') AND (OLD.database_id IS NOT NEW.database_id OR OLD.type IS NOT NEW.type
  OR OLD.name IS NOT NEW.name OR json_extract(OLD.config, '$.button') IS NOT json_extract(NEW.config, '$.button'))
BEGIN
  INSERT OR REPLACE INTO mobile_action_versions VALUES ('column', NEW.database_id, NEW.id, lower(hex(randomblob(16))));
END;

CREATE TRIGGER mobile_action_column_delete AFTER DELETE ON database_properties
BEGIN
  DELETE FROM mobile_action_versions WHERE kind = 'column' AND page_id = OLD.database_id AND action_id = OLD.id;
END;
