-- Keep account-scoped acknowledgements after the originating device signs out.
CREATE TABLE mobile_space_admin_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (user_id, incarnation, receipt_id)
) WITHOUT ROWID;

CREATE INDEX mobile_space_admin_receipts_expiry ON mobile_space_admin_receipts(issued_at);

-- This latch survives account removal. Only the original setup attempt can read the single encrypted reply.
CREATE TABLE mobile_first_run (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  receipt_id TEXT,
  proof_hash TEXT,
  incarnation TEXT,
  expires_at INTEGER,
  payload_hash TEXT,
  outcome TEXT
);

INSERT INTO mobile_first_run (id)
SELECT 1 WHERE EXISTS (SELECT 1 FROM users)
  OR EXISTS (SELECT 1 FROM audit_events WHERE action = 'account.created' AND json_extract(details, '$.via') = 'setup');

CREATE TRIGGER mobile_first_run_latch
AFTER INSERT ON users
WHEN NOT EXISTS (SELECT 1 FROM mobile_first_run WHERE id = 1)
BEGIN
  INSERT INTO mobile_first_run (id) VALUES (1);
END;
