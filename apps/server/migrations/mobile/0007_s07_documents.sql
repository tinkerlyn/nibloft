CREATE TABLE mobile_document_heads (
  page_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE mobile_document_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL
);
INSERT INTO mobile_document_clock VALUES (1, 0);

CREATE TRIGGER mobile_documents_body_created AFTER INSERT ON pages
WHEN NEW.kind IN ('page', 'row')
  AND coalesce(NEW.page_type, 'document') = 'document'
  AND NEW.content_state IS NOT NULL
BEGIN
  UPDATE mobile_document_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_document_heads(page_id, seq) SELECT NEW.id, seq FROM mobile_document_clock WHERE id = 1;
END;

-- Each body has one head. Body saves do not consume catalog journal entries.
CREATE TRIGGER mobile_documents_body_changed AFTER UPDATE OF content_state ON pages
WHEN NEW.kind IN ('page', 'row')
  AND coalesce(NEW.page_type, 'document') = 'document'
  AND NEW.content_state IS NOT OLD.content_state
BEGIN
  UPDATE mobile_document_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_document_heads(page_id, seq) SELECT NEW.id, seq FROM mobile_document_clock WHERE id = 1
  ON CONFLICT (page_id) DO UPDATE SET seq = excluded.seq;
END;
