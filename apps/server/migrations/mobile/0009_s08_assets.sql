CREATE TABLE mobile_asset_stages (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  input TEXT NOT NULL CHECK (json_valid(input)),
  size INTEGER NOT NULL,
  offset INTEGER NOT NULL DEFAULT 0 CHECK (offset >= 0 AND offset <= size),
  expires_at INTEGER NOT NULL
);
CREATE INDEX mobile_asset_stages_account ON mobile_asset_stages(user_id, incarnation, expires_at);
CREATE INDEX mobile_asset_stages_expiry ON mobile_asset_stages(expires_at);

-- Originals are immutable. Publish a catalog event when one enters or leaves the attachment set.
CREATE TRIGGER mobile_assets_insert AFTER INSERT ON attachments BEGIN
  INSERT INTO mobile_catalog_changes (entity, entity_id, scope_id, parent_id, structural)
    SELECT 'page', id, workspace_id, parent_id, 0 FROM pages WHERE id = NEW.page_id;
END;

CREATE TRIGGER mobile_assets_delete AFTER DELETE ON attachments BEGIN
  INSERT INTO mobile_catalog_changes (entity, entity_id, scope_id, parent_id, structural)
    SELECT 'page', id, workspace_id, parent_id, 0 FROM pages WHERE id = OLD.page_id;
END;
