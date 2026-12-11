CREATE INDEX mobile_catalog_trash_order_idx ON pages(workspace_id, deleted_at DESC, id DESC)
WHERE deleted_at IS NOT NULL AND kind <> 'block';

CREATE TRIGGER mobile_catalog_trash_insert AFTER INSERT ON pages
WHEN NEW.deleted_at IS NOT NULL AND NEW.kind <> 'block'
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  VALUES ('trash', NEW.id, NEW.workspace_id, NEW.parent_id, 0);
END;

CREATE TRIGGER mobile_catalog_trash_update
AFTER UPDATE OF deleted_at, workspace_id, parent_id, title, icon, kind, page_type ON pages
WHEN (NEW.deleted_at IS NOT NULL OR OLD.deleted_at IS NOT NULL) AND (NEW.kind <> 'block' OR OLD.kind <> 'block') AND (
  NEW.deleted_at IS NOT OLD.deleted_at OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.parent_id IS NOT OLD.parent_id
  OR NEW.title IS NOT OLD.title OR NEW.icon IS NOT OLD.icon OR NEW.kind IS NOT OLD.kind OR NEW.page_type IS NOT OLD.page_type
)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, previous_scope_id, parent_id, previous_parent_id, structural)
  VALUES ('trash', NEW.id, NEW.workspace_id, OLD.workspace_id, NEW.parent_id, OLD.parent_id, 0);
END;

CREATE TRIGGER mobile_catalog_trash_delete BEFORE DELETE ON pages
WHEN OLD.deleted_at IS NOT NULL AND OLD.kind <> 'block'
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, deleted, structural)
  VALUES ('trash', OLD.id, OLD.workspace_id, OLD.parent_id, 1, 0);
END;

CREATE TABLE mobile_catalog_sidebar_status (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  plugins TEXT NOT NULL DEFAULT '[]',
  latest_release TEXT,
  running_version TEXT
);
INSERT INTO mobile_catalog_sidebar_status(id) VALUES (1);

CREATE TRIGGER mobile_catalog_sidebar_plugins AFTER UPDATE OF plugins ON mobile_catalog_sidebar_status
WHEN NEW.plugins IS NOT OLD.plugins
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, structural) VALUES ('sidebar_plugins', 'instance', 0);
END;

CREATE TRIGGER mobile_catalog_sidebar_release AFTER UPDATE OF latest_release, running_version ON mobile_catalog_sidebar_status
WHEN NEW.latest_release IS NOT OLD.latest_release OR NEW.running_version IS NOT OLD.running_version
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, structural) VALUES ('sidebar_release', 'instance', 0);
END;

CREATE TRIGGER mobile_catalog_sidebar_account AFTER UPDATE OF dismissed_update, role, locale ON users
WHEN NEW.dismissed_update IS NOT OLD.dismissed_update OR NEW.role IS NOT OLD.role OR NEW.locale IS NOT OLD.locale
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, structural) VALUES ('sidebar_account', NEW.id, 0);
END;
