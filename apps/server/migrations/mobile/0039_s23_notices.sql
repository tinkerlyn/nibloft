-- A device is sent every notice of its person. Those that wait to be given are nobody's yet.
CREATE TRIGGER mobile_personal_clock_notices_insert AFTER INSERT ON notifications WHEN NEW.delivered_at IS NOT NULL BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_notices_update AFTER UPDATE ON notifications WHEN NEW.delivered_at IS NOT NULL OR OLD.delivered_at IS NOT NULL BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_notices_delete AFTER DELETE ON notifications WHEN OLD.delivered_at IS NOT NULL BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_reminders_later AFTER UPDATE OF later_until ON reminders WHEN NEW.later_until IS NOT OLD.later_until BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
-- Taking a notice back from "Done".
CREATE TRIGGER mobile_personal_clock_notification_dismissals_delete AFTER DELETE ON mobile_personal_notification_dismissals BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
-- A notice tells only of the reactions that a comment still has. One that is given anew isn't noted again.
CREATE TRIGGER mobile_personal_clock_comment_reactions_insert AFTER INSERT ON comment_reactions BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_clock_comment_reactions_delete AFTER DELETE ON comment_reactions BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
