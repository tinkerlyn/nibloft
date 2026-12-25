ALTER TABLE `groups` ADD `team_id` text REFERENCES teams(id) ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX `groups_team_name_idx` ON `groups` (`team_id`,lower("name")) WHERE "groups"."team_id" IS NOT NULL;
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
  JOIN groups g ON g.id = wg.group_id
  WHERE g.team_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM workspace_ownership wo
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    WHERE wo.workspace_id = wg.workspace_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL)
  )
  UNION ALL
  SELECT wg.workspace_id, gm.user_id, wg.role
  FROM workspace_group_members wg JOIN group_members gm ON gm.group_id = wg.group_id
  JOIN groups g ON g.id = wg.group_id
  JOIN workspace_ownership wo ON wo.workspace_id = wg.workspace_id AND wo.team_id = g.team_id
  JOIN team_members tm ON tm.team_id = g.team_id AND tm.user_id = gm.user_id
  JOIN users u ON u.id = gm.user_id
  WHERE u.disabled = 0 AND u.role <> 'guest' AND wg.role IN ('editor', 'commenter', 'viewer');
--> statement-breakpoint
DROP VIEW `effective_page_permissions`;
--> statement-breakpoint
CREATE VIEW `effective_page_permissions` AS
  SELECT pp.page_id, pp.user_id, pp.role, 0 AS local_only FROM page_permissions pp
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
  SELECT pg.page_id, gm.user_id, pg.role, 0
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  JOIN groups g ON g.id = pg.group_id
  WHERE g.team_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM pages p JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id
    LEFT JOIN team_access_revocations r ON r.team_id = wo.team_id AND r.user_id = gm.user_id
    WHERE p.id = pg.page_id AND (wo.team_grants_only = 1 OR r.user_id IS NOT NULL)
  )
  UNION ALL
  SELECT pg.page_id, gm.user_id, pg.role, 1
  FROM page_group_permissions pg JOIN group_members gm ON gm.group_id = pg.group_id
  JOIN groups g ON g.id = pg.group_id
  JOIN pages p ON p.id = pg.page_id
  JOIN workspace_ownership wo ON wo.workspace_id = p.workspace_id AND wo.team_id = g.team_id
  JOIN team_members tm ON tm.team_id = g.team_id AND tm.user_id = gm.user_id
  JOIN users u ON u.id = gm.user_id
  WHERE u.disabled = 0 AND u.role <> 'guest';
--> statement-breakpoint
CREATE TRIGGER require_active_team_group_member BEFORE INSERT ON group_members
WHEN EXISTS (SELECT 1 FROM groups g WHERE g.id = NEW.group_id AND g.team_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM team_members tm JOIN users u ON u.id = tm.user_id
  WHERE tm.team_id = g.team_id AND tm.user_id = NEW.user_id AND u.disabled = 0 AND u.role <> 'guest'
)) BEGIN
  SELECT RAISE(ABORT, 'inactive team group member');
END;
--> statement-breakpoint
-- Group assignments belong to one membership episode. Existing grant journals observe these deletes.
CREATE TRIGGER team_group_membership_ended AFTER DELETE ON team_members BEGIN
  DELETE FROM group_members WHERE user_id = OLD.user_id AND group_id IN (SELECT id FROM groups WHERE team_id = OLD.team_id);
END;
--> statement-breakpoint
-- A page moved out of a team's workspaces must be shared again if brought back later.
CREATE TRIGGER team_group_page_moved AFTER UPDATE OF workspace_id ON pages
WHEN OLD.workspace_id IS NOT NEW.workspace_id BEGIN
  DELETE FROM page_group_permissions
  WHERE page_id = NEW.id AND group_id IN (
    SELECT g.id FROM groups g WHERE g.team_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM workspace_ownership wo WHERE wo.workspace_id = NEW.workspace_id AND wo.team_id = g.team_id
    )
  );
END;
--> statement-breakpoint
CREATE TRIGGER team_group_created AFTER INSERT ON groups WHEN NEW.team_id IS NOT NULL BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_group_renamed AFTER UPDATE OF name ON groups WHEN NEW.team_id IS NOT NULL AND OLD.name IS NOT NEW.name BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = NEW.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_group_deleted AFTER DELETE ON groups WHEN OLD.team_id IS NOT NULL BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = OLD.team_id;
END;
--> statement-breakpoint
CREATE TRIGGER team_group_member_added AFTER INSERT ON group_members BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = (SELECT team_id FROM groups WHERE id = NEW.group_id);
END;
--> statement-breakpoint
CREATE TRIGGER team_group_member_removed AFTER DELETE ON group_members BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16))) WHERE team_id = (SELECT team_id FROM groups WHERE id = OLD.group_id);
END;
