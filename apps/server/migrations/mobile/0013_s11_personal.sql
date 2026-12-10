CREATE TABLE mobile_personal_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL,
  replica_seq INTEGER NOT NULL
);
INSERT INTO mobile_personal_clock VALUES (1, 0, 0);

CREATE TABLE mobile_personal_thread_events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  recipient_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('new_comment', 'reply', 'mention', 'resolve', 'reopen')),
  created_at INTEGER NOT NULL
);
CREATE INDEX mobile_personal_events_thread ON mobile_personal_thread_events(thread_id, seq);
CREATE INDEX mobile_personal_events_recipient ON mobile_personal_thread_events(recipient_id, thread_id);

INSERT INTO mobile_personal_thread_events(id, thread_id, comment_id, kind, created_at)
SELECT id, thread_id, id,
  CASE WHEN row_number() OVER (PARTITION BY thread_id ORDER BY created_at, rowid) = 1 THEN 'new_comment' ELSE 'reply' END,
  created_at FROM comments;
INSERT INTO mobile_personal_thread_events(id, thread_id, comment_id, recipient_id, kind, created_at)
SELECT n.id, c.thread_id, c.id, n.user_id, 'mention', n.created_at
FROM comment_notifications n JOIN comments c ON c.id = n.comment_id WHERE n.kind = 'mention';
INSERT INTO mobile_personal_thread_events(id, thread_id, kind, created_at)
SELECT lower(hex(randomblob(16))), id, 'resolve', resolved_at FROM comment_threads WHERE resolved_at IS NOT NULL;

CREATE TRIGGER mobile_personal_comment_added AFTER INSERT ON comments BEGIN
  INSERT INTO mobile_personal_thread_events(id, thread_id, comment_id, kind, created_at)
  VALUES (NEW.id, NEW.thread_id, NEW.id, CASE WHEN EXISTS (
    SELECT 1 FROM comments WHERE thread_id = NEW.thread_id AND id <> NEW.id
  ) THEN 'reply' ELSE 'new_comment' END, NEW.created_at);
END;
CREATE TRIGGER mobile_personal_thread_resolved AFTER UPDATE OF resolved_at, resolved_by ON comment_threads
WHEN NEW.resolved_at IS NOT OLD.resolved_at OR NEW.resolved_by IS NOT OLD.resolved_by BEGIN
  INSERT INTO mobile_personal_thread_events(id, thread_id, kind, created_at)
  VALUES (lower(hex(randomblob(16))), NEW.id, CASE WHEN NEW.resolved_at IS NULL THEN 'reopen' ELSE 'resolve' END,
    CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER mobile_personal_comment_mentioned AFTER INSERT ON comment_notifications WHEN NEW.kind = 'mention' BEGIN
  INSERT INTO mobile_personal_thread_events(id, thread_id, comment_id, recipient_id, kind, created_at)
  SELECT NEW.id, thread_id, id, NEW.user_id, 'mention', NEW.created_at FROM comments WHERE id = NEW.comment_id;
END;

CREATE TABLE mobile_personal_notification_dismissals (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_id TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, notification_id)
) WITHOUT ROWID;
CREATE TRIGGER mobile_personal_comment_notification_removed AFTER DELETE ON comment_notifications BEGIN
  DELETE FROM mobile_personal_notification_dismissals WHERE user_id = OLD.user_id AND notification_id = OLD.id;
END;
CREATE TRIGGER mobile_personal_page_mention_removed AFTER DELETE ON page_mentions BEGIN
  DELETE FROM mobile_personal_notification_dismissals WHERE user_id = OLD.user_id AND notification_id = OLD.id;
END;

CREATE TABLE mobile_personal_field_orders (
  target TEXT NOT NULL,
  field TEXT NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  clock INTEGER NOT NULL,
  PRIMARY KEY (target, field)
) WITHOUT ROWID;

CREATE TABLE mobile_personal_timer_logs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  row_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
) WITHOUT ROWID;
CREATE INDEX mobile_personal_timer_retention ON mobile_personal_timer_logs(issued_at);

-- Keep reply keys after deletion so a replay cannot recreate the comment.
CREATE TABLE mobile_personal_replies (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  command_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, command_id)
) WITHOUT ROWID;
CREATE INDEX mobile_personal_replies_retention ON mobile_personal_replies(issued_at);

