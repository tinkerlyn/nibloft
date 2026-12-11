-- Capture commands can be resumed on any active device for the account.
CREATE TABLE mobile_capture_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (json_valid(outcome)),
  PRIMARY KEY (user_id, incarnation, command_id)
) WITHOUT ROWID;

CREATE INDEX mobile_capture_receipts_expiry ON mobile_capture_receipts(issued_at);
