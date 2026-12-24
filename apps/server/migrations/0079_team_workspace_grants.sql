ALTER TABLE `workspace_ownership` ADD `team_grants_only` integer DEFAULT false NOT NULL;
--> statement-breakpoint
DROP VIEW `effective_workspace_members`;
--> statement-breakpoint
CREATE VIEW `effective_workspace_members` AS
  SELECT m.workspace_id, m.user_id, m.role FROM workspace_members m
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo
    WHERE wo.workspace_id = m.workspace_id AND wo.team_grants_only = 1 AND NOT EXISTS (
      SELECT 1 FROM team_members tm JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = wo.team_id AND tm.user_id = m.user_id AND u.disabled = 0 AND u.role <> 'guest'
    )
  )
  UNION ALL
  SELECT wg.workspace_id, gm.user_id, wg.role
  FROM workspace_group_members wg JOIN group_members gm ON gm.group_id = wg.group_id
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    WHERE wo.workspace_id = wg.workspace_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL)
  );
--> statement-breakpoint
DROP VIEW `effective_page_permissions`;
--> statement-breakpoint
CREATE VIEW `effective_page_permissions` AS
  SELECT pp.page_id, pp.user_id, pp.role FROM page_permissions pp
  WHERE NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    WHERE p.id = pp.page_id AND wo.team_grants_only = 1 AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = pp.user_id AND u.disabled = 0 AND (
        (u.role = 'guest' AND pp.role <> 'full') OR EXISTS (
          SELECT 1 FROM team_members tm WHERE tm.team_id = wo.team_id AND tm.user_id = u.id AND u.role <> 'guest'
        )
      )
    )
  )
  UNION ALL
  SELECT pg.page_id, gm.user_id, pg.role
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  WHERE NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    WHERE p.id = pg.page_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL)
  );
