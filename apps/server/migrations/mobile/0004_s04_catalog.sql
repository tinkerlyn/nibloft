-- Catalog metadata changes use their own sequence. Desktop sync keeps its existing journal.
CREATE TABLE mobile_catalog_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  scope_id TEXT,
  previous_scope_id TEXT,
  parent_id TEXT,
  previous_parent_id TEXT,
  deleted INTEGER NOT NULL DEFAULT 0
);
-- Ordinary edits only need the primary sequence index. Continuation checks index security events.
CREATE INDEX mobile_catalog_changes_hierarchy_idx ON mobile_catalog_changes(seq, entity_id)
  WHERE entity IN ('page_move', 'page_delete');
CREATE INDEX mobile_catalog_changes_user_grants_idx ON mobile_catalog_changes(entity_id, seq) WHERE entity = 'user_grants';
CREATE INDEX mobile_catalog_changes_group_grants_idx ON mobile_catalog_changes(entity_id, seq) WHERE entity = 'group_grants';
CREATE INDEX mobile_catalog_changes_guest_policy_idx ON mobile_catalog_changes(seq) WHERE entity = 'guest_policy';

-- Prune in batches. Readers behind the retained prefix must take a fresh snapshot.
CREATE TRIGGER mobile_catalog_changes_prune AFTER INSERT ON mobile_catalog_changes
WHEN NEW.seq % 1000 = 0 AND NEW.seq > 200000
BEGIN
  DELETE FROM mobile_catalog_changes WHERE seq <= NEW.seq - 200000;
END;

-- Reverse lookups avoid scanning account references for each row in a database write.
CREATE INDEX IF NOT EXISTS mobile_catalog_favorites_page_idx ON favorites(page_id);
CREATE INDEX IF NOT EXISTS mobile_catalog_visits_page_idx ON page_visits(page_id);
CREATE INDEX IF NOT EXISTS mobile_catalog_home_page_idx ON users(home_page_id) WHERE home_page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mobile_catalog_inbox_page_idx ON users(inbox_page_id) WHERE inbox_page_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mobile_catalog_capture_page_idx ON users(
  CASE WHEN json_valid(capture_target) THEN json_extract(capture_target, '$.pageId') END
);

CREATE VIEW IF NOT EXISTS mobile_catalog_destinations AS
  SELECT home_page_id AS page_id FROM users WHERE home_page_id IS NOT NULL
  UNION ALL SELECT inbox_page_id FROM users WHERE inbox_page_id IS NOT NULL
  UNION ALL SELECT CASE WHEN json_valid(capture_target) THEN json_extract(capture_target, '$.pageId') END FROM users;

CREATE VIEW IF NOT EXISTS mobile_catalog_row_references AS
  SELECT page_id FROM page_permissions
  UNION ALL SELECT page_id FROM page_group_permissions
  UNION ALL SELECT page_id FROM favorites
  UNION ALL SELECT page_id FROM page_visits
  UNION ALL SELECT page_id FROM mobile_catalog_destinations;

-- The server opens and clears this marker inside the transaction that changes the sibling order.
CREATE TABLE IF NOT EXISTS mobile_catalog_reorder_batch (
  id INTEGER PRIMARY KEY CHECK(id = 1)
);
CREATE TABLE IF NOT EXISTS mobile_catalog_reorder_parents (
  workspace_id TEXT NOT NULL,
  parent_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS mobile_catalog_reorder_parent_idx
  ON mobile_catalog_reorder_parents(workspace_id, parent_id IS NULL, coalesce(parent_id, ''));

CREATE TRIGGER mobile_catalog_pages_insert AFTER INSERT ON pages
WHEN NEW.kind <> 'row'
  OR EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_destinations WHERE page_id = NEW.id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id)
  VALUES (
    CASE WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id) THEN 'page_move' ELSE 'page' END,
    NEW.id, NEW.workspace_id, NEW.parent_id
  );
END;

CREATE TRIGGER mobile_catalog_pages_update
AFTER UPDATE OF parent_id, workspace_id, title, icon, deleted_at, kind, page_type, created_at ON pages
WHEN (
    NEW.parent_id IS NOT OLD.parent_id
    OR NEW.workspace_id IS NOT OLD.workspace_id
    OR NEW.title IS NOT OLD.title
    OR NEW.icon IS NOT OLD.icon
    OR NEW.deleted_at IS NOT OLD.deleted_at
    OR NEW.kind IS NOT OLD.kind
    OR NEW.page_type IS NOT OLD.page_type
    OR NEW.created_at IS NOT OLD.created_at
  ) AND (
    NEW.kind <> 'row' OR OLD.kind <> 'row'
    OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id)
    OR ((NEW.workspace_id IS NOT OLD.workspace_id OR NEW.parent_id IS NOT OLD.parent_id OR NEW.deleted_at IS NOT OLD.deleted_at)
      AND EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id))
  )
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, previous_scope_id, parent_id, previous_parent_id)
  VALUES (
    CASE WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.parent_id IS NOT OLD.parent_id THEN 'page_move' ELSE 'page' END,
    NEW.id, NEW.workspace_id, OLD.workspace_id, NEW.parent_id, OLD.parent_id
  );
