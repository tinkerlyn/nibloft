CREATE TABLE mobile_push_sender (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  binding TEXT NOT NULL
);

CREATE TABLE mobile_push_installations (
  installation_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT REFERENCES mobile_device_sessions(id) ON DELETE SET NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  binding TEXT NOT NULL,
  categories INTEGER NOT NULL DEFAULT 0,
  opted_in_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('preparing', 'active', 'stale', 'removing')),
  intent_id TEXT,
  intent_until INTEGER,
  grant TEXT,
  work_until INTEGER,
  redeem_expires_at INTEGER,
  commit_error TEXT,
  control_at INTEGER NOT NULL DEFAULT 0,
  control_attempts INTEGER NOT NULL DEFAULT 0,
  revoke_until INTEGER,
  capability_id TEXT,
  lease_until INTEGER,
  receipt_intent TEXT,
  receipt_grant_hash TEXT,
  feedback_at INTEGER,
  feedback_until INTEGER
);
CREATE UNIQUE INDEX mobile_push_installation_session ON mobile_push_installations(session_id) WHERE state <> 'removing';
CREATE INDEX mobile_push_installation_account ON mobile_push_installations(user_id, binding);
CREATE INDEX mobile_push_installation_control ON mobile_push_installations(control_at) WHERE grant IS NOT NULL OR state = 'removing';
CREATE INDEX mobile_push_installation_feedback ON mobile_push_installations(feedback_at) WHERE feedback_at IS NOT NULL;

