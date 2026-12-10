-- Distinguish frame-local metadata from changes that can affect an ancestor's visible descendants.
ALTER TABLE mobile_catalog_changes ADD COLUMN structural INTEGER NOT NULL DEFAULT 1;
DROP TRIGGER mobile_catalog_pages_insert;
DROP TRIGGER mobile_catalog_pages_update;

CREATE TRIGGER mobile_catalog_pages_insert AFTER INSERT ON pages
WHEN NEW.kind <> 'row'
  OR EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_destinations WHERE page_id = NEW.id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  VALUES (
    CASE WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id) THEN 'page_move' ELSE 'page' END,
    NEW.id, NEW.workspace_id, NEW.parent_id, EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id)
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
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, previous_scope_id, parent_id, previous_parent_id, structural)
  VALUES (
    CASE WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.parent_id IS NOT OLD.parent_id THEN 'page_move' ELSE 'page' END,
    NEW.id, NEW.workspace_id, OLD.workspace_id, NEW.parent_id, OLD.parent_id,
    NEW.deleted_at IS NOT OLD.deleted_at OR NEW.kind IS NOT OLD.kind
  );
END;

DROP TRIGGER mobile_catalog_pages_position;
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
  -- Page-only clients cannot infer which directly shared roots were touched from a parent marker.
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  SELECT 'shared_order', NEW.id, NEW.workspace_id, NEW.parent_id, 0
  WHERE EXISTS (SELECT 1 FROM page_permissions WHERE page_id = NEW.id)
     OR EXISTS (SELECT 1 FROM page_group_permissions WHERE page_id = NEW.id);
END;

-- Preserve the principal for shares removed by page deletion. S04 still treats ordinary deletion
-- as a continuation of its frozen snapshot rather than a live grant revocation.
CREATE TRIGGER mobile_catalog_deleted_page_user_grant AFTER DELETE ON page_permissions
WHEN NOT EXISTS (SELECT 1 FROM pages WHERE id = OLD.page_id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_page_grant_delete', OLD.user_id);
END;

CREATE TRIGGER mobile_catalog_deleted_page_group_grant AFTER DELETE ON page_group_permissions
WHEN NOT EXISTS (SELECT 1 FROM pages WHERE id = OLD.page_id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('group_page_grant_delete', OLD.group_id);
END;

CREATE INDEX mobile_catalog_changed_edges_idx ON mobile_catalog_changes(entity_id, seq)
  WHERE entity IN ('page_move', 'page_delete');
CREATE INDEX mobile_catalog_changed_parents_idx ON mobile_catalog_changes(previous_parent_id, seq)
  WHERE entity IN ('page_move', 'page_delete');

-- A missing sidecar on an already initialized database is an explicit operator rotation.
ALTER TABLE sync_instance ADD COLUMN mobile_checkpoint_seen INTEGER NOT NULL DEFAULT 0;
