-- What decides whether one person may use AI on a page, each with its own revision, next to the pages and spaces of 0081.
-- The revision of a whole team or policy also changed for other people's memberships and unrelated settings, which ended
-- answers that nothing had changed for. As in 0081, a change that is undone still counts, so a new value is random.
--
-- 'membership': one uninterrupted membership, by its episode. Its role, and whether it has a place in the team.
CREATE TRIGGER ai_membership_changed AFTER UPDATE OF role, waiting_id ON team_members
WHEN NEW.role IS NOT OLD.role OR NEW.waiting_id IS NOT OLD.waiting_id BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'membership', id, lower(hex(randomblob(16))) FROM team_membership_episodes
  WHERE team_id = NEW.team_id AND account_id = NEW.user_id AND removed_at IS NULL
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_membership_ended AFTER UPDATE OF removed_at ON team_membership_episodes WHEN NEW.removed_at IS NOT NULL BEGIN
  DELETE FROM ai_resource_revisions WHERE kind = 'membership' AND resource_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER ai_membership_deleted AFTER DELETE ON team_membership_episodes BEGIN
  DELETE FROM ai_resource_revisions WHERE kind = 'membership' AND resource_id = OLD.id;
END;
--> statement-breakpoint
-- 'policy': whether the settings of the instance, a team or an account rule out AI, by the switch or a daily limit of 0.
-- Any other limit is checked, and the request counted, when it is admitted.
CREATE TRIGGER ai_policy_added AFTER INSERT ON policies WHEN (json_extract(NEW.features, '$.ai') IS 0) OR (json_extract(NEW.limits, '$.aiRequestsPerDay') IS 0) BEGIN
  INSERT INTO ai_resource_revisions VALUES ('policy', NEW.scope_key, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_policy_changed AFTER UPDATE OF features, limits ON policies
WHEN (json_extract(NEW.features, '$.ai') IS 0) <> (json_extract(OLD.features, '$.ai') IS 0)
  OR (json_extract(NEW.limits, '$.aiRequestsPerDay') IS 0) <> (json_extract(OLD.limits, '$.aiRequestsPerDay') IS 0)
BEGIN
  INSERT INTO ai_resource_revisions VALUES ('policy', NEW.scope_key, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
-- 'plugins': whether the same settings rule out the built-in Assistant, for the requests that come through it.
CREATE TRIGGER ai_plugin_policy_added AFTER INSERT ON policies
WHEN (json_extract(NEW.features, '$.plugins') IS 0)
  OR (NEW.plugin_allowlist IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(NEW.plugin_allowlist) WHERE value = 'assistant'))
BEGIN
  INSERT INTO ai_resource_revisions VALUES ('plugins', NEW.scope_key, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_plugin_policy_changed AFTER UPDATE OF features, plugin_allowlist ON policies
WHEN (json_extract(NEW.features, '$.plugins') IS 0) <> (json_extract(OLD.features, '$.plugins') IS 0)
  OR (NEW.plugin_allowlist IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(NEW.plugin_allowlist) WHERE value = 'assistant'))
  <> (OLD.plugin_allowlist IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(OLD.plugin_allowlist) WHERE value = 'assistant'))
BEGIN
  INSERT INTO ai_resource_revisions VALUES ('plugins', NEW.scope_key, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_policy_deleted AFTER DELETE ON policies BEGIN
  DELETE FROM ai_resource_revisions WHERE kind IN ('policy', 'plugins') AND resource_id = OLD.scope_key;
END;
