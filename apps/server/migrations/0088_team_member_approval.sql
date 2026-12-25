CREATE TABLE `team_member_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`kind` text NOT NULL,
	`waiting_id` text NOT NULL,
	`account_id` text NOT NULL,
	`invitation_id` text,
	`role` text NOT NULL,
	`incarnation` text NOT NULL,
	`approved_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`activated_at` integer,
	`episode_id` text,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_member_approvals_kind" CHECK("team_member_approvals"."kind" IN ('addition', 'membership', 'invitation')),
	CONSTRAINT "team_member_approvals_role" CHECK("team_member_approvals"."role" IN ('owner', 'admin', 'member'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_member_approvals_waiting_idx` ON `team_member_approvals` (`waiting_id`);--> statement-breakpoint
CREATE INDEX `team_member_approvals_unused_idx` ON `team_member_approvals` (`team_id`) WHERE "team_member_approvals"."activated_at" IS NULL;--> statement-breakpoint
ALTER TABLE `team_invitations` ADD `waiting_account_id` text;
--> statement-breakpoint
-- The routes check for an approval first and explain the refusal. These two keep any other write from making someone active
-- in a team that approves new members. When an approval ends is checked by the routes only.
CREATE TRIGGER require_team_approval BEFORE INSERT ON team_members
WHEN NEW.waiting_id IS NULL
  AND EXISTS (SELECT 1 FROM policies p WHERE p.team_id = NEW.team_id AND json_extract(p.features, '$.memberApproval') IS 1)
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.disabled = 0 AND u.role <> 'guest')
  AND NOT EXISTS (
    SELECT 1 FROM team_member_approvals a
    WHERE a.team_id = NEW.team_id AND a.account_id = NEW.user_id AND a.role = NEW.role AND a.activated_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'team member approval required');
END;
--> statement-breakpoint
CREATE TRIGGER require_team_approval_for_waiting BEFORE UPDATE OF waiting_id ON team_members
WHEN OLD.waiting_id IS NOT NULL AND NEW.waiting_id IS NULL
  AND EXISTS (SELECT 1 FROM policies p WHERE p.team_id = NEW.team_id AND json_extract(p.features, '$.memberApproval') IS 1)
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.disabled = 0 AND u.role <> 'guest')
  AND NOT EXISTS (SELECT 1 FROM team_member_approvals a WHERE a.waiting_id = OLD.waiting_id AND a.role = NEW.role AND a.activated_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'team member approval required');
END;
--> statement-breakpoint
-- As in migration 0087, but an account that comes back to a team that approves new members always waits there.
DROP TRIGGER team_member_returned;
--> statement-breakpoint
CREATE TRIGGER team_member_returned AFTER UPDATE OF disabled, role ON users
WHEN NEW.disabled = 0 AND NEW.role <> 'guest' AND (OLD.disabled <> 0 OR OLD.role = 'guest') BEGIN
  UPDATE team_members SET (waiting_id, waiting_since) = (
    SELECT CASE WHEN p.waits THEN lower(hex(randomblob(16))) END, CASE WHEN p.waits THEN CAST(unixepoch('subsec') * 1000 AS integer) END
    FROM (
      SELECT json_extract(po.features, '$.memberApproval') IS 1
        OR coalesce(tp.active_members + (team_members.waiting_id IS NOT NULL) > tp.member_limit, 0) AS waits
      FROM team_places tp LEFT JOIN policies po ON po.team_id = tp.team_id WHERE tp.team_id = team_members.team_id
    ) p
  )
  WHERE user_id = NEW.id;
END;
--> statement-breakpoint
-- The list of approvals shares the team revision with the roster and the capacity snapshot. Using one changes the membership.
CREATE TRIGGER team_member_approval_given AFTER INSERT ON team_member_approvals BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_approval_ended AFTER DELETE ON team_member_approvals BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = OLD.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_approval_policy_set AFTER INSERT ON policies
WHEN NEW.team_id IS NOT NULL AND json_extract(NEW.features, '$.memberApproval') IS 1 BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
-- Turning approvals on or off makes nobody active, and no approval outlives the change.
CREATE TRIGGER team_approval_policy_changed AFTER UPDATE OF features ON policies
WHEN NEW.team_id IS NOT NULL AND (json_extract(NEW.features, '$.memberApproval') IS 1) <> (json_extract(OLD.features, '$.memberApproval') IS 1) BEGIN
  DELETE FROM team_member_approvals WHERE team_id = NEW.team_id AND activated_at IS NULL;
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
