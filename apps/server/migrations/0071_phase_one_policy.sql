CREATE TABLE `policies` (
	`scope_key` text PRIMARY KEY NOT NULL,
	`account_id` text,
	`team_id` text,
	`revision` integer NOT NULL,
	`limits` text NOT NULL,
	`features` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "policies_scope" CHECK(
      ("policies"."scope_key" = 'instance' AND "policies"."account_id" IS NULL AND "policies"."team_id" IS NULL)
      OR ("policies"."account_id" IS NOT NULL AND "policies"."team_id" IS NULL AND "policies"."scope_key" = 'account:' || "policies"."account_id")
      OR ("policies"."team_id" IS NOT NULL AND "policies"."account_id" IS NULL AND "policies"."scope_key" = 'team:' || "policies"."team_id")
    ),
	CONSTRAINT "policies_revision" CHECK(typeof("policies"."revision") = 'integer' AND "policies"."revision" BETWEEN 1 AND 9007199254740991)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `policies_account_id_unique` ON `policies` (`account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `policies_team_id_unique` ON `policies` (`team_id`);--> statement-breakpoint
CREATE TABLE `team_invitations` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_invitations_role" CHECK("team_invitations"."role" IN ('admin', 'member')),
	CONSTRAINT "team_invitations_status" CHECK("team_invitations"."status" IN ('pending', 'accepted', 'revoked'))
);
--> statement-breakpoint
CREATE INDEX `team_invitations_team_idx` ON `team_invitations` (`team_id`);--> statement-breakpoint
CREATE TABLE `team_members` (
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`team_id`, `user_id`),
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_members_role" CHECK("team_members"."role" IN ('owner', 'admin', 'member'))
);
--> statement-breakpoint
CREATE INDEX `team_members_user_idx` ON `team_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `teams` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_ownership` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`team_id` text,
	`account_id` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`account_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "workspace_ownership_one_owner" CHECK(("workspace_ownership"."team_id" IS NULL) <> ("workspace_ownership"."account_id" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `workspace_ownership_team_idx` ON `workspace_ownership` (`team_id`);--> statement-breakpoint
CREATE INDEX `workspace_ownership_account_idx` ON `workspace_ownership` (`account_id`);--> statement-breakpoint
CREATE TABLE `machine_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`key_id` text NOT NULL,
	`key_name` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_id` text,
	`action` text,
	`event` text NOT NULL,
	`method` text NOT NULL,
	`route` text NOT NULL,
	`status` integer NOT NULL,
	`target_type` text,
	`target_id` text,
	`details` text,
	`idempotency_key` text,
	`ip` text
);
--> statement-breakpoint
CREATE INDEX `machine_audit_created_idx` ON `machine_audit` (`created_at`);--> statement-breakpoint
CREATE INDEX `machine_audit_key_idx` ON `machine_audit` (`key_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `machine_audit_scope_idx` ON `machine_audit` (`scope_kind`,`scope_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `machine_idempotency` (
	`key_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`state` text NOT NULL,
	`response_status` integer,
	`response_body` text,
	`response_etag` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`key_id`, `idempotency_key`)
);
--> statement-breakpoint
CREATE INDEX `machine_idempotency_created_idx` ON `machine_idempotency` (`created_at`);--> statement-breakpoint
CREATE TABLE `machine_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`prefix` text NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_id` text,
	`actions` text NOT NULL,
	`instance_id` text NOT NULL,
	`created_by` text NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`revoked_by` text,
	`rotated_from` text,
	`last_used_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_keys_hash_unique` ON `machine_keys` (`token_hash`);--> statement-breakpoint
CREATE INDEX `machine_keys_scope_idx` ON `machine_keys` (`scope_kind`,`scope_id`);--> statement-breakpoint
CREATE TABLE `machine_usage` (
	`scope_kind` text NOT NULL,
	`scope_id` text NOT NULL,
	`period` text NOT NULL,
	`metric` text NOT NULL,
	`value` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`scope_kind`, `scope_id`, `period`, `metric`)
);
--> statement-breakpoint
CREATE TABLE `storage_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`workspace_id` text,
	`bytes` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `storage_reservations_workspace_idx` ON `storage_reservations` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `storage_reservations_expiry_idx` ON `storage_reservations` (`expires_at`);