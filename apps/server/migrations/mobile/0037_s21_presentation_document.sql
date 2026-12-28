-- The presentation document (Drizzle migration database_presentations) is part of every copy of a database: a change of it moves the
-- database's revision, and has the whole copy compared.

CREATE TRIGGER mobile_database_presentation_insert AFTER INSERT ON database_presentations
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
END;

CREATE TRIGGER mobile_database_presentation_update AFTER UPDATE OF version, document ON database_presentations
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = NEW.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id) VALUES (NEW.database_id);
END;

CREATE TRIGGER mobile_database_presentation_delete AFTER DELETE ON database_presentations
BEGIN
  UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1;
  INSERT INTO mobile_database_revisions (database_id, seq)
  SELECT id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages WHERE id = OLD.database_id AND kind = 'database'
  ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO mobile_database_delta_events (database_id) VALUES (OLD.database_id);
END;