CREATE TABLE mobile_push_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL REFERENCES mobile_push_installations(installation_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  is_page_mention INTEGER NOT NULL DEFAULT 0 CHECK (is_page_mention IN (0, 1)),
  kind TEXT NOT NULL CHECK (kind IN ('reminder_due', 'comment_reply', 'mention')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  retry_at INTEGER,
  send_expires_at INTEGER,
  clock_corrected INTEGER NOT NULL DEFAULT 0 CHECK (clock_corrected IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  event_handle TEXT,
  accepted_at INTEGER,
  UNIQUE (installation_id, source_id, source_version, kind, is_page_mention)
);
CREATE UNIQUE INDEX mobile_push_event_handle ON mobile_push_events(event_handle) WHERE event_handle IS NOT NULL;
CREATE INDEX mobile_push_event_queued_account ON mobile_push_events(user_id, (kind = 'reminder_due')) WHERE retry_at IS NOT NULL;
CREATE INDEX mobile_push_event_settled_lane ON mobile_push_events((kind = 'reminder_due'), created_at, id) WHERE retry_at IS NULL;
CREATE INDEX mobile_push_event_settled_account ON mobile_push_events(user_id, (kind = 'reminder_due'), created_at, id) WHERE retry_at IS NULL;
CREATE INDEX mobile_push_event_recent ON mobile_push_events(installation_id, kind, created_at);
CREATE INDEX mobile_push_event_ready ON mobile_push_events(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX mobile_push_event_expiry ON mobile_push_events(created_at);

-- Closing the consent row and erasing event details is part of the session/account change.
CREATE TRIGGER mobile_push_end_installation AFTER UPDATE OF state ON mobile_push_installations
WHEN NEW.state = 'removing' AND OLD.state <> 'removing'
BEGIN
  DELETE FROM mobile_push_events WHERE installation_id = NEW.installation_id;
  UPDATE mobile_push_installations SET
    session_id = NULL, user_id = NULL, categories = 0, grant = NULL, intent_id = NULL, intent_until = NULL, commit_error = NULL, work_until = NULL,
    redeem_expires_at = NULL, control_at = 0, control_attempts = 0, capability_id = NULL, lease_until = NULL,
    receipt_intent = NULL, receipt_grant_hash = NULL, feedback_at = NULL, feedback_until = NULL
  WHERE installation_id = NEW.installation_id;
END;

CREATE TRIGGER mobile_push_revoke_session AFTER UPDATE OF revoked_at ON mobile_device_sessions
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mobile_push_installations SET state = 'removing' WHERE session_id = NEW.id AND state <> 'removing';
END;

CREATE TRIGGER mobile_push_delete_session BEFORE DELETE ON mobile_device_sessions
BEGIN
  UPDATE mobile_push_installations SET state = 'removing' WHERE session_id = OLD.id AND state <> 'removing';
END;

CREATE TRIGGER mobile_push_disable_user AFTER UPDATE OF disabled ON users WHEN NEW.disabled <> 0
BEGIN
  UPDATE mobile_push_installations SET state = 'removing' WHERE user_id = NEW.id AND state <> 'removing';
END;

-- Only unsent events use queue slots. Lane 1 is reserved for reminders.
CREATE TABLE mobile_push_lane_counts (
  lane INTEGER PRIMARY KEY CHECK (lane IN (0, 1)),
  unsent INTEGER NOT NULL DEFAULT 0 CHECK (unsent >= 0),
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled >= 0)
);
INSERT INTO mobile_push_lane_counts (lane) VALUES (0), (1);

CREATE TRIGGER mobile_push_limit_events BEFORE INSERT ON mobile_push_events
WHEN NEW.retry_at IS NOT NULL AND (
  (SELECT unsent FROM mobile_push_lane_counts WHERE lane = (NEW.kind = 'reminder_due')) >= 5000
  OR EXISTS (
    SELECT 1 FROM mobile_push_events
    WHERE user_id = NEW.user_id AND (kind = 'reminder_due') = (NEW.kind = 'reminder_due')
      AND retry_at IS NOT NULL LIMIT 1 OFFSET 63
  )
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Prune the oldest settled entries within each account and lane. Queue space is independent of this history.
CREATE VIEW mobile_push_trim_history(lane, user_id) AS SELECT NULL, NULL WHERE 0;
CREATE TRIGGER mobile_push_trim_settled INSTEAD OF INSERT ON mobile_push_trim_history
BEGIN
  DELETE FROM mobile_push_events WHERE id IN (
    SELECT id FROM mobile_push_events
    WHERE user_id = NEW.user_id AND (kind = 'reminder_due') = NEW.lane AND retry_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 128
  );
  DELETE FROM mobile_push_events WHERE id = (
    SELECT id FROM mobile_push_events
    WHERE (kind = 'reminder_due') = NEW.lane AND retry_at IS NULL
    ORDER BY created_at, id LIMIT 1
  ) AND (SELECT settled FROM mobile_push_lane_counts WHERE lane = NEW.lane) > 10000;
END;

CREATE TRIGGER mobile_push_count_insert AFTER INSERT ON mobile_push_events
BEGIN
  UPDATE mobile_push_lane_counts
    SET unsent = unsent + (NEW.retry_at IS NOT NULL), settled = settled + (NEW.retry_at IS NULL)
    WHERE lane = (NEW.kind = 'reminder_due');
  INSERT INTO mobile_push_trim_history SELECT (NEW.kind = 'reminder_due'), NEW.user_id WHERE NEW.retry_at IS NULL;
END;

CREATE TRIGGER mobile_push_count_update AFTER UPDATE OF retry_at ON mobile_push_events
WHEN (OLD.retry_at IS NULL) <> (NEW.retry_at IS NULL)
BEGIN
  UPDATE mobile_push_lane_counts
    SET unsent = unsent + CASE WHEN NEW.retry_at IS NULL THEN -1 ELSE 1 END,
        settled = settled + CASE WHEN NEW.retry_at IS NULL THEN 1 ELSE -1 END
    WHERE lane = (NEW.kind = 'reminder_due');
  INSERT INTO mobile_push_trim_history SELECT (NEW.kind = 'reminder_due'), NEW.user_id WHERE NEW.retry_at IS NULL;
END;

CREATE TRIGGER mobile_push_count_delete AFTER DELETE ON mobile_push_events
BEGIN
  UPDATE mobile_push_lane_counts
    SET unsent = unsent - (OLD.retry_at IS NOT NULL), settled = settled - (OLD.retry_at IS NULL)
    WHERE lane = (OLD.kind = 'reminder_due');
END;

-- The notification inserts already selected their live audiences through the browser producers.
CREATE VIEW mobile_push_publish(user_id, source_id, source_version, kind, event_at, is_page_mention) AS
SELECT NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER mobile_push_publish_event INSTEAD OF INSERT ON mobile_push_publish
BEGIN
  INSERT INTO mobile_push_events (installation_id, user_id, source_id, source_version, kind, is_page_mention, created_at, expires_at, retry_at)
  SELECT i.installation_id, NEW.user_id, NEW.source_id, NEW.source_version, NEW.kind, coalesce(NEW.is_page_mention, 0), CAST(NEW.event_at / 1000 AS INTEGER), CAST(NEW.event_at / 1000 AS INTEGER) + 300,
    CASE WHEN i.state = 'active' AND i.lease_until > CAST(NEW.event_at / 1000 AS INTEGER)
      AND (NEW.kind = 'reminder_due' OR NOT EXISTS (
        SELECT 1 FROM mobile_push_events e
        WHERE e.installation_id = i.installation_id AND e.kind = NEW.kind
          AND ((e.retry_at IS NOT NULL AND e.expires_at > CAST(NEW.event_at / 1000 AS INTEGER)) OR e.accepted_at > CAST(NEW.event_at / 1000 AS INTEGER) - 60)
      )) THEN CAST(NEW.event_at / 1000 AS INTEGER) ELSE NULL END
  FROM mobile_push_sender m
  JOIN mobile_push_installations i ON i.binding = m.binding AND i.user_id = NEW.user_id
  JOIN mobile_device_sessions s ON s.id = i.session_id AND s.user_id = i.user_id
  JOIN users u ON u.id = i.user_id
  WHERE m.id = 1 AND i.state IN ('active', 'stale') AND i.opted_in_at <= NEW.event_at
    AND i.categories & CASE NEW.kind WHEN 'reminder_due' THEN 1 WHEN 'comment_reply' THEN 2 WHEN 'mention' THEN 4 END <> 0
    AND s.client_id = 'nibloft-ipad' AND s.revoked_at IS NULL AND s.expires_at > NEW.event_at
    AND s.absolute_expires_at > NEW.event_at AND u.disabled = 0
  ON CONFLICT(installation_id, source_id, source_version, kind, is_page_mention) DO NOTHING;
END;

CREATE TRIGGER mobile_push_comment_event AFTER INSERT ON comment_notifications
BEGIN
  INSERT INTO mobile_push_publish VALUES (NEW.user_id, NEW.id, 0,
    CASE NEW.kind WHEN 'mention' THEN 'mention' ELSE 'comment_reply' END, NEW.created_at, 0);
END;


CREATE TRIGGER mobile_push_page_mention_event AFTER INSERT ON page_mentions
BEGIN
  INSERT INTO mobile_push_publish VALUES (NEW.user_id, NEW.id, 0, 'mention', NEW.created_at, 1);
END;
