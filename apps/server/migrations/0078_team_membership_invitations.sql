CREATE TABLE `account_mailboxes` (
	`user_id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `team_membership_episodes` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))) NOT NULL,
	`team_id` text NOT NULL,
	`account_id` text NOT NULL,
	`joined_at` integer NOT NULL,
	`removed_at` integer,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_membership_episode_open_idx` ON `team_membership_episodes` (`team_id`,`account_id`) WHERE "team_membership_episodes"."removed_at" IS NULL;--> statement-breakpoint
CREATE INDEX `team_membership_episode_removals_idx` ON `team_membership_episodes` (`team_id`,`removed_at`,`id`);--> statement-breakpoint
CREATE TABLE `team_revisions` (
	`team_id` text PRIMARY KEY NOT NULL,
	`revision` text DEFAULT (lower(hex(randomblob(16)))) NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `__new_team_invitations` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`expires_at` integer DEFAULT (unixepoch('subsec') * 1000 + 604800000) NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_invitations_role" CHECK("__new_team_invitations"."role" IN ('admin', 'member')),
	CONSTRAINT "team_invitations_status" CHECK("__new_team_invitations"."status" IN ('pending', 'accepted', 'revoked', 'expired'))
);
--> statement-breakpoint
-- Give legacy records only the remainder of their original seven-day window.
INSERT INTO `__new_team_invitations` (id, team_id, email, role, status, created_at, expires_at)
SELECT id, team_id, email, role,
  CASE
    WHEN status = 'pending' AND created_at + 604800000 <= unixepoch('subsec') * 1000 THEN 'expired'
    WHEN status = 'pending' AND row_number() OVER (
      PARTITION BY team_id, lower(email), status ORDER BY (created_at + 604800000 > unixepoch('subsec') * 1000) DESC, created_at, id
    ) > 1 THEN 'revoked'
    ELSE status
  END,
  created_at, created_at + 604800000
FROM `team_invitations`;--> statement-breakpoint
DROP TABLE `team_invitations`;--> statement-breakpoint
ALTER TABLE `__new_team_invitations` RENAME TO `team_invitations`;--> statement-breakpoint
CREATE INDEX `team_invitations_team_idx` ON `team_invitations` (`team_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `team_invitation_pending_address_idx` ON `team_invitations` (lower(email), team_id) WHERE status = 'pending';
--> statement-breakpoint
INSERT INTO team_revisions (team_id) SELECT id FROM teams;
--> statement-breakpoint
INSERT INTO team_membership_episodes (team_id, account_id, joined_at) SELECT team_id, user_id, created_at FROM team_members;
--> statement-breakpoint
CREATE TRIGGER team_revision_created AFTER INSERT ON teams BEGIN
  INSERT INTO team_revisions (team_id) VALUES (NEW.id);
END;
--> statement-breakpoint
-- The inbox presents the team name as part of the offer the recipient reviews.
CREATE TRIGGER team_invitation_team_renamed AFTER UPDATE OF name ON teams WHEN NEW.name IS NOT OLD.name BEGIN
  UPDATE team_invitations SET revision = revision + 1 WHERE team_id = NEW.id AND status = 'pending';
END;
--> statement-breakpoint
CREATE TRIGGER team_membership_joined AFTER INSERT ON team_members BEGIN
  INSERT INTO team_membership_episodes (team_id, account_id, joined_at) VALUES (NEW.team_id, NEW.user_id, NEW.created_at);
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_membership_removed AFTER DELETE ON team_members BEGIN
  UPDATE team_membership_episodes SET removed_at = max(joined_at, CAST(unixepoch('subsec') * 1000 AS integer))
  WHERE team_id = OLD.team_id AND account_id = OLD.user_id AND removed_at IS NULL;
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = OLD.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_membership_identity_immutable BEFORE UPDATE OF team_id, user_id, created_at ON team_members
WHEN NEW.team_id IS NOT OLD.team_id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at BEGIN
  SELECT RAISE(ABORT, 'Membership identity is immutable');
END;
--> statement-breakpoint
CREATE TRIGGER team_membership_role_changed AFTER UPDATE OF role ON team_members WHEN NEW.role IS NOT OLD.role BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_member_profile_changed AFTER UPDATE OF name, email, disabled, role ON users
WHEN NEW.name IS NOT OLD.name OR NEW.email IS NOT OLD.email OR NEW.disabled IS NOT OLD.disabled OR NEW.role IS NOT OLD.role BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16)))
  WHERE team_id IN (SELECT team_id FROM team_members WHERE user_id = NEW.id);
END;
--> statement-breakpoint
CREATE TRIGGER team_invitation_created AFTER INSERT ON team_invitations WHEN NEW.status = 'pending' BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_invitation_changed AFTER UPDATE OF team_id, email, role, status, created_at, expires_at ON team_invitations
WHEN (OLD.status = 'pending' OR NEW.status = 'pending') AND (
  NEW.team_id IS NOT OLD.team_id OR NEW.email IS NOT OLD.email OR NEW.role IS NOT OLD.role OR NEW.status IS NOT OLD.status
  OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
) BEGIN
  UPDATE team_invitations SET revision = OLD.revision + 1 WHERE id = NEW.id;
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id IN (OLD.team_id, NEW.team_id);
END;
--> statement-breakpoint
CREATE TRIGGER team_invitation_deleted AFTER DELETE ON team_invitations WHEN OLD.status = 'pending' BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = OLD.team_id;
END;
--> statement-breakpoint
-- An administrator or identity provider can set the public verification flag. Mailbox proof is separate.
CREATE TRIGGER account_mailbox_changed AFTER UPDATE OF email, email_verified ON users
WHEN lower(NEW.email) IS NOT lower(OLD.email) OR NEW.email_verified = 0 BEGIN
  DELETE FROM account_mailboxes WHERE user_id = NEW.id;
END;
