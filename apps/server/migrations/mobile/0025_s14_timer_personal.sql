CREATE TABLE mobile_personal_timer_clocks (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prefs_rev INTEGER NOT NULL,
  state_rev INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE mobile_personal_timer_writes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  command_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  target TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, command_id)
) WITHOUT ROWID;
CREATE INDEX mobile_personal_timer_writes_issued ON mobile_personal_timer_writes(issued_at);

CREATE TRIGGER mobile_personal_timer_insert AFTER INSERT ON plugin_user_store
WHEN NEW.plugin_id = 'timer' AND NEW.key IN ('prefs', 'state') BEGIN
  INSERT INTO mobile_personal_timer_clocks VALUES (NEW.user_id, NEW.key = 'prefs', NEW.key = 'state')
    ON CONFLICT (user_id) DO UPDATE SET prefs_rev = prefs_rev + excluded.prefs_rev, state_rev = state_rev + excluded.state_rev;
END;
CREATE TRIGGER mobile_personal_timer_update AFTER UPDATE ON plugin_user_store
WHEN NEW.plugin_id = 'timer' AND NEW.key IN ('prefs', 'state') BEGIN
  INSERT INTO mobile_personal_timer_clocks VALUES (NEW.user_id, NEW.key = 'prefs', NEW.key = 'state')
    ON CONFLICT (user_id) DO UPDATE SET prefs_rev = prefs_rev + excluded.prefs_rev, state_rev = state_rev + excluded.state_rev;
END;
CREATE TRIGGER mobile_personal_timer_delete AFTER DELETE ON plugin_user_store
WHEN OLD.plugin_id = 'timer' AND OLD.key IN ('prefs', 'state') AND EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id) BEGIN
  INSERT INTO mobile_personal_timer_clocks VALUES (OLD.user_id, OLD.key = 'prefs', OLD.key = 'state')
    ON CONFLICT (user_id) DO UPDATE SET prefs_rev = prefs_rev + excluded.prefs_rev, state_rev = state_rev + excluded.state_rev;
END;