CREATE INDEX mobile_personal_comment_authors ON comments(author_id, thread_id);

CREATE TABLE mobile_personal_notified_threads (
  notification_id TEXT PRIMARY KEY NOT NULL REFERENCES comment_notifications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX mobile_personal_notified_accounts ON mobile_personal_notified_threads(user_id, thread_id);
INSERT INTO mobile_personal_notified_threads
SELECT n.id, n.user_id, c.thread_id FROM comment_notifications n JOIN comments c ON c.id = n.comment_id;
CREATE TRIGGER mobile_personal_notified_thread AFTER INSERT ON comment_notifications BEGIN
  INSERT INTO mobile_personal_notified_threads
  SELECT NEW.id, NEW.user_id, thread_id FROM comments WHERE id = NEW.comment_id;
END;

-- Index raw mentions as well as delivered notifications. A page may be shared after a mention was written.
CREATE TABLE mobile_personal_comment_mentions (
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  PRIMARY KEY (comment_id, user_id)
) WITHOUT ROWID;
CREATE INDEX mobile_personal_mentioned_accounts ON mobile_personal_comment_mentions(user_id, thread_id);

CREATE TABLE mobile_personal_thread_activity (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  last_at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO mobile_personal_thread_activity
SELECT t.id, max(t.created_at, coalesce(t.resolved_at, 0), coalesce((
  SELECT max(coalesce(c.edited_at, c.created_at)) FROM comments c WHERE c.thread_id = t.id
), 0)) FROM comment_threads t;
CREATE TRIGGER mobile_personal_activity_thread AFTER INSERT ON comment_threads BEGIN
  INSERT INTO mobile_personal_thread_activity VALUES (NEW.id, NEW.created_at);
END;
CREATE TRIGGER mobile_personal_activity_reply AFTER INSERT ON comments BEGIN
  UPDATE mobile_personal_thread_activity SET last_at = max(last_at, NEW.created_at) WHERE thread_id = NEW.thread_id;
END;
CREATE TRIGGER mobile_personal_activity_edit AFTER UPDATE OF body, edited_at ON comments
WHEN NEW.body IS NOT OLD.body OR NEW.edited_at IS NOT OLD.edited_at BEGIN
  UPDATE mobile_personal_thread_activity
  SET last_at = max(last_at, coalesce(NEW.edited_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)))
  WHERE thread_id = NEW.thread_id;
END;
CREATE TRIGGER mobile_personal_activity_resolve AFTER UPDATE OF resolved_at, resolved_by ON comment_threads
WHEN NEW.resolved_at IS NOT OLD.resolved_at OR NEW.resolved_by IS NOT OLD.resolved_by BEGIN
  UPDATE mobile_personal_thread_activity
  SET last_at = max(last_at, coalesce(NEW.resolved_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)))
  WHERE thread_id = NEW.id;
END;

CREATE TABLE mobile_personal_comment_heads (
  page_id TEXT PRIMARY KEY NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE mobile_personal_comment_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL
);
INSERT INTO mobile_personal_comment_identity VALUES (1, 0);
CREATE INDEX mobile_personal_comment_resolvers ON comment_threads(resolved_by);
CREATE INDEX mobile_personal_page_mention_actors ON page_mentions(actor_id);
CREATE TRIGGER mobile_personal_comment_identity_update AFTER UPDATE OF name, avatar ON users
WHEN (NEW.name IS NOT OLD.name OR NEW.avatar IS NOT OLD.avatar) AND (
  EXISTS (SELECT 1 FROM comments WHERE author_id = NEW.id)
  OR EXISTS (SELECT 1 FROM comment_threads WHERE resolved_by = NEW.id)
  OR EXISTS (SELECT 1 FROM mobile_personal_comment_mentions WHERE user_id = NEW.id)
  OR EXISTS (SELECT 1 FROM page_mentions WHERE actor_id = NEW.id)
) BEGIN
  UPDATE mobile_personal_comment_identity SET seq = seq + 1 WHERE id = 1;
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- The replica clock tracks frame sources. Timer writes only advance the restore high-water mark.
CREATE VIEW mobile_personal_page_sources AS
SELECT page_id FROM page_tasks
UNION ALL SELECT page_id FROM reminders
UNION ALL SELECT page_id FROM comment_threads
UNION ALL SELECT page_id FROM page_mentions;

