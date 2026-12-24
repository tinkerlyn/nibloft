-- An open invitation is over once the person it went to is a member of the team, however they joined. Nobody could accept it
-- anymore, but it stayed in the list and would have let them back in after they left. It is revoked and not accepted: the
-- person never agreed to it, and it gives nothing, also when it offered another role than the one they have.
-- Only the mailbox proof that accepting needs tells whose invitation it is. The public verification flag doesn't, as an
-- administrator or a directory can set it, so then the invitation stays open for whoever it was meant for.
UPDATE team_invitations SET status = 'revoked'
WHERE status = 'pending' AND expires_at > unixepoch('subsec') * 1000 AND EXISTS (
  SELECT 1 FROM team_members m
  JOIN users u ON u.id = m.user_id AND u.email_verified = 1
  JOIN account_mailboxes b ON b.user_id = u.id AND b.email = lower(u.email)
  WHERE m.team_id = team_invitations.team_id AND b.email = lower(team_invitations.email)
);
--> statement-breakpoint
-- As in migration 0087, and the invitation itself ends. The routes end it first and record what it offered. This covers
-- every other write.
DROP TRIGGER team_member_admitted;
--> statement-breakpoint
CREATE TRIGGER team_member_admitted AFTER INSERT ON team_members BEGIN
  DELETE FROM team_member_requests WHERE team_id = NEW.team_id AND account_id = NEW.user_id;
  UPDATE team_invitations SET status = 'revoked'
  WHERE team_id = NEW.team_id AND status = 'pending' AND lower(email) = (
    SELECT b.email FROM users u JOIN account_mailboxes b ON b.user_id = u.id AND b.email = lower(u.email)
    WHERE u.id = NEW.user_id AND u.email_verified = 1
  );
  UPDATE team_invitations SET waiting_id = NULL, waiting_since = NULL
  WHERE team_id = NEW.team_id AND status = 'pending' AND waiting_id IS NOT NULL
    AND lower(email) = (SELECT lower(u.email) FROM users u WHERE u.id = NEW.user_id);
END;
--> statement-breakpoint
-- The same for a member who proves their address, or a new one, only after they joined.
CREATE TRIGGER team_member_mailbox_proven AFTER INSERT ON account_mailboxes BEGIN
  UPDATE team_invitations SET status = 'revoked'
  WHERE status = 'pending' AND lower(email) = NEW.email AND team_id IN (
    SELECT m.team_id FROM team_members m JOIN users u ON u.id = m.user_id
    WHERE m.user_id = NEW.user_id AND u.email_verified = 1 AND lower(u.email) = NEW.email
  );
END;
--> statement-breakpoint
CREATE TRIGGER team_member_mailbox_proven_again AFTER UPDATE OF email ON account_mailboxes BEGIN
  UPDATE team_invitations SET status = 'revoked'
  WHERE status = 'pending' AND lower(email) = NEW.email AND team_id IN (
    SELECT m.team_id FROM team_members m JOIN users u ON u.id = m.user_id
    WHERE m.user_id = NEW.user_id AND u.email_verified = 1 AND lower(u.email) = NEW.email
  );
END;
