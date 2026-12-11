-- A catalog position names one account's projection. The scan clock stays private.
CREATE TABLE mobile_catalog_reader_positions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  projection INTEGER NOT NULL,
  incarnation TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  scanned_seq INTEGER NOT NULL,
  frame_count INTEGER NOT NULL,
  digest TEXT NOT NULL,
  core_digest TEXT NOT NULL,
  metadata_revision TEXT,
  author_proof TEXT,
  PRIMARY KEY (user_id, projection, incarnation, ordinal)
) WITHOUT ROWID;
CREATE INDEX mobile_catalog_reader_positions_lookup ON mobile_catalog_reader_positions(user_id, projection, incarnation, seq, metadata_revision);

-- Snapshot cursors must still detect a revoke/regrant after the scan journal prunes.
CREATE TABLE mobile_catalog_access_heads (
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (entity, entity_id)
) WITHOUT ROWID;
CREATE TRIGGER mobile_catalog_access_head AFTER INSERT ON mobile_catalog_changes
WHEN NEW.entity IN ('user_grants', 'group_grants', 'guest_policy')
BEGIN
  INSERT INTO mobile_catalog_access_heads VALUES (NEW.entity, NEW.entity_id, NEW.seq)
  ON CONFLICT(entity, entity_id) DO UPDATE SET seq = excluded.seq;
END;

-- Reader positions replace the old per-session scans and global prune barriers.
DROP TRIGGER mobile_catalog_changes_prune;
CREATE TRIGGER mobile_catalog_changes_prune AFTER INSERT ON mobile_catalog_changes
WHEN NEW.seq % 1000 = 0 AND NEW.seq > 200000
BEGIN
  DELETE FROM mobile_catalog_changes WHERE seq <= NEW.seq - 200000;
END;
DROP TABLE mobile_catalog_probe_checkpoints;
DROP TABLE mobile_catalog_projection_checkpoints;
DROP TABLE mobile_catalog_prune_state;
DROP TABLE mobile_catalog_pruned_visits;