END;

CREATE TRIGGER mobile_catalog_pages_position AFTER UPDATE OF position ON pages
WHEN NEW.position IS NOT OLD.position
  AND NOT (
    NEW.parent_id IS NOT OLD.parent_id
    OR NEW.workspace_id IS NOT OLD.workspace_id
    OR NEW.title IS NOT OLD.title
    OR NEW.icon IS NOT OLD.icon
    OR NEW.deleted_at IS NOT OLD.deleted_at
    OR NEW.kind IS NOT OLD.kind
    OR NEW.page_type IS NOT OLD.page_type
    OR NEW.created_at IS NOT OLD.created_at
  )
  AND (NEW.kind <> 'row' OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id))
BEGIN
  INSERT INTO mobile_catalog_reorder_parents (workspace_id, parent_id)
  SELECT NEW.workspace_id, NEW.parent_id WHERE EXISTS (SELECT 1 FROM mobile_catalog_reorder_batch)
  ON CONFLICT DO NOTHING;
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id)
  SELECT 'children_order', coalesce(NEW.parent_id, NEW.workspace_id), NEW.workspace_id, NEW.parent_id
  WHERE NOT EXISTS (SELECT 1 FROM mobile_catalog_reorder_batch);
END;

-- Read row references before foreign-key cascades remove them.
CREATE TRIGGER mobile_catalog_pages_delete BEFORE DELETE ON pages
WHEN OLD.kind <> 'row'
  OR EXISTS (SELECT 1 FROM pages WHERE parent_id = OLD.id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = OLD.id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, deleted)
  VALUES ('page_delete', OLD.id, OLD.workspace_id, OLD.parent_id, 1);
END;

CREATE TRIGGER mobile_catalog_spaces_insert AFTER INSERT ON workspaces BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('space', NEW.id);
END;

CREATE TRIGGER mobile_catalog_spaces_update AFTER UPDATE OF name, kind, icon, created_at ON workspaces
WHEN NEW.name IS NOT OLD.name OR NEW.kind IS NOT OLD.kind OR NEW.icon IS NOT OLD.icon OR NEW.created_at IS NOT OLD.created_at
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('space', NEW.id);
END;

CREATE TRIGGER mobile_catalog_spaces_delete AFTER DELETE ON workspaces BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, deleted) VALUES ('space', OLD.id, 1);
END;

CREATE TRIGGER mobile_catalog_user_sidebar
AFTER UPDATE OF home_page_id, inbox_page_id, capture_target, sidebar_hidden, space_order ON users
WHEN NEW.home_page_id IS NOT OLD.home_page_id OR NEW.inbox_page_id IS NOT OLD.inbox_page_id
  OR NEW.capture_target IS NOT OLD.capture_target
  OR NEW.sidebar_hidden IS NOT OLD.sidebar_hidden OR NEW.space_order IS NOT OLD.space_order
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('sidebar', NEW.id);
END;

CREATE TRIGGER mobile_catalog_user_eligibility AFTER UPDATE OF role, disabled ON users
WHEN NEW.role IS NOT OLD.role OR NEW.disabled IS NOT OLD.disabled
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.id);
END;

CREATE TRIGGER mobile_catalog_favorites_insert AFTER INSERT ON favorites BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id) VALUES ('favorite', NEW.page_id, NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_favorites_update AFTER UPDATE OF position, created_at ON favorites
WHEN NEW.position IS NOT OLD.position OR NEW.created_at IS NOT OLD.created_at
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id) VALUES ('favorite', NEW.page_id, NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_favorites_delete AFTER DELETE ON favorites BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, deleted) VALUES ('favorite', OLD.page_id, OLD.user_id, 1);
END;

CREATE TRIGGER mobile_catalog_page_visits_insert AFTER INSERT ON page_visits BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id) VALUES ('recent', NEW.page_id, NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_page_visits_update AFTER UPDATE OF visited_at ON page_visits
WHEN NEW.visited_at IS NOT OLD.visited_at
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id) VALUES ('recent', NEW.page_id, NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_page_visits_delete AFTER DELETE ON page_visits BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, deleted) VALUES ('recent', OLD.page_id, OLD.user_id, 1);
END;