CREATE TRIGGER mobile_personal_clock_page_label
AFTER UPDATE OF title, icon, kind, page_type, locked ON pages
WHEN (NEW.title IS NOT OLD.title OR NEW.icon IS NOT OLD.icon OR NEW.kind IS NOT OLD.kind
  OR NEW.page_type IS NOT OLD.page_type OR NEW.locked IS NOT OLD.locked)
  AND EXISTS (SELECT 1 FROM mobile_personal_page_sources WHERE page_id = NEW.id)
BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- The browser picks its newest 2,000 open tasks when the list is full.
CREATE TRIGGER mobile_personal_clock_task_order AFTER UPDATE OF updated_at ON pages
WHEN NEW.updated_at IS NOT OLD.updated_at
  AND CASE WHEN EXISTS (SELECT 1 FROM page_tasks WHERE page_id = NEW.id AND checked = 0)
    THEN EXISTS (SELECT 1 FROM page_tasks WHERE checked = 0 LIMIT 1 OFFSET 2000) ELSE 0 END
BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- A structural edit can change the visibility of every descendant.
CREATE TRIGGER mobile_personal_clock_page_structure
AFTER UPDATE OF parent_id, workspace_id, deleted_at ON pages
WHEN (NEW.parent_id IS NOT OLD.parent_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.deleted_at IS NOT OLD.deleted_at)
  AND EXISTS (
    WITH RECURSIVE tree(id) AS (
      SELECT NEW.id UNION SELECT pages.id FROM pages JOIN tree ON pages.parent_id = tree.id
    )
    SELECT 1 FROM tree WHERE EXISTS (SELECT 1 FROM mobile_personal_page_sources WHERE page_id = tree.id)
  )
BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- Sync may insert a missing parent or delete a parent while leaving its children in place.
CREATE TRIGGER mobile_personal_clock_page_insert AFTER INSERT ON pages
WHEN CASE WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.id) THEN EXISTS (
  WITH RECURSIVE tree(id) AS (
    SELECT id FROM pages WHERE parent_id = NEW.id UNION SELECT pages.id FROM pages JOIN tree ON pages.parent_id = tree.id
  )
  SELECT 1 FROM tree WHERE EXISTS (SELECT 1 FROM mobile_personal_page_sources WHERE page_id = tree.id)
) ELSE 0 END BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_page_delete BEFORE DELETE ON pages
WHEN CASE WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = OLD.id) THEN EXISTS (
  WITH RECURSIVE tree(id) AS (
    SELECT id FROM pages WHERE parent_id = OLD.id UNION SELECT pages.id FROM pages JOIN tree ON pages.parent_id = tree.id
  )
  SELECT 1 FROM tree WHERE EXISTS (SELECT 1 FROM mobile_personal_page_sources WHERE page_id = tree.id)
) ELSE 0 END BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

CREATE TRIGGER mobile_personal_clock_tasks_insert AFTER INSERT ON page_tasks BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_tasks_update AFTER UPDATE ON page_tasks
WHEN NEW.page_id IS NOT OLD.page_id OR NEW.position IS NOT OLD.position OR NEW.block_id IS NOT OLD.block_id
  OR NEW.text IS NOT OLD.text OR NEW.checked IS NOT OLD.checked OR NEW.date IS NOT OLD.date
  OR NEW.mentions IS NOT OLD.mentions OR NEW.repeat IS NOT OLD.repeat OR NEW.checked_at IS NOT OLD.checked_at BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_tasks_delete AFTER DELETE ON page_tasks BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comments_insert AFTER INSERT ON comments BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comments_update AFTER UPDATE ON comments BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comments_delete AFTER DELETE ON comments BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_threads_insert AFTER INSERT ON comment_threads BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_threads_update AFTER UPDATE ON comment_threads BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_threads_delete AFTER DELETE ON comment_threads BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_notifications_insert AFTER INSERT ON comment_notifications BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_notifications_update AFTER UPDATE ON comment_notifications BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_notifications_delete AFTER DELETE ON comment_notifications BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_reminders_insert AFTER INSERT ON reminders BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_reminders_update AFTER UPDATE ON reminders
