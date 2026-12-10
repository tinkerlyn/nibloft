CREATE TABLE mobile_annotation_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL
);
INSERT INTO mobile_annotation_clock VALUES (1, 0);

CREATE TABLE mobile_annotation_heads (
  attachment_id TEXT PRIMARY KEY NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  head INTEGER NOT NULL,
  floor INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE mobile_annotation_retired_ids (
  attachment_id TEXT NOT NULL REFERENCES mobile_annotation_heads(attachment_id) ON DELETE CASCADE,
  annotation_id TEXT NOT NULL,
  PRIMARY KEY (attachment_id, annotation_id)
) WITHOUT ROWID;

INSERT INTO mobile_annotation_heads (attachment_id, head)
SELECT attachment_id, max(seq) FROM file_annotations GROUP BY attachment_id;

CREATE TRIGGER mobile_annotation_head_insert AFTER INSERT ON file_annotations
BEGIN
  INSERT INTO mobile_annotation_heads (attachment_id, head) VALUES (NEW.attachment_id, NEW.seq)
  ON CONFLICT (attachment_id) DO UPDATE SET head = max(head, excluded.head);
  UPDATE mobile_annotation_clock SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_annotation_head_update AFTER UPDATE OF seq ON file_annotations
BEGIN
  INSERT INTO mobile_annotation_heads (attachment_id, head) VALUES (NEW.attachment_id, NEW.seq)
  ON CONFLICT (attachment_id) DO UPDATE SET head = max(head, excluded.head);
  UPDATE mobile_annotation_clock SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_annotation_clock_delete AFTER DELETE ON file_annotations
BEGIN
  UPDATE mobile_annotation_clock SET seq = seq + 1 WHERE id = 1;
END;

-- Keep only the identity after purging a tombstone.
-- Attachment removal also removes its head and retired IDs.
CREATE TRIGGER mobile_annotation_retire AFTER DELETE ON file_annotations
WHEN EXISTS (SELECT 1 FROM attachments WHERE id = OLD.attachment_id)
BEGIN
  INSERT INTO mobile_annotation_retired_ids (attachment_id, annotation_id)
  SELECT attachment_id, OLD.id FROM mobile_annotation_heads
  WHERE attachment_id = OLD.attachment_id
  ON CONFLICT DO NOTHING;

  UPDATE mobile_annotation_heads
  SET floor = max(floor, OLD.seq)
  WHERE attachment_id = OLD.attachment_id;
END;

-- Account-wide uniqueness survives removal of the originating device session.
-- Keep the first session in the record and only return the outcome to that session.
CREATE TABLE mobile_annotation_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  incarnation TEXT NOT NULL,
  command_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (json_valid(outcome)),
  PRIMARY KEY (user_id, incarnation, command_id)
) WITHOUT ROWID;

CREATE INDEX mobile_annotation_receipts_expiry ON mobile_annotation_receipts(issued_at);

CREATE TRIGGER mobile_annotation_clock_receipt AFTER INSERT ON mobile_annotation_receipts
BEGIN
  UPDATE mobile_annotation_clock SET seq = seq + 1 WHERE id = 1;
END;
