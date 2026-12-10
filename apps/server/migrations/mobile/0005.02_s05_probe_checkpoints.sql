-- An unchanged public cursor can privately carry on beyond the retained prefix.
CREATE TABLE mobile_catalog_probe_checkpoints (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  base_seq INTEGER NOT NULL,
  scanned_seq INTEGER NOT NULL
) WITHOUT ROWID;

-- A large burst of someone else's visits can cross the retention boundary between probes.
-- Retain only the newest discarded visit per account, and a barrier for all other changes.
CREATE TABLE mobile_catalog_prune_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  through_seq INTEGER NOT NULL,
  unsafe_seq INTEGER NOT NULL
);
INSERT INTO mobile_catalog_prune_state
SELECT 1, coalesce(min(seq) - 1, 0), coalesce(min(seq) - 1, 0) FROM mobile_catalog_changes;

CREATE TABLE mobile_catalog_pruned_visits (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
) WITHOUT ROWID;

DROP TRIGGER mobile_catalog_changes_prune;
CREATE TRIGGER mobile_catalog_changes_prune AFTER INSERT ON mobile_catalog_changes
WHEN NEW.seq % 1000 = 0 AND NEW.seq > 200000
BEGIN
  UPDATE mobile_catalog_prune_state SET
    unsafe_seq = coalesce((
      SELECT max(seq) FROM mobile_catalog_changes
      WHERE seq <= NEW.seq - 200000 AND entity <> 'recent'
    ), unsafe_seq),
    through_seq = NEW.seq - 200000
  WHERE id = 1;
  INSERT INTO mobile_catalog_pruned_visits (user_id, seq)
  SELECT c.scope_id, max(c.seq) FROM mobile_catalog_changes c JOIN users u ON u.id = c.scope_id
  WHERE c.seq <= NEW.seq - 200000 AND c.entity = 'recent'
  GROUP BY c.scope_id
  ON CONFLICT(user_id) DO UPDATE SET seq = excluded.seq;
  DELETE FROM mobile_catalog_changes WHERE seq <= NEW.seq - 200000;
END;

CREATE INDEX mobile_catalog_parent_reference_idx ON mobile_catalog_changes(parent_id) WHERE parent_id IS NOT NULL;

DROP TRIGGER mobile_catalog_pages_delete;
CREATE TRIGGER mobile_catalog_pages_delete BEFORE DELETE ON pages
BEGIN
  -- Always preserve the parent edge, even for a row made childless by an earlier delete or move.
  -- An ordinary row's edge is used only for ancestry unless it currently or recently had children.
  INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, deleted, structural)
  VALUES ('page_delete', OLD.id, OLD.workspace_id, OLD.parent_id, 1,
    OLD.kind <> 'row'
    OR EXISTS (SELECT 1 FROM pages WHERE parent_id = OLD.id)
    OR EXISTS (SELECT 1 FROM mobile_catalog_changes WHERE parent_id = OLD.id)
    OR EXISTS (
      SELECT 1 FROM mobile_catalog_changes WHERE previous_parent_id = OLD.id AND entity IN ('page_move', 'page_delete')
    )
  );
END;
