-- What the section "Files" of a row lists is part of what a device is told about the row (`files` in its frame): a file that is added,
-- renamed or deleted moves the revision of the row's database, and has that one row compared.

CREATE TRIGGER mobile_database_file_insert AFTER INSERT ON attachments
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1 AND EXISTS (SELECT 1 FROM pages WHERE id = NEW.page_id AND kind = 'row');
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT parent_id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.page_id AND kind = 'row' AND parent_id IS NOT NULL
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id, row_id)
  SELECT parent_id, id FROM pages WHERE id = NEW.page_id AND kind = 'row' AND parent_id IS NOT NULL;
END;

CREATE TRIGGER mobile_database_file_rename AFTER UPDATE OF filename ON attachments WHEN NEW.filename IS NOT OLD.filename
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1 AND EXISTS (SELECT 1 FROM pages WHERE id = NEW.page_id AND kind = 'row');
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT parent_id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.page_id AND kind = 'row' AND parent_id IS NOT NULL
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id, row_id)
  SELECT parent_id, id FROM pages WHERE id = NEW.page_id AND kind = 'row' AND parent_id IS NOT NULL;
END;

CREATE TRIGGER mobile_database_file_delete AFTER DELETE ON attachments
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1 AND EXISTS (SELECT 1 FROM pages WHERE id = OLD.page_id AND kind = 'row');
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT parent_id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.page_id AND kind = 'row' AND parent_id IS NOT NULL
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id, row_id)
  SELECT parent_id, id FROM pages WHERE id = OLD.page_id AND kind = 'row' AND parent_id IS NOT NULL;
END;
