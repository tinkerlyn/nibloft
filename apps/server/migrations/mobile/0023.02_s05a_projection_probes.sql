-- An older projection may skip events that a newer projection needs.
CREATE TABLE mobile_catalog_projection_checkpoints (
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  projection INTEGER NOT NULL,
  incarnation TEXT NOT NULL,
  base_seq INTEGER NOT NULL,
  scanned_seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, projection)
) WITHOUT ROWID;