WHEN NEW.page_id IS NOT OLD.page_id OR NEW.mention_id IS NOT OLD.mention_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.date IS NOT OLD.date OR NEW.remind_at IS NOT OLD.remind_at OR NEW.text IS NOT OLD.text
  OR NEW.dismissed_at IS NOT OLD.dismissed_at BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_reminders_delete AFTER DELETE ON reminders BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_page_mentions_insert AFTER INSERT ON page_mentions BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_page_mentions_update AFTER UPDATE ON page_mentions BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_page_mentions_delete AFTER DELETE ON page_mentions BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_notification_dismissals_insert AFTER INSERT ON mobile_personal_notification_dismissals BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_plugin_user_store_insert AFTER INSERT ON plugin_user_store WHEN NEW.plugin_id = 'timer' BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_plugin_user_store_update AFTER UPDATE ON plugin_user_store WHEN NEW.plugin_id = 'timer' BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_plugin_user_store_delete AFTER DELETE ON plugin_user_store WHEN OLD.plugin_id = 'timer' BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1;
END;

CREATE TABLE mobile_personal_task_clocks (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  state TEXT NOT NULL,
  clock INTEGER NOT NULL,
  PRIMARY KEY (page_id, position)
) WITHOUT ROWID;
INSERT INTO mobile_personal_task_clocks
SELECT t.page_id, t.position, json_array(t.block_id, t.text, t.checked, t.date, t.repeat), p.updated_at
FROM page_tasks t JOIN pages p ON p.id = t.page_id;
CREATE TRIGGER mobile_personal_task_observed AFTER INSERT ON page_tasks BEGIN
  INSERT INTO mobile_personal_task_clocks VALUES (
    NEW.page_id, NEW.position, json_array(NEW.block_id, NEW.text, NEW.checked, NEW.date, NEW.repeat),
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  ) ON CONFLICT (page_id, position) DO UPDATE SET state = excluded.state, clock = max(excluded.clock, clock + 1)
    WHERE state IS NOT excluded.state;
END;
CREATE TRIGGER mobile_personal_task_checked AFTER UPDATE OF checked ON page_tasks WHEN OLD.checked IS NOT NEW.checked BEGIN
  INSERT INTO mobile_personal_task_clocks VALUES (
    NEW.page_id, NEW.position, json_array(NEW.block_id, NEW.text, NEW.checked, NEW.date, NEW.repeat),
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  ) ON CONFLICT (page_id, position) DO UPDATE SET state = excluded.state, clock = max(excluded.clock, clock + 1)
    WHERE state IS NOT excluded.state;
END;

