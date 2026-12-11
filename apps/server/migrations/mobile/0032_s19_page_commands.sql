CREATE TABLE mobile_cover_drafts (
  attachment_id TEXT PRIMARY KEY NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mobile_cover_drafts_expiry ON mobile_cover_drafts(expires_at);
CREATE INDEX mobile_cover_drafts_session ON mobile_cover_drafts(session_id);

-- A browser or device may attach a pending upload. Once attached it follows normal cover cleanup.
CREATE TRIGGER mobile_cover_draft_attached AFTER UPDATE OF cover ON pages
WHEN NEW.cover IS NOT NULL AND substr(NEW.cover, 1, 17) = '/api/attachments/'
BEGIN
  DELETE FROM mobile_cover_drafts WHERE attachment_id = substr(NEW.cover, 18);
END;

ALTER TABLE pages ADD COLUMN mobile_cover_version INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER mobile_cover_version AFTER UPDATE OF cover, cover_position, cover_credit ON pages
WHEN NEW.cover IS NOT OLD.cover OR NEW.cover_position IS NOT OLD.cover_position OR NEW.cover_credit IS NOT OLD.cover_credit
BEGIN
  UPDATE pages SET mobile_cover_version = mobile_cover_version + 1 WHERE id = NEW.id;
END;

CREATE TRIGGER mobile_catalog_extended_edit AFTER UPDATE OF mobile_cover_version, field_clock ON pages
WHEN (NEW.kind NOT IN ('block', 'row') OR (NEW.kind = 'row' AND
  EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.id))) AND (
  NEW.mobile_cover_version IS NOT OLD.mobile_cover_version OR
  -- The page insertion already publishes its initial lifecycle and field clock.
  (OLD.field_clock ->> 'deletedAt' IS NOT NULL AND NEW.field_clock ->> 'deletedAt' IS NOT OLD.field_clock ->> 'deletedAt')
)
BEGIN
  UPDATE pages SET mobile_catalog_edit_version = coalesce(mobile_catalog_edit_version, 0) + 1 WHERE id = NEW.id;
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
  VALUES ('page_sidebar', NEW.id, NEW.workspace_id, NEW.parent_id, 0);
END;
