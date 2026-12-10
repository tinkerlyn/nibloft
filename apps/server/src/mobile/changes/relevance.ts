import { PAGE_ROLES, WORKSPACE_ROLE_TO_PAGE_ROLE, WORKSPACE_ROLES, roleRank } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import type { MobilePrincipal } from "../sessions/store.js";

const pageRank = `CASE role ${PAGE_ROLES.map((role) => `WHEN '${role}' THEN ${roleRank(role)}`).join(" ")} END`;
const workspaceRank = `CASE role ${WORKSPACE_ROLES.map((role) => `WHEN '${role}' THEN ${roleRank(WORKSPACE_ROLE_TO_PAGE_ROLE[role])}`).join(" ")} END`;

export function catalogRelevance(sqlite: Db["$client"]) {
  const relevant = sqlite
    .prepare<
      {
        since: string;
        userId: string;
        guest: number;
        home: string | null;
        inbox: string | null;
        capture: string | null;
      },
      number
    >(
      `
    WITH RECURSIVE
    members(id, rank) AS MATERIALIZED (
      SELECT workspace_id, max(${workspaceRank}) FROM effective_workspace_members WHERE user_id = @userId AND NOT @guest GROUP BY workspace_id
    ),
    grants(id, rank) AS MATERIALIZED (
      SELECT page_id, max(${pageRank}) FROM effective_page_permissions WHERE user_id = @userId GROUP BY page_id
    ),
    structural(id) AS (
      SELECT DISTINCT entity_id FROM mobile_catalog_changes
      WHERE seq > @since AND (entity = 'page_move' OR (entity IN ('page', 'page_delete') AND structural))
    ),
    -- Follow retained move and delete edges. A missing parent ends the walk at the surviving root.
    ancestors(id) AS (
      SELECT id FROM structural
      UNION
      SELECT p.parent_id FROM ancestors a JOIN pages p ON p.id = a.id WHERE p.parent_id IS NOT NULL
      UNION
      SELECT c.previous_parent_id FROM ancestors a JOIN mobile_catalog_changes c ON c.entity_id = a.id
      WHERE c.seq > @since AND c.entity = 'page_move' AND c.previous_parent_id IS NOT NULL
      UNION
      SELECT c.parent_id FROM ancestors a JOIN mobile_catalog_changes c ON c.entity_id = a.id
      WHERE c.seq > @since AND c.entity IN ('page_move', 'page_delete') AND c.parent_id IS NOT NULL
    ),
    descendants(id) AS (
      SELECT id FROM structural
      UNION
      SELECT p.id FROM descendants d JOIN pages p ON p.parent_id = d.id
      UNION
      SELECT c.entity_id FROM descendants d JOIN mobile_catalog_changes c ON c.previous_parent_id = d.id
      WHERE c.seq > @since AND c.entity = 'page_move'
      UNION
      -- Scoped grant-removal events also cover direct grants on deleted descendants.
      SELECT c.entity_id FROM descendants d JOIN mobile_catalog_changes c ON c.parent_id = d.id
      WHERE c.seq > @since AND c.entity = 'page_delete'
    ),
    metadata(id) AS MATERIALIZED (
      SELECT DISTINCT entity_id FROM mobile_catalog_changes
      WHERE seq > @since AND (entity = 'shared_order' OR (entity = 'page' AND NOT structural))
    ),
    ranks(parent_id, space_id) AS MATERIALIZED (
      SELECT DISTINCT parent_id, scope_id FROM mobile_catalog_changes WHERE seq > @since AND entity = 'children_order'
    ),
    visit_candidates AS MATERIALIZED (
      SELECT page_id, visited_at FROM page_visits WHERE user_id = @userId ORDER BY visited_at DESC LIMIT 100
    ),
    candidates(id) AS (
      SELECT id FROM metadata
      UNION SELECT parent_id FROM ranks WHERE parent_id IS NOT NULL
      UNION SELECT page_id FROM visit_candidates WHERE EXISTS (SELECT 1 FROM metadata)
    ),
    lineage(root, id, parent_id, deleted_at, depth) AS (
      SELECT p.id, p.id, p.parent_id, p.deleted_at, 0 FROM candidates c JOIN pages p ON p.id = c.id
      UNION ALL
      SELECT l.root, p.id, p.parent_id, p.deleted_at, l.depth + 1
      FROM lineage l JOIN pages p ON p.id = l.parent_id WHERE l.depth < 1000
    ),
    current_access(id, rank, trashed) AS MATERIALIZED (
      SELECT l.root, max(coalesce(m.rank, 0), coalesce(max(g.rank), 0)), max(l.deleted_at IS NOT NULL)
      FROM lineage l JOIN pages p ON p.id = l.root
      LEFT JOIN grants g ON g.id = l.id LEFT JOIN members m ON m.id = p.workspace_id
      GROUP BY l.root
    ),
    recents(id) AS (
      SELECT v.page_id FROM (SELECT *, row_number() OVER () AS visit_order FROM visit_candidates) v JOIN current_access a ON a.id = v.page_id
      JOIN pages p ON p.id = v.page_id
      WHERE a.rank > 0 AND NOT a.trashed AND p.kind <> 'block' AND v.page_id IS NOT @home
      ORDER BY v.visit_order LIMIT 12
    )
    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM mobile_catalog_changes c WHERE c.seq > @since AND CASE c.entity
          WHEN 'favorite' THEN c.scope_id = @userId
          WHEN 'recent' THEN c.scope_id = @userId
          WHEN 'sidebar' THEN c.entity_id = @userId
          WHEN 'user_grants' THEN c.entity_id = @userId
          WHEN 'user_page_grant_delete' THEN c.entity_id = @userId
          WHEN 'group_grants' THEN EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = c.entity_id AND gm.user_id = @userId)
          WHEN 'group_page_grant_delete' THEN EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = c.entity_id AND gm.user_id = @userId)
          WHEN 'guest_policy' THEN @guest
          WHEN 'space' THEN c.entity_id IN (SELECT id FROM members)
          WHEN 'page_move' THEN c.scope_id IN (SELECT id FROM members) OR c.previous_scope_id IN (SELECT id FROM members)
          -- The descendant walk also checks current workspace membership for a surviving page.
          WHEN 'page' THEN c.structural AND c.scope_id IN (SELECT id FROM members)
          WHEN 'page_delete' THEN (c.structural AND c.scope_id IN (SELECT id FROM members))
            OR (NOT @guest AND c.entity_id IN (@home, @inbox, @capture))
          -- The rank walk below also checks workspace membership for root lists.
          WHEN 'children_order' THEN c.parent_id IS NULL AND c.scope_id IN (SELECT id FROM members)
          WHEN 'shared_order' THEN 0
          ELSE 1
        END
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM ancestors a WHERE a.id IN (SELECT id FROM grants)
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM descendants d LEFT JOIN pages p ON p.id = d.id
        WHERE d.id IN (SELECT id FROM grants) OR p.workspace_id IN (SELECT id FROM members)
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM ranks r LEFT JOIN current_access a ON a.id = r.parent_id
        WHERE NOT coalesce(a.trashed, 0) AND (a.rank > 0 OR r.space_id IN (SELECT id FROM members))
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM metadata e JOIN current_access a ON a.id = e.id JOIN pages p ON p.id = e.id
        WHERE a.rank > 0 AND NOT a.trashed AND p.kind <> 'block' AND (
          p.kind <> 'row' OR p.id IN (SELECT id FROM grants) OR p.id IN (SELECT id FROM recents)
          OR EXISTS (SELECT 1 FROM favorites WHERE user_id = @userId AND page_id = p.id)
          OR (NOT @guest AND (p.id IN (@home, @inbox) OR (p.id = @capture AND a.rank >= ${roleRank("editor")} AND coalesce(p.page_type, 'document') = 'document')))
        )
      ) THEN 1
      ELSE 0 END
  `,
    )
    .pluck();
  return ({ user }: MobilePrincipal, since: string, seq: string) =>
    since !== seq &&
    relevant.get({
      since,
      userId: user.id,
      guest: Number(user.role === "guest"),
      home: user.homePageId,
      inbox: user.inboxPageId,
      capture: user.captureTarget?.pageId ?? null,
    }) === 1;
}
