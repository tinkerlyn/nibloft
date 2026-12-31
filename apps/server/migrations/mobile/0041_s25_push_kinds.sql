-- Pushes about the notices of watching, and about what was put off until later.
DROP TRIGGER mobile_push_comment_event;
DROP TRIGGER mobile_push_page_mention_event;
DROP VIEW mobile_push_publish;

-- The outbox with two more kinds and with what an event is about. The triggers come after its rows: their numbers are counted already.
CREATE TABLE mobile_push_events_before AS SELECT * FROM mobile_push_events;
CREATE TABLE mobile_push_events_last AS SELECT seq FROM sqlite_sequence WHERE name = 'mobile_push_events';
DROP TABLE mobile_push_events;
CREATE TABLE mobile_push_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL REFERENCES mobile_push_installations(installation_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('reminder', 'comment', 'page_mention', 'notice')),
  kind TEXT NOT NULL CHECK (kind IN ('reminder_due', 'comment_reply', 'mention', 'assigned', 'watched')),
  -- One that was put off until later and came back: the version is the time it was put off to, and the kind reminder_due.
  again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  retry_at INTEGER,
  send_expires_at INTEGER,
  clock_corrected INTEGER NOT NULL DEFAULT 0 CHECK (clock_corrected IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  event_handle TEXT,
  accepted_at INTEGER,
  UNIQUE (installation_id, source, source_id, source_version, kind, again)
);
INSERT INTO mobile_push_events (id, installation_id, user_id, source_id, source_version, source, kind, again, created_at, expires_at, retry_at, send_expires_at, clock_corrected, attempts, idempotency_key, event_handle, accepted_at)
SELECT id, installation_id, user_id, source_id, source_version, CASE WHEN kind = 'reminder_due' THEN 'reminder' WHEN is_page_mention THEN 'page_mention' ELSE 'comment' END, kind, 0, created_at, expires_at, retry_at, send_expires_at, clock_corrected, attempts, idempotency_key, event_handle, accepted_at
FROM mobile_push_events_before;
DROP TABLE mobile_push_events_before;
-- No number is given twice, also if the last ones were cleaned away.
UPDATE sqlite_sequence SET seq = max(seq, coalesce((SELECT seq FROM mobile_push_events_last), 0)) WHERE name = 'mobile_push_events';
DROP TABLE mobile_push_events_last;
CREATE UNIQUE INDEX mobile_push_event_handle ON mobile_push_events(event_handle) WHERE event_handle IS NOT NULL;
CREATE INDEX mobile_push_event_queued_account ON mobile_push_events(user_id, (kind = 'reminder_due')) WHERE retry_at IS NOT NULL;
CREATE INDEX mobile_push_event_settled_lane ON mobile_push_events((kind = 'reminder_due'), created_at, id) WHERE retry_at IS NULL;
CREATE INDEX mobile_push_event_settled_account ON mobile_push_events(user_id, (kind = 'reminder_due'), created_at, id) WHERE retry_at IS NULL;
CREATE INDEX mobile_push_event_recent ON mobile_push_events(installation_id, kind, created_at);
CREATE INDEX mobile_push_event_ready ON mobile_push_events(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX mobile_push_event_expiry ON mobile_push_events(created_at);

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

-- What is put here goes to each iPad of this person that wants it. The rights are asked when it is sent, not here.
CREATE VIEW mobile_push_publish(user_id, source, source_id, source_version, kind, again, event_at) AS
SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER mobile_push_publish_event INSTEAD OF INSERT ON mobile_push_publish
BEGIN
  INSERT INTO mobile_push_events (installation_id, user_id, source, source_id, source_version, kind, again, created_at, expires_at, retry_at)
  SELECT i.installation_id, NEW.user_id, NEW.source, NEW.source_id, NEW.source_version, NEW.kind, NEW.again, CAST(NEW.event_at / 1000 AS INTEGER), CAST(NEW.event_at / 1000 AS INTEGER) + 300,
    CASE WHEN i.state = 'active' AND i.lease_until > CAST(NEW.event_at / 1000 AS INTEGER)
      AND ((NEW.kind = 'reminder_due' AND NEW.again = 0) OR NOT EXISTS (
        SELECT 1 FROM mobile_push_events e
        WHERE e.installation_id = i.installation_id AND e.kind = NEW.kind AND e.again = NEW.again
          AND ((e.retry_at IS NOT NULL AND e.expires_at > CAST(NEW.event_at / 1000 AS INTEGER)) OR e.accepted_at > CAST(NEW.event_at / 1000 AS INTEGER) - 60)
      )) THEN CAST(NEW.event_at / 1000 AS INTEGER) ELSE NULL END
  FROM mobile_push_sender m
  JOIN mobile_push_installations i ON i.binding = m.binding AND i.user_id = NEW.user_id
  JOIN mobile_device_sessions s ON s.id = i.session_id AND s.user_id = i.user_id
  JOIN users u ON u.id = i.user_id
  WHERE m.id = 1 AND i.state IN ('active', 'stale') AND i.opted_in_at <= NEW.event_at
    AND i.categories & CASE NEW.kind WHEN 'reminder_due' THEN 1 WHEN 'comment_reply' THEN 2 WHEN 'mention' THEN 4 WHEN 'assigned' THEN 8 WHEN 'watched' THEN 16 END <> 0
    -- A notice about both is one push, that about the assignment.
    AND NOT (NEW.kind = 'watched' AND EXISTS (
      SELECT 1 FROM mobile_push_events e
      WHERE e.installation_id = i.installation_id AND e.source = NEW.source AND e.source_id = NEW.source_id AND e.kind = 'assigned'
    ))
    AND s.client_id = 'nibloft-ipad' AND s.revoked_at IS NULL AND s.expires_at > NEW.event_at
    AND s.absolute_expires_at > NEW.event_at AND u.disabled = 0
  ON CONFLICT(installation_id, source, source_id, source_version, kind, again) DO NOTHING;
END;

CREATE TRIGGER mobile_push_comment_event AFTER INSERT ON comment_notifications
BEGIN
  INSERT INTO mobile_push_publish VALUES (NEW.user_id, 'comment', NEW.id, 0,
    CASE NEW.kind WHEN 'mention' THEN 'mention' ELSE 'comment_reply' END, 0, NEW.created_at);
END;

CREATE TRIGGER mobile_push_page_mention_event AFTER INSERT ON page_mentions
BEGIN
  INSERT INTO mobile_push_publish VALUES (NEW.user_id, 'page_mention', NEW.id, 0, 'mention', 0, NEW.created_at);
END;

-- The worker looks every few seconds for what comes back. Few are put off, so these stay small.
CREATE INDEX mobile_push_later_notices ON notifications(later_until) WHERE later_until IS NOT NULL;
CREATE INDEX mobile_push_later_comments ON comment_notifications(later_until) WHERE later_until IS NOT NULL;
CREATE INDEX mobile_push_later_mentions ON page_mentions(later_until) WHERE later_until IS NOT NULL;
CREATE INDEX mobile_push_later_reminders ON reminders(later_until) WHERE later_until IS NOT NULL;
