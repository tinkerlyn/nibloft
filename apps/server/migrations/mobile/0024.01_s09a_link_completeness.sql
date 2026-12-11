-- Count the expected distinct array members independently of the link table.
-- A reader can verify a reverse lookup by counting the members it enumerates.
CREATE TABLE mobile_database_delta_link_counts (
  database_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  members INTEGER NOT NULL,
  PRIMARY KEY (database_id, target_id)
) WITHOUT ROWID;

CREATE TRIGGER mobile_database_delta_link_counts_trim AFTER UPDATE OF members ON mobile_database_delta_link_counts
WHEN NEW.members = 0
BEGIN
  DELETE FROM mobile_database_delta_link_counts WHERE database_id = NEW.database_id AND target_id = NEW.target_id;
END;

INSERT INTO mobile_database_delta_link_counts
SELECT database_id, target_id, count(*)
FROM (SELECT DISTINCT * FROM mobile_database_delta_live_links)
GROUP BY database_id, target_id;

CREATE TRIGGER mobile_database_delta_link_counts_insert AFTER INSERT ON pages WHEN NEW.kind = 'row'
BEGIN
  INSERT INTO mobile_database_delta_link_counts (database_id, target_id, members)
  SELECT database_id, target_id, count(DISTINCT property_id)
  FROM mobile_database_delta_live_links WHERE row_id = NEW.id
  GROUP BY database_id, target_id
  ON CONFLICT (database_id, target_id) DO UPDATE SET members = members + excluded.members;
END;

CREATE TRIGGER mobile_database_delta_link_counts_delete BEFORE DELETE ON pages WHEN OLD.kind = 'row'
BEGIN
  INSERT INTO mobile_database_delta_link_counts (database_id, target_id, members)
  SELECT database_id, target_id, -count(DISTINCT property_id)
  FROM mobile_database_delta_live_links WHERE row_id = OLD.id
  GROUP BY database_id, target_id
  ON CONFLICT (database_id, target_id) DO UPDATE SET members = members + excluded.members;
END;

-- Scalar cell edits leave the expected array membership unchanged.
CREATE TRIGGER mobile_database_delta_link_counts_before_update BEFORE UPDATE OF parent_id, props, kind, template, deleted_at ON pages
WHEN OLD.kind = 'row' AND (OLD.parent_id IS NOT NEW.parent_id OR OLD.kind IS NOT NEW.kind
  OR OLD.template IS NOT NEW.template OR OLD.deleted_at IS NOT NEW.deleted_at
  OR (OLD.props IS NOT NEW.props AND
    (SELECT json_group_object(key, value) FROM json_each(CASE WHEN json_valid(OLD.props) THEN OLD.props ELSE '{}' END) WHERE type = 'array')
    IS NOT
    (SELECT json_group_object(key, value) FROM json_each(CASE WHEN json_valid(NEW.props) THEN NEW.props ELSE '{}' END) WHERE type = 'array')))
BEGIN
  INSERT INTO mobile_database_delta_link_counts (database_id, target_id, members)
  SELECT database_id, target_id, -count(DISTINCT property_id)
  FROM mobile_database_delta_live_links WHERE row_id = OLD.id
  GROUP BY database_id, target_id
  ON CONFLICT (database_id, target_id) DO UPDATE SET members = members + excluded.members;
END;

CREATE TRIGGER mobile_database_delta_link_counts_after_update AFTER UPDATE OF parent_id, props, kind, template, deleted_at ON pages
WHEN NEW.kind = 'row' AND (OLD.parent_id IS NOT NEW.parent_id OR OLD.kind IS NOT NEW.kind
  OR OLD.template IS NOT NEW.template OR OLD.deleted_at IS NOT NEW.deleted_at
  OR (OLD.props IS NOT NEW.props AND
    (SELECT json_group_object(key, value) FROM json_each(CASE WHEN json_valid(OLD.props) THEN OLD.props ELSE '{}' END) WHERE type = 'array')
    IS NOT
    (SELECT json_group_object(key, value) FROM json_each(CASE WHEN json_valid(NEW.props) THEN NEW.props ELSE '{}' END) WHERE type = 'array')))
BEGIN
  INSERT INTO mobile_database_delta_link_counts (database_id, target_id, members)
  SELECT database_id, target_id, count(DISTINCT property_id)
  FROM mobile_database_delta_live_links WHERE row_id = NEW.id
  GROUP BY database_id, target_id
  ON CONFLICT (database_id, target_id) DO UPDATE SET members = members + excluded.members;
END;
