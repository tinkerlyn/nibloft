CREATE TABLE mobile_step_up_flows (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_class TEXT NOT NULL,
  flow_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT UNIQUE,
  redirect_uri TEXT NOT NULL,
  state TEXT NOT NULL,
  challenge TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE mobile_step_up_grants (
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_class TEXT NOT NULL,
  authenticated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, action_class)
) WITHOUT ROWID;

CREATE TABLE mobile_preference_clocks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  clock INTEGER NOT NULL,
  mobile_order INTEGER,
  PRIMARY KEY (user_id, field)
) WITHOUT ROWID;

CREATE TRIGGER mobile_preference_clock AFTER UPDATE OF locale, date_order, sidebar_hidden, email_prefs ON users
BEGIN
  INSERT INTO mobile_preference_clocks (user_id, field, clock)
    SELECT NEW.id, field, CAST(unixepoch('subsec') * 1000 AS INTEGER)
    FROM (
      SELECT 'locale' AS field WHERE NEW.locale IS NOT OLD.locale
      UNION ALL SELECT 'dateOrder' WHERE NEW.date_order IS NOT OLD.date_order
      UNION ALL SELECT 'sidebarHidden' WHERE NEW.sidebar_hidden IS NOT OLD.sidebar_hidden
      UNION ALL SELECT 'email.' || changes.key FROM (
        SELECT key FROM json_each(NEW.email_prefs) UNION SELECT key FROM json_each(OLD.email_prefs)
      ) changes
      WHERE (NEW.email_prefs -> changes.key) IS NOT (OLD.email_prefs -> changes.key)
    )
    WHERE true
    ON CONFLICT (user_id, field) DO UPDATE SET clock = max(excluded.clock, clock + 1), mobile_order = NULL;
END;
