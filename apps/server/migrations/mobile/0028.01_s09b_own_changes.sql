-- The session whose command is being applied. Empty outside that command's savepoint.
CREATE TABLE mobile_command_writer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_id TEXT NOT NULL
);

-- The latest unbroken run of changes one device made to a column's cells, or to the order of a
-- database's columns. A proof taken inside the run is still current for that device.
CREATE TABLE mobile_database_own_cells (
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL REFERENCES database_properties(id) ON DELETE CASCADE,
  first INTEGER NOT NULL,
  last INTEGER NOT NULL,
  PRIMARY KEY (session_id, property_id)
) WITHOUT ROWID;
CREATE INDEX mobile_database_own_cells_property ON mobile_database_own_cells(property_id);

CREATE TABLE mobile_database_own_order (
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  first INTEGER NOT NULL,
  last INTEGER NOT NULL,
  PRIMARY KEY (session_id, database_id)
) WITHOUT ROWID;
CREATE INDEX mobile_database_own_order_database ON mobile_database_own_order(database_id);

CREATE TRIGGER mobile_database_own_cells_insert AFTER INSERT ON mobile_database_property_versions
WHEN NEW.cells > 0 AND EXISTS (SELECT 1 FROM mobile_command_writer)
BEGIN
  INSERT INTO mobile_database_own_cells SELECT session_id, NEW.property_id, 0, NEW.cells FROM mobile_command_writer WHERE true
    ON CONFLICT(session_id, property_id) DO UPDATE SET first = excluded.first, last = excluded.last;
END;

CREATE TRIGGER mobile_database_own_cells_update AFTER UPDATE OF cells ON mobile_database_property_versions
WHEN NEW.cells <> OLD.cells AND EXISTS (SELECT 1 FROM mobile_command_writer)
BEGIN
  INSERT INTO mobile_database_own_cells SELECT session_id, NEW.property_id, OLD.cells, NEW.cells FROM mobile_command_writer WHERE true
    ON CONFLICT(session_id, property_id) DO UPDATE SET
      first = CASE WHEN last = excluded.first THEN first ELSE excluded.first END, last = excluded.last;
END;

CREATE TRIGGER mobile_database_own_order_insert AFTER INSERT ON mobile_database_property_order
WHEN EXISTS (SELECT 1 FROM mobile_command_writer)
BEGIN
  INSERT INTO mobile_database_own_order SELECT session_id, NEW.database_id, 0, NEW.version FROM mobile_command_writer WHERE true
    ON CONFLICT(session_id, database_id) DO UPDATE SET first = excluded.first, last = excluded.last;
END;

CREATE TRIGGER mobile_database_own_order_update AFTER UPDATE OF version ON mobile_database_property_order
WHEN NEW.version <> OLD.version AND EXISTS (SELECT 1 FROM mobile_command_writer)
BEGIN
  INSERT INTO mobile_database_own_order SELECT session_id, NEW.database_id, OLD.version, NEW.version FROM mobile_command_writer WHERE true
    ON CONFLICT(session_id, database_id) DO UPDATE SET
      first = CASE WHEN last = excluded.first THEN first ELSE excluded.first END, last = excluded.last;
END;