-- Invalidation is by user or group, with no writes per group member. Removing a page cascades
-- its shares. That is a structural deletion, distinct from revoking a share on a surviving page.
CREATE TRIGGER mobile_catalog_workspace_members_insert AFTER INSERT ON workspace_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_workspace_members_update AFTER UPDATE OF user_id, workspace_id, role ON workspace_members
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.role IS NOT OLD.role
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
  INSERT INTO mobile_catalog_changes(entity, entity_id) SELECT 'user_grants', OLD.user_id WHERE OLD.user_id IS NOT NEW.user_id;
END;

CREATE TRIGGER mobile_catalog_workspace_members_delete AFTER DELETE ON workspace_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', OLD.user_id);
END;

CREATE TRIGGER mobile_catalog_workspace_group_members_insert AFTER INSERT ON workspace_group_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', NEW.group_id);
END;

CREATE TRIGGER mobile_catalog_workspace_group_members_update AFTER UPDATE OF group_id, workspace_id, role ON workspace_group_members
WHEN NEW.group_id IS NOT OLD.group_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.role IS NOT OLD.role
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', NEW.group_id);
  INSERT INTO mobile_catalog_changes(entity, entity_id) SELECT 'group_grants', OLD.group_id WHERE OLD.group_id IS NOT NEW.group_id;
END;

CREATE TRIGGER mobile_catalog_workspace_group_members_delete AFTER DELETE ON workspace_group_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', OLD.group_id);
END;

CREATE TRIGGER mobile_catalog_group_members_insert AFTER INSERT ON group_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_group_members_update AFTER UPDATE OF user_id, group_id ON group_members
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.group_id IS NOT OLD.group_id
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
  INSERT INTO mobile_catalog_changes(entity, entity_id) SELECT 'user_grants', OLD.user_id WHERE OLD.user_id IS NOT NEW.user_id;
END;

CREATE TRIGGER mobile_catalog_group_members_delete AFTER DELETE ON group_members BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', OLD.user_id);
END;

CREATE TRIGGER mobile_catalog_page_permissions_insert AFTER INSERT ON page_permissions BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
END;

CREATE TRIGGER mobile_catalog_page_permissions_update AFTER UPDATE OF user_id, page_id, role ON page_permissions
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.page_id IS NOT OLD.page_id OR NEW.role IS NOT OLD.role
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', NEW.user_id);
  INSERT INTO mobile_catalog_changes(entity, entity_id) SELECT 'user_grants', OLD.user_id WHERE OLD.user_id IS NOT NEW.user_id;
END;

CREATE TRIGGER mobile_catalog_page_permissions_delete AFTER DELETE ON page_permissions
WHEN EXISTS (SELECT 1 FROM pages WHERE id = OLD.page_id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', OLD.user_id);
END;

CREATE TRIGGER mobile_catalog_page_group_permissions_insert AFTER INSERT ON page_group_permissions BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', NEW.group_id);
END;

CREATE TRIGGER mobile_catalog_page_group_permissions_update AFTER UPDATE OF group_id, page_id, role ON page_group_permissions
WHEN NEW.group_id IS NOT OLD.group_id OR NEW.page_id IS NOT OLD.page_id OR NEW.role IS NOT OLD.role
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', NEW.group_id);
  INSERT INTO mobile_catalog_changes(entity, entity_id) SELECT 'group_grants', OLD.group_id WHERE OLD.group_id IS NOT NEW.group_id;
END;

CREATE TRIGGER mobile_catalog_page_group_permissions_delete AFTER DELETE ON page_group_permissions
WHEN EXISTS (SELECT 1 FROM pages WHERE id = OLD.page_id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_grants', OLD.group_id);
END;

CREATE TRIGGER mobile_catalog_guest_policy_insert AFTER INSERT ON instance_settings
WHEN NEW.id = 'default' AND 1 IS NOT CASE WHEN json_valid(NEW.config) THEN coalesce(json_extract(NEW.config, '$.allowGuests'), 1) ELSE 1 END
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('guest_policy', 'default');
END;

CREATE TRIGGER mobile_catalog_guest_policy_update AFTER UPDATE OF config ON instance_settings
WHEN NEW.id = 'default' AND CASE WHEN json_valid(OLD.config) THEN coalesce(json_extract(OLD.config, '$.allowGuests'), 1) ELSE 1 END IS NOT CASE WHEN json_valid(NEW.config) THEN coalesce(json_extract(NEW.config, '$.allowGuests'), 1) ELSE 1 END
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('guest_policy', 'default');
END;

CREATE TRIGGER mobile_catalog_guest_policy_delete AFTER DELETE ON instance_settings
WHEN OLD.id = 'default' AND CASE WHEN json_valid(OLD.config) THEN coalesce(json_extract(OLD.config, '$.allowGuests'), 1) ELSE 1 END IS NOT 1
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('guest_policy', 'default');
END;
