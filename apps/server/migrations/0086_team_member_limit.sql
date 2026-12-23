CREATE TABLE `team_member_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`account_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_member_requests_role" CHECK("team_member_requests"."role" IN ('admin', 'member'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_member_requests_account_idx` ON `team_member_requests` (`team_id`,`account_id`);--> statement-breakpoint
CREATE INDEX `team_member_requests_user_idx` ON `team_member_requests` (`account_id`);--> statement-breakpoint
ALTER TABLE `team_invitations` ADD `waiting_id` text;--> statement-breakpoint
ALTER TABLE `team_invitations` ADD `waiting_since` integer;--> statement-breakpoint
ALTER TABLE `team_members` ADD `waiting_id` text;--> statement-breakpoint
ALTER TABLE `team_members` ADD `waiting_since` integer;
--> statement-breakpoint
-- A member who waits for a place keeps the membership row, but nothing in the team's workspaces opens to them: neither
-- direct grants nor groups, also in workspaces from before team grants. Otherwise the views are those of migration 0079.
-- The device catalog reads them many times in one statement, and SQLite stops at 1000 tables: keep them small.
DROP VIEW `effective_workspace_members`;
--> statement-breakpoint
CREATE VIEW `effective_workspace_members` AS
  SELECT m.workspace_id, m.user_id, m.role FROM workspace_members m
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo
    LEFT JOIN team_members tm ON tm.team_id = wo.team_id AND tm.user_id = m.user_id
    WHERE wo.workspace_id = m.workspace_id AND (tm.waiting_id IS NOT NULL OR (wo.team_grants_only = 1 AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = tm.user_id AND u.disabled = 0 AND u.role <> 'guest'
    )))
  )
  UNION ALL
  SELECT wg.workspace_id, gm.user_id, wg.role
  FROM workspace_group_members wg JOIN group_members gm ON gm.group_id = wg.group_id
  JOIN groups g ON g.id = wg.group_id
  WHERE g.team_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    LEFT JOIN team_members tm ON tm.team_id = wo.team_id AND tm.user_id = gm.user_id
    WHERE wo.workspace_id = wg.workspace_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL OR tm.waiting_id IS NOT NULL)
  )
  UNION ALL
  SELECT wg.workspace_id, gm.user_id, wg.role
  FROM workspace_group_members wg JOIN group_members gm ON gm.group_id = wg.group_id
  JOIN groups g ON g.id = wg.group_id
  JOIN workspace_ownership wo ON wo.workspace_id = wg.workspace_id AND wo.team_id = g.team_id
  JOIN team_members tm ON tm.team_id = g.team_id AND tm.user_id = gm.user_id
  JOIN users u ON u.id = gm.user_id
  WHERE u.disabled = 0 AND u.role <> 'guest' AND tm.waiting_id IS NULL AND wg.role IN ('editor', 'commenter', 'viewer');
--> statement-breakpoint
DROP VIEW `effective_page_permissions`;
--> statement-breakpoint
CREATE VIEW `effective_page_permissions` AS
  SELECT pp.page_id, pp.user_id, pp.role, 0 AS local_only FROM page_permissions pp
  WHERE NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    LEFT JOIN team_members tm ON tm.team_id = wo.team_id AND tm.user_id = pp.user_id
    WHERE p.id = pp.page_id AND (tm.waiting_id IS NOT NULL OR (wo.team_grants_only = 1 AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = pp.user_id AND u.disabled = 0
        AND CASE u.role WHEN 'guest' THEN pp.role <> 'full' ELSE tm.user_id IS NOT NULL END
    )))
  )
  UNION ALL
  SELECT pg.page_id, gm.user_id, pg.role, 0
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  JOIN groups g ON g.id = pg.group_id
  WHERE g.team_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    LEFT JOIN team_members tm ON tm.team_id = wo.team_id AND tm.user_id = gm.user_id
    WHERE p.id = pg.page_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL OR tm.waiting_id IS NOT NULL)
  )
  UNION ALL
  SELECT pg.page_id, gm.user_id, pg.role, 1
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  JOIN groups g ON g.id = pg.group_id
  JOIN pages p ON p.id = pg.page_id
  JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id AND wo.team_id = g.team_id
  JOIN team_members tm ON tm.team_id = g.team_id AND tm.user_id = gm.user_id
  JOIN users u ON u.id = gm.user_id
  WHERE u.disabled = 0 AND u.role <> 'guest' AND tm.waiting_id IS NULL;
--> statement-breakpoint
DROP TRIGGER require_active_team_group_member;
--> statement-breakpoint
CREATE TRIGGER require_active_team_group_member BEFORE INSERT ON group_members
WHEN EXISTS (SELECT 1 FROM groups g WHERE g.id = NEW.group_id AND g.team_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM team_members tm JOIN users u ON u.id = tm.user_id
  WHERE tm.team_id = g.team_id AND tm.user_id = NEW.user_id AND u.disabled = 0 AND u.role <> 'guest' AND tm.waiting_id IS NULL
)) BEGIN
  SELECT RAISE(ABORT, 'inactive team group member');
END;
--> statement-breakpoint
-- Active members are counted here only: enabled accounts, not guests, not waiting. No row in policies means no limit.
CREATE VIEW `team_places` AS
  SELECT t.id AS team_id, json_extract(p.limits, '$.activeMembers') AS member_limit, (
    SELECT count(*) FROM team_members tm JOIN users u ON u.id = tm.user_id
    WHERE tm.team_id = t.id AND tm.waiting_id IS NULL AND u.disabled = 0 AND u.role <> 'guest'
  ) AS active_members
  FROM teams t LEFT JOIN policies p ON p.scope_key = 'team:' || t.id;