CREATE TABLE mobile_personal_reminder_clocks (
  id TEXT PRIMARY KEY NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  clock INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER mobile_personal_reminder_changed AFTER UPDATE OF remind_at, dismissed_at, user_id ON reminders
WHEN NEW.remind_at IS NOT OLD.remind_at OR NEW.dismissed_at IS NOT OLD.dismissed_at OR NEW.user_id IS NOT OLD.user_id BEGIN
  INSERT INTO mobile_personal_reminder_clocks VALUES (NEW.id, CAST(unixepoch('subsec') * 1000 AS INTEGER))
  ON CONFLICT (id) DO UPDATE SET clock = max(excluded.clock, clock + 1);
END;

INSERT OR IGNORE INTO mobile_personal_comment_mentions
WITH RECURSIVE mentions(id, thread_id, tail) AS (
  SELECT id, thread_id, substr(body, instr(body, '<@') + 2) FROM comments WHERE instr(body, '<@') > 0
  UNION ALL
  SELECT id, thread_id, substr(tail, instr(tail, '<@') + 2) FROM mentions WHERE instr(tail, '<@') > 0
), candidates AS (
  SELECT id, thread_id, substr(tail, 1, instr(tail, '>') - 1) AS user_id FROM mentions
  WHERE instr(tail, '>') BETWEEN 2 AND 65
)
SELECT id, user_id, thread_id FROM candidates WHERE user_id NOT GLOB '*[^a-zA-Z0-9-]*';
CREATE TRIGGER mobile_personal_mentions_insert AFTER INSERT ON comments BEGIN
  INSERT OR IGNORE INTO mobile_personal_comment_mentions
  WITH RECURSIVE mentions(id, thread_id, tail) AS (
    SELECT NEW.id, NEW.thread_id, substr(NEW.body, instr(NEW.body, '<@') + 2) WHERE instr(NEW.body, '<@') > 0
    UNION ALL
    SELECT id, thread_id, substr(tail, instr(tail, '<@') + 2) FROM mentions WHERE instr(tail, '<@') > 0
  ), candidates AS (
    SELECT id, thread_id, substr(tail, 1, instr(tail, '>') - 1) AS user_id FROM mentions
    WHERE instr(tail, '>') BETWEEN 2 AND 65
  )
  SELECT id, user_id, thread_id FROM candidates WHERE user_id NOT GLOB '*[^a-zA-Z0-9-]*';
END;
CREATE TRIGGER mobile_personal_mentions_update AFTER UPDATE OF body ON comments BEGIN
  DELETE FROM mobile_personal_comment_mentions WHERE comment_id = OLD.id;
  INSERT OR IGNORE INTO mobile_personal_comment_mentions
  WITH RECURSIVE mentions(id, thread_id, tail) AS (
    SELECT NEW.id, NEW.thread_id, substr(NEW.body, instr(NEW.body, '<@') + 2) WHERE instr(NEW.body, '<@') > 0
    UNION ALL
    SELECT id, thread_id, substr(tail, instr(tail, '<@') + 2) FROM mentions WHERE instr(tail, '<@') > 0
  ), candidates AS (
    SELECT id, thread_id, substr(tail, 1, instr(tail, '>') - 1) AS user_id FROM mentions
    WHERE instr(tail, '>') BETWEEN 2 AND 65
  )
  SELECT id, user_id, thread_id FROM candidates WHERE user_id NOT GLOB '*[^a-zA-Z0-9-]*';
END;
CREATE TRIGGER mobile_personal_head_comments_insert AFTER INSERT ON comments BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT page_id, 1 FROM comment_threads WHERE id = NEW.thread_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
CREATE TRIGGER mobile_personal_head_comments_update AFTER UPDATE ON comments BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT page_id, 1 FROM comment_threads WHERE id = NEW.thread_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
CREATE TRIGGER mobile_personal_head_comments_delete AFTER DELETE ON comments BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT page_id, 1 FROM comment_threads WHERE id = OLD.thread_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
CREATE TRIGGER mobile_personal_head_comment_threads_insert AFTER INSERT ON comment_threads BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT id, 1 FROM pages WHERE id = NEW.page_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
CREATE TRIGGER mobile_personal_head_comment_threads_update AFTER UPDATE ON comment_threads BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT id, 1 FROM pages WHERE id = NEW.page_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
CREATE TRIGGER mobile_personal_head_comment_threads_delete AFTER DELETE ON comment_threads BEGIN
  INSERT INTO mobile_personal_comment_heads SELECT id, 1 FROM pages WHERE id = OLD.page_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;

CREATE TABLE mobile_personal_thread_starters (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX mobile_personal_starter_accounts ON mobile_personal_thread_starters(user_id, thread_id);
INSERT INTO mobile_personal_thread_starters
SELECT thread_id, author_id FROM (
  SELECT thread_id, author_id, row_number() OVER (PARTITION BY thread_id ORDER BY created_at, rowid) AS rank
  FROM comments
) WHERE rank = 1;
CREATE TRIGGER mobile_personal_thread_started AFTER INSERT ON comments
WHEN NOT EXISTS (SELECT 1 FROM comments WHERE thread_id = NEW.thread_id AND id <> NEW.id) BEGIN
  INSERT OR IGNORE INTO mobile_personal_thread_starters VALUES (NEW.thread_id, NEW.author_id);
END;

CREATE INDEX mobile_personal_user_grant_deletions ON mobile_catalog_changes(entity_id, seq) WHERE entity = 'user_page_grant_delete';
CREATE INDEX mobile_personal_group_grant_deletions ON mobile_catalog_changes(entity_id, seq) WHERE entity = 'group_page_grant_delete';
