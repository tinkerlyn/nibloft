-- An edit marker avoids parsing or signing every field clock when building a snapshot.
ALTER TABLE pages ADD COLUMN mobile_catalog_edit_version INTEGER;

CREATE TRIGGER mobile_catalog_page_edit_version
AFTER UPDATE OF field_clock, title, icon, parent_id, workspace_id, position ON pages
WHEN (NEW.kind NOT IN ('block', 'row') OR (NEW.kind = 'row' AND
  EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id))) AND (
  NEW.title IS NOT OLD.title OR NEW.icon IS NOT OLD.icon
  OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.parent_id IS NOT OLD.parent_id OR NEW.position IS NOT OLD.position
  OR (NEW.field_clock IS NOT OLD.field_clock AND (
    NEW.field_clock ->> 'title' IS NOT OLD.field_clock ->> 'title'
    OR NEW.field_clock ->> 'icon' IS NOT OLD.field_clock ->> 'icon'
    OR NEW.field_clock ->> 'parentId' IS NOT OLD.field_clock ->> 'parentId'
    OR NEW.field_clock ->> 'position' IS NOT OLD.field_clock ->> 'position'
  ))
)
BEGIN
  UPDATE pages SET mobile_catalog_edit_version = coalesce(mobile_catalog_edit_version, 0) + 1 WHERE id = NEW.id;
END;

-- A lock is part of the opted-in sidebar projection. The existing page triggers
-- still own hierarchy, title, icon and rank changes.
CREATE TRIGGER mobile_catalog_page_lock AFTER UPDATE OF locked ON pages
WHEN NEW.locked IS NOT OLD.locked AND (
  NEW.kind <> 'row' OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id)
)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  VALUES ('page_sidebar', NEW.id, NEW.workspace_id, NEW.parent_id, 0);
END;

-- A desktop merge or queued command can advance a base without changing its
-- value. Desktop rank changes already have a parent journal marker. Browser
-- rank normalization sets the sync clock in the same nested update.
CREATE TRIGGER mobile_catalog_page_edit_clock AFTER UPDATE OF field_clock ON pages
WHEN NEW.field_clock IS NOT OLD.field_clock
  AND NEW.sync_clock IS OLD.sync_clock
  AND NEW.title IS OLD.title AND NEW.icon IS OLD.icon
  AND NEW.workspace_id IS OLD.workspace_id AND NEW.parent_id IS OLD.parent_id AND NEW.position IS OLD.position
  AND (
    NEW.field_clock ->> 'title' IS NOT OLD.field_clock ->> 'title'
    OR NEW.field_clock ->> 'icon' IS NOT OLD.field_clock ->> 'icon'
    OR NEW.field_clock ->> 'parentId' IS NOT OLD.field_clock ->> 'parentId'
    OR NEW.field_clock ->> 'position' IS NOT OLD.field_clock ->> 'position'
  ) AND (NEW.kind <> 'row' OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id))
  AND (EXISTS (SELECT 1 FROM sync_state WHERE key = 'applying' AND value IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM mobile_catalog_reorder_batch))
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  VALUES ('page_sidebar', NEW.id, NEW.workspace_id, NEW.parent_id, 0);
END;