--> statement-breakpoint
-- The routes check for a place first and explain the refusal. These two keep any other write from going past the limit.
CREATE TRIGGER require_team_place BEFORE INSERT ON team_members
WHEN NEW.waiting_id IS NULL AND EXISTS (
  SELECT 1 FROM team_places p JOIN users u ON u.id = NEW.user_id
  WHERE p.team_id = NEW.team_id AND p.active_members >= p.member_limit AND u.disabled = 0 AND u.role <> 'guest'
) BEGIN
  SELECT RAISE(ABORT, 'team member limit reached');
END;
--> statement-breakpoint
CREATE TRIGGER require_team_place_for_waiting BEFORE UPDATE OF waiting_id ON team_members
WHEN OLD.waiting_id IS NOT NULL AND NEW.waiting_id IS NULL AND EXISTS (
  SELECT 1 FROM team_places p JOIN users u ON u.id = NEW.user_id
  WHERE p.team_id = NEW.team_id AND p.active_members >= p.member_limit AND u.disabled = 0 AND u.role <> 'guest'
) BEGIN
  SELECT RAISE(ABORT, 'team member limit reached');
END;
--> statement-breakpoint
-- An account that is enabled again, or no longer a guest, comes back to each of its teams that has a place and waits in
-- the full ones. The account itself, its personal spaces and its other teams aren't held up. Every return starts a new wait.
CREATE TRIGGER team_member_returned AFTER UPDATE OF disabled, role ON users
WHEN NEW.disabled = 0 AND NEW.role <> 'guest' AND (OLD.disabled <> 0 OR OLD.role = 'guest') BEGIN
  UPDATE team_members SET (waiting_id, waiting_since) = (
    SELECT CASE WHEN p.over THEN lower(hex(randomblob(16))) END, CASE WHEN p.over THEN CAST(unixepoch('subsec') * 1000 AS integer) END
    FROM (
      SELECT coalesce(tp.active_members + (team_members.waiting_id IS NOT NULL) > tp.member_limit, 0) AS over
      FROM team_places tp WHERE tp.team_id = team_members.team_id
    ) p
  )
  WHERE user_id = NEW.id;
END;
--> statement-breakpoint
-- The capacity snapshot shares the team revision with the roster and the invitations.
CREATE TRIGGER team_member_waiting_changed AFTER UPDATE OF waiting_id ON team_members WHEN NEW.waiting_id IS NOT OLD.waiting_id BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_request_added AFTER INSERT ON team_member_requests BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_request_changed AFTER UPDATE OF id ON team_member_requests WHEN NEW.id IS NOT OLD.id BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_request_ended AFTER DELETE ON team_member_requests BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = OLD.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_invitation_waiting_changed AFTER UPDATE OF waiting_id ON team_invitations WHEN NEW.waiting_id IS NOT OLD.waiting_id BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_limit_set AFTER INSERT ON policies
WHEN NEW.team_id IS NOT NULL AND json_extract(NEW.limits, '$.activeMembers') IS NOT NULL BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_limit_changed AFTER UPDATE OF limits ON policies
WHEN NEW.team_id IS NOT NULL AND json_extract(NEW.limits, '$.activeMembers') IS NOT json_extract(OLD.limits, '$.activeMembers') BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
-- The person accepted one version of the offer. A changed role or team name, or a closed offer, needs a new acceptance.
CREATE TRIGGER team_invitation_waiting_ended AFTER UPDATE OF revision ON team_invitations
WHEN NEW.revision IS NOT OLD.revision AND NEW.waiting_id IS NOT NULL BEGIN
  UPDATE team_invitations SET waiting_id = NULL, waiting_since = NULL WHERE id = NEW.id;
END;
--> statement-breakpoint
-- Whoever joins another way no longer waits.
CREATE TRIGGER team_member_admitted AFTER INSERT ON team_members BEGIN
  DELETE FROM team_member_requests WHERE team_id = NEW.team_id AND account_id = NEW.user_id;
  UPDATE team_invitations SET waiting_id = NULL, waiting_since = NULL
  WHERE team_id = NEW.team_id AND status = 'pending' AND waiting_id IS NOT NULL
    AND lower(email) = (SELECT lower(u.email) FROM users u WHERE u.id = NEW.user_id);
END;
--> statement-breakpoint
-- What an account asked for ends when it can't join anymore, or when the address the invitation went to is no longer its own.
CREATE TRIGGER team_waiting_account_changed AFTER UPDATE OF email, disabled, role ON users
WHEN NEW.disabled <> 0 OR NEW.role = 'guest' OR lower(NEW.email) IS NOT lower(OLD.email) BEGIN
  DELETE FROM team_member_requests WHERE account_id = NEW.id AND (NEW.disabled <> 0 OR NEW.role = 'guest');
  UPDATE team_invitations SET waiting_id = NULL, waiting_since = NULL
  WHERE lower(email) = lower(OLD.email) AND status = 'pending' AND waiting_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER team_waiting_account_deleted AFTER DELETE ON users BEGIN
  UPDATE team_invitations SET waiting_id = NULL, waiting_since = NULL
  WHERE lower(email) = lower(OLD.email) AND status = 'pending' AND waiting_id IS NOT NULL;
END;
