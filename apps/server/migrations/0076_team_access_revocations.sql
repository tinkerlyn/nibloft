CREATE TABLE `team_access_revocations` (
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`team_id`, `user_id`),
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `team_access_revocations_user_idx` ON `team_access_revocations` (`user_id`);--> statement-breakpoint
DROP VIEW `effective_workspace_members`;--> statement-breakpoint
CREATE VIEW `effective_workspace_members` AS
  SELECT workspace_id, user_id, role FROM workspace_members
  UNION ALL
  SELECT wg.workspace_id, gm.user_id, wg.role
  FROM workspace_group_members wg JOIN group_members gm ON gm.group_id = wg.group_id
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo JOIN team_access_revocations r ON r.team_id = wo.team_id
    WHERE wo.workspace_id = wg.workspace_id AND r.user_id = gm.user_id
  );--> statement-breakpoint
DROP VIEW `effective_page_permissions`;--> statement-breakpoint
CREATE VIEW `effective_page_permissions` AS
  SELECT page_id, user_id, role FROM page_permissions
  UNION ALL
  SELECT pg.page_id, gm.user_id, pg.role
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  WHERE NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    JOIN team_access_revocations r ON r.team_id = wo.team_id
    WHERE p.id = pg.page_id AND r.user_id = gm.user_id
  );
