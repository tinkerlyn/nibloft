-- Devices show reactions, so giving and taking back a sign is a change to the comments of its page. The clock counts it already (0039).
CREATE TRIGGER mobile_personal_reactions_insert AFTER INSERT ON comment_reactions BEGIN
  INSERT INTO mobile_personal_comment_heads
  SELECT t.page_id, 1 FROM comments c JOIN comment_threads t ON t.id = c.thread_id WHERE c.id = NEW.comment_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;
-- A comment that is deleted takes its reactions along: the comment is gone by then, and its own trigger counts.
CREATE TRIGGER mobile_personal_reactions_delete AFTER DELETE ON comment_reactions BEGIN
  INSERT INTO mobile_personal_comment_heads
  SELECT t.page_id, 1 FROM comments c JOIN comment_threads t ON t.id = c.thread_id WHERE c.id = OLD.comment_id
  ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
END;

-- The names of those who reacted are shown as well.
DROP TRIGGER mobile_personal_comment_identity_update;
CREATE TRIGGER mobile_personal_comment_identity_update AFTER UPDATE OF name, avatar ON users
WHEN (NEW.name IS NOT OLD.name OR NEW.avatar IS NOT OLD.avatar) AND (
  EXISTS (SELECT 1 FROM comments WHERE author_id = NEW.id)
  OR EXISTS (SELECT 1 FROM comment_threads WHERE resolved_by = NEW.id)
  OR EXISTS (SELECT 1 FROM mobile_personal_comment_mentions WHERE user_id = NEW.id)
  OR EXISTS (SELECT 1 FROM page_mentions WHERE actor_id = NEW.id)
  OR EXISTS (SELECT 1 FROM comment_reactions WHERE user_id = NEW.id)
) BEGIN
  UPDATE mobile_personal_comment_identity SET seq = seq + 1 WHERE id = 1;
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- Pages whose reactions were given before this: devices read their comments again.
INSERT INTO mobile_personal_comment_heads
SELECT DISTINCT t.page_id, 1 FROM comment_reactions r JOIN comments c ON c.id = r.comment_id JOIN comment_threads t ON t.id = c.thread_id WHERE true
ON CONFLICT (page_id) DO UPDATE SET seq = seq + 1;
UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1
WHERE id = 1 AND EXISTS (SELECT 1 FROM comment_reactions);
