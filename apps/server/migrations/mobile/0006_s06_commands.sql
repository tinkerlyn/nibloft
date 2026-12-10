CREATE TABLE mobile_command_receipts (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (json_valid(outcome)),
  PRIMARY KEY (user_id, session_id, incarnation, command_id)
) WITHOUT ROWID;

CREATE INDEX mobile_command_receipts_expiry ON mobile_command_receipts(issued_at);
CREATE INDEX mobile_command_receipts_session ON mobile_command_receipts(session_id);

-- Keep a monotonic cutoff so a clock rollback cannot make pruned UUIDs admissible again.
CREATE TABLE mobile_command_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cutoff INTEGER NOT NULL
);
INSERT INTO mobile_command_retention VALUES (1, 0);

CREATE TABLE mobile_command_effects (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  incarnation TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (json_valid(effect))
);

-- Keep iPad ordering clocks separate from the desktop protocol's wall clocks.
CREATE TABLE mobile_command_field_order (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  state TEXT NOT NULL,
  clock INTEGER NOT NULL,
  PRIMARY KEY (page_id, field)
) WITHOUT ROWID;
