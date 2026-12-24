CREATE TABLE `team_draft_recovery_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_id` text NOT NULL,
	`draft_ref_hash` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`decided_by` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`scope_id`) REFERENCES `team_draft_recovery_scopes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "team_draft_recovery_request_state" CHECK("team_draft_recovery_requests"."state" IN ('pending', 'approved', 'denied', 'invalidated'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_draft_recovery_request_tuple_idx` ON `team_draft_recovery_requests` (`scope_id`,`draft_ref_hash`);--> statement-breakpoint
CREATE INDEX `team_draft_recovery_request_decider_idx` ON `team_draft_recovery_requests` (`decided_by`);--> statement-breakpoint
CREATE TABLE `team_draft_recovery_scopes` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`incarnation` text NOT NULL,
	`revocation_generation` text,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_draft_recovery_scope_tuple_idx` ON `team_draft_recovery_scopes` (`team_id`,`user_id`,`workspace_id`);--> statement-breakpoint
CREATE INDEX `team_draft_recovery_scope_user_idx` ON `team_draft_recovery_scopes` (`user_id`);--> statement-breakpoint
CREATE INDEX `team_draft_recovery_scope_workspace_idx` ON `team_draft_recovery_scopes` (`workspace_id`);--> statement-breakpoint
ALTER TABLE `team_access_revocations` ADD `recovery_generation` text;
--> statement-breakpoint
-- A rejoin closes the old recovery period even if workspace grants are restored later.
CREATE TRIGGER team_draft_recovery_rejoin AFTER INSERT ON team_members BEGIN
  DELETE FROM team_draft_recovery_scopes WHERE team_id = NEW.team_id AND user_id = NEW.user_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_draft_recovery_workspace_unassigned AFTER DELETE ON workspace_ownership BEGIN
  DELETE FROM team_draft_recovery_scopes WHERE workspace_id = OLD.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_draft_recovery_workspace_transferred AFTER UPDATE ON workspace_ownership
WHEN NEW.team_id IS NOT OLD.team_id OR NEW.workspace_id <> OLD.workspace_id BEGIN
  DELETE FROM team_draft_recovery_scopes WHERE workspace_id = OLD.workspace_id;
END;
--> statement-breakpoint
-- Approvals cannot come back into force when a former owner regains the role or re-enables their account.
CREATE TRIGGER team_draft_recovery_owner_removed AFTER DELETE ON team_members
WHEN OLD.role = 'owner' BEGIN
  UPDATE team_draft_recovery_requests SET state = 'invalidated'
  WHERE decided_by = OLD.user_id AND state = 'approved'
    AND scope_id IN (SELECT id FROM team_draft_recovery_scopes WHERE team_id = OLD.team_id);
END;
--> statement-breakpoint
CREATE TRIGGER team_draft_recovery_owner_changed AFTER UPDATE ON team_members
WHEN OLD.role = 'owner' AND (NEW.role <> 'owner' OR NEW.team_id <> OLD.team_id OR NEW.user_id <> OLD.user_id) BEGIN
  UPDATE team_draft_recovery_requests SET state = 'invalidated'
  WHERE decided_by = OLD.user_id AND state = 'approved'
    AND scope_id IN (SELECT id FROM team_draft_recovery_scopes WHERE team_id = OLD.team_id);
END;
--> statement-breakpoint
CREATE TRIGGER team_draft_recovery_owner_ineligible AFTER UPDATE OF disabled, role ON users
WHEN NEW.disabled <> 0 OR NEW.role = 'guest' BEGIN
  UPDATE team_draft_recovery_requests SET state = 'invalidated'
  WHERE decided_by = NEW.id AND state = 'approved';
END;
