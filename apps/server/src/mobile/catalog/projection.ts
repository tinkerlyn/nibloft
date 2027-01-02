import { isSidebarItem, PAGE_ROLES, WORKSPACE_ROLES, WORKSPACE_ROLE_TO_PAGE_ROLE, roleRank, type MobileCatalogSidebarVersion } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { guestInstanceAllowedSql, guestWorkspaceAllowedSql } from "../../guest-policy-sql.js";
import { partialDatabases, partsOf } from "../../permissions.js";
import { localTeamSharesOnlySql } from "../../team-access-sql.js";
import type { MobilePrincipal } from "../sessions/store.js";

export function catalogBindings(db: Db, user: MobilePrincipal["user"]) {
  return {
    /** The databases they open a part of. */
    parts: JSON.stringify([...partsOf(db, user.id).keys()]),
    /** Whether a row names its database where that isn't listed, as the browser is told: a project shared by itself opens by it. */
    rowParents: Number(partialDatabases.on),
    userId: user.id,
    guest: Number(user.role === "guest"),
    home: user.homePageId,
    capture: user.captureTarget?.pageId ?? null,
    pageRoles: JSON.stringify(PAGE_ROLES),
    workspaceRoles: JSON.stringify(WORKSPACE_ROLES),
    hidden: JSON.stringify(user.sidebarHidden.filter(isSidebarItem)),
    spaceOrder: JSON.stringify(user.spaceOrder),
  };
}

const workspaceRank = `CASE role ${WORKSPACE_ROLES.map((role, i) => `WHEN '${role}' THEN ${WORKSPACE_ROLES.length - i}`).join(" ")} END`;
const membershipPageRank = `CASE members.rank ${WORKSPACE_ROLES.map(
  (role, i) => `WHEN ${WORKSPACE_ROLES.length - i} THEN ${roleRank(WORKSPACE_ROLE_TO_PAGE_ROLE[role])}`,
).join(" ")} ELSE 0 END`;
const roleRanks = PAGE_ROLES.map((role) => roleRank(role)).reverse();
// Same ancestor horizon as getChain and listDescendants in the browser API.
const ancestorLimit = 1000;
const beginsSharedTree = `shared.page_id IS NOT NULL AND (walk.last_shared IS NULL OR walk.depth - walk.last_shared >= ${ancestorLimit})`;
// Rows with children carry the ancestry of other frames. Row leaves only enter the walk through a personal reference.
const candidate = `p.kind <> 'row' OR p.id IN (SELECT id FROM reference_candidates)
  OR EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = p.id)`;
const captureDestination = `role_rank >= ${roleRank("editor")} AND (page_type IS NULL OR page_type = 'document')`;

/**
 * Everything below reads who was given what from `mobile_page_rights` (rights.ts), which has to be filled first.
 *
 * Walk only workspace members' pages and the subtrees of effective shares. UNION deduplicates overlapping
 * share subtrees. Each candidate is then walked once from its highest candidate ancestor. Missing parents
 * act as roots. A parent cycle has no root and contributes nothing.
 */
const workspaceMembers = (guest = "@guest") => `
  members AS MATERIALIZED (
    SELECT workspace_id, max(${workspaceRank}) AS rank
    FROM effective_workspace_members
    WHERE user_id = @userId AND NOT (${guest})
    GROUP BY workspace_id
  )`;
const members = workspaceMembers();
const personal = `
  visit_candidates AS (
    SELECT page_id, visited_at FROM page_visits WHERE user_id = @userId ORDER BY visited_at DESC LIMIT 100
  ),
  favorite_candidates AS MATERIALIZED (
    SELECT page_id, position, created_at FROM favorites WHERE user_id = @userId
  )`;

const visibility = (ancestorBudget?: string, candidateBudget?: string, allPages = false, guest = "@guest") => {
  // CASE guarantees the work counter runs only for actual candidates, regardless of WHERE evaluation order.
  const eligible = allPages ? "1" : candidate;
  const countedCandidate = candidateBudget ? `CASE WHEN ${eligible} THEN ${candidateBudget}(p.id) ELSE 0 END` : eligible;
  return `
WITH RECURSIVE
${workspaceMembers(guest)},
  grants AS MATERIALIZED (
    SELECT page_id, rank, foreign_rank, direct FROM mobile_page_rights WHERE ${guestInstanceAllowedSql(guest)}
  ),
${
  allPages
    ? ""
    : `${personal},
  reference_candidates(id) AS MATERIALIZED (
    SELECT page_id FROM grants
    UNION SELECT page_id FROM favorite_candidates
    UNION SELECT page_id FROM visit_candidates
    UNION SELECT @home
    UNION SELECT @capture
    UNION SELECT page_id FROM mobile_catalog_dependencies WHERE snapshot_id = @snapshotId AND is_row
  ),`
}
  shared_descendants(id) AS (
    SELECT page_id FROM grants WHERE ${candidateBudget ? `${candidateBudget}(page_id)` : "1"}
    UNION
    SELECT p.id FROM shared_descendants d JOIN pages p ON p.parent_id = d.id WHERE ${countedCandidate}
  ),
  candidates(id) AS MATERIALIZED (
    SELECT p.id FROM members JOIN pages p ON p.workspace_id = members.workspace_id WHERE ${countedCandidate}
    UNION
    SELECT id FROM shared_descendants
  ),
  roots AS MATERIALIZED (
    SELECT p.id, p.parent_id
    FROM candidates c JOIN pages p ON p.id = c.id
    LEFT JOIN candidates parent ON parent.id = p.parent_id
    WHERE parent.id IS NULL
  ),
  -- Even an ancestor outside the accessible forest can put the whole subtree in the trash.
  above(id, parent_id, deleted_at) AS (
    SELECT p.id, p.parent_id, p.deleted_at FROM roots JOIN pages p ON p.id = roots.parent_id
    UNION
    SELECT p.id, p.parent_id, p.deleted_at FROM above JOIN pages p ON p.id = above.parent_id WHERE ${ancestorBudget ? `${ancestorBudget}(p.id)` : "1"}
  ),
  trashed_above(id) AS (
    SELECT id FROM above WHERE deleted_at IS NOT NULL
    UNION
    SELECT a.id FROM trashed_above t JOIN above a ON a.parent_id = t.id
  ),
  -- Match the browser's direct-grant row order, then membership and group-grant row order.
  -- These keys stay stable when another page enters or leaves the tree.
  shared_grant_keys(page_id, grant_key) AS MATERIALIZED (
    SELECT p.page_id, printf('0:%019lld', p.rowid) FROM page_permissions p
    WHERE p.user_id = @userId AND ${guestInstanceAllowedSql(guest)}
    UNION ALL
    SELECT p.page_id, printf('1:%019lld:%019lld', gm.rowid, p.rowid)
    FROM group_members gm JOIN page_group_permissions p ON p.group_id = gm.group_id
    WHERE gm.user_id = @userId AND ${guestInstanceAllowedSql(guest)}
  ),
  ordered_shared_roots AS MATERIALIZED (
    SELECT k.page_id, min(k.grant_key) AS grant_order FROM shared_grant_keys k
    JOIN grants g ON g.page_id = k.page_id
    JOIN pages p ON p.id = k.page_id WHERE p.workspace_id NOT IN (SELECT workspace_id FROM members) GROUP BY k.page_id
  ),
  walk(id, workspace_id, guest_allowed, depth, trashed, workspace_tree, shared_depth, last_shared, grant_order, shared_tree, mixed_space,
       ${roleRanks.map((n) => `at_${n}`).join(", ")}) AS (
    SELECT p.id, p.workspace_id, ${guestWorkspaceAllowedSql("p.workspace_id", guest)}, 0,
      p.deleted_at IS NOT NULL OR coalesce(p.parent_id IN (SELECT id FROM trashed_above), 0),
      p.kind NOT IN ('row', 'block'),
      CASE WHEN shared.page_id IS NOT NULL THEN 0 END,
      CASE WHEN shared.page_id IS NOT NULL THEN 0 END,
      shared.grant_order,
      p.kind <> 'block',
      0,
      ${roleRanks.map((n) => `CASE WHEN grants.rank = ${n} THEN 0 ELSE -${ancestorLimit + 1} END`).join(",\n      ")}
    FROM roots JOIN pages p ON p.id = roots.id
    LEFT JOIN grants ON grants.page_id = p.id
    LEFT JOIN ordered_shared_roots shared ON shared.page_id = p.id
    UNION ALL
    SELECT p.id, p.workspace_id,
      CASE WHEN p.workspace_id = walk.workspace_id THEN walk.guest_allowed ELSE ${guestWorkspaceAllowedSql("p.workspace_id", guest)} END,
      walk.depth + 1,
      walk.trashed OR p.deleted_at IS NOT NULL,
      p.kind NOT IN ('row', 'block') AND (p.workspace_id <> walk.workspace_id OR walk.workspace_tree),
      CASE WHEN ${beginsSharedTree} THEN 0 ELSE walk.shared_depth + 1 END,
      CASE WHEN shared.page_id IS NOT NULL THEN walk.depth + 1 ELSE walk.last_shared END,
      CASE WHEN ${beginsSharedTree} THEN shared.grant_order ELSE walk.grant_order END,
      CASE WHEN ${beginsSharedTree} THEN p.kind <> 'block'
           ELSE walk.shared_tree AND p.kind NOT IN ('row', 'block') END,
      walk.mixed_space OR p.workspace_id <> walk.workspace_id,
      ${roleRanks.map((n) => `CASE WHEN grants.rank = ${n} THEN walk.depth + 1 ELSE walk.at_${n} END`).join(",\n      ")}
    FROM walk JOIN pages p ON p.parent_id = walk.id JOIN candidates c ON c.id = p.id
    LEFT JOIN grants ON grants.page_id = p.id
    LEFT JOIN ordered_shared_roots shared ON shared.page_id = p.id
  ),
  visibility AS (
    SELECT walk.*,
      CASE WHEN guest_allowed THEN max(${membershipPageRank}, CASE
        WHEN walk.mixed_space THEN coalesce((
          WITH RECURSIVE lineage(id, parent_id, workspace_id, target_workspace_id, local_only, depth) AS (
            SELECT p.id, p.parent_id, p.workspace_id, p.workspace_id, ${localTeamSharesOnlySql("p.workspace_id", "@userId")}, 0
            FROM pages p WHERE p.id = walk.id
            UNION ALL SELECT p.id, p.parent_id, p.workspace_id, l.target_workspace_id, l.local_only, l.depth + 1
            FROM lineage l JOIN pages p ON p.id = l.parent_id
            WHERE l.depth < ${ancestorLimit}${ancestorBudget ? ` AND ${ancestorBudget}(p.id)` : ""}
          )
          SELECT max(CASE WHEN l.workspace_id = l.target_workspace_id THEN g.rank
            WHEN NOT l.local_only THEN g.foreign_rank END)
          FROM lineage l JOIN grants g ON g.page_id = l.id
        ), 0)
        ${roleRanks.map((n) => `WHEN depth - at_${n} <= ${ancestorLimit} THEN ${n}`).join("\n        ")}
        ELSE 0 END) ELSE 0 END AS role_rank,
      members.rank IS NOT NULL AS in_space
    FROM walk LEFT JOIN members ON members.workspace_id = walk.workspace_id
  )`;
};

// Includes readable rows and synced bodies even when they have no sidebar frame. An inaccessible
// ancestor remains a dependency while it can change a readable descendant's lifecycle. So does a database whose rows can be
// reached through a project (@tracked): moved to another space and back, it takes the pages below its rows along.
const libraryGuest = "@guest OR EXISTS (SELECT 1 FROM users WHERE id = @userId AND role = 'guest')";
export const stageLibraryReach = `${visibility(undefined, undefined, true, libraryGuest)}
  , dependencies AS MATERIALIZED (SELECT id FROM above UNION SELECT value FROM json_each(@tracked))
  , graph_pages AS MATERIALIZED (SELECT value FROM json_each(@graph))
INSERT INTO mobile_library_reach(session, id, allowed, graph, kind, parent)
SELECT @session, coalesce(v.id, a.id), coalesce(v.role_rank > 0 AND NOT v.trashed, 0), g.value IS NOT NULL, p.kind, p.parent_id
FROM visibility v FULL JOIN dependencies a ON a.id = v.id
LEFT JOIN pages p ON p.id = v.id LEFT JOIN graph_pages g ON g.value = v.id`;

/** Bulk live reauthorization following a structural move. Deletion or trash alone leaves a frozen snapshot intact. */
export const accessLost = `${visibility()}
SELECT 1
FROM mobile_catalog_entries frozen
JOIN pages p ON p.id = frozen.page_id
LEFT JOIN visibility live ON live.id = p.id
WHERE frozen.snapshot_id = @snapshotId AND coalesce(live.role_rank, 0) < frozen.role_rank
  AND NOT (json_extract(frozen.payload, '$.partial') IS NOT NULL AND p.id IN (SELECT value FROM json_each(@parts)))
LIMIT 1`;

// Stage the readable frames once. The second statement joins them to personal references and computes order.
export const stageCatalogPages = (ancestorBudget?: string, candidateBudget?: string, sidebar = false) => `${visibility(ancestorBudget, candidateBudget)}
INSERT INTO mobile_catalog_projection (
  id, source_order, workspace_id, parent_id, kind, title, icon, position, created_at, page_type,
  role_rank, grant_order, shared_depth, section, directly_shared${sidebar ? ", locked, edit_version" : ""}
)
SELECT p.id, p.rowid, p.workspace_id, p.parent_id, p.kind, p.title, p.icon, p.position, p.created_at,
  CASE WHEN p.kind IN ('page', 'row') THEN coalesce(p.page_type, 'document') END,
  v.role_rank, v.grant_order, v.shared_depth,
  CASE
    WHEN v.in_space AND v.workspace_tree AND p.id IS NOT @home
      AND NOT EXISTS (SELECT 1 FROM workspaces account WHERE account.id = p.workspace_id AND account.kind = 'account') THEN 'space'
    WHEN NOT v.in_space AND v.shared_tree AND v.shared_depth <= ${ancestorLimit} THEN 'shared'
  END,
  p.id IN (SELECT page_id FROM grants WHERE direct)${sidebar ? ", p.locked, p.mobile_catalog_edit_version" : ""}
FROM visibility v JOIN pages p ON p.id = v.id
WHERE v.role_rank > 0 AND NOT v.trashed AND p.kind <> 'block'`;

export const catalogEntriesFor = (sidebar: MobileCatalogSidebarVersion = 0, metadata = false) => `
WITH ${members}, ${personal},
  recent AS MATERIALIZED (
    SELECT visit.page_id, visit.visited_at, visit.visit_order
    FROM (SELECT *, row_number() OVER () AS visit_order FROM visit_candidates) visit
    JOIN mobile_catalog_projection p ON p.id = visit.page_id
    WHERE visit.page_id IS NOT @home ORDER BY visit.visit_order LIMIT 12
  ),
  visible_pages AS MATERIALIZED (
    SELECT id, role_rank, page_type FROM mobile_catalog_projection
    WHERE kind <> 'row'
      OR directly_shared
      OR id IN (SELECT page_id FROM favorite_candidates)
      OR id IN (SELECT page_id FROM recent)
      OR (NOT @guest AND (id = @home OR (id = @capture AND ${captureDestination})))
  ),
  ${
    metadata
      ? `library_pages AS MATERIALIZED (SELECT value AS id FROM json_each(@libraryPages)),
  library_directory AS MATERIALIZED (SELECT value AS id FROM json_each(@directory)),`
      : ""
  }
  ordered_pages AS (
    SELECT p.*,
      ${
        metadata
          ? `coalesce(edit.updated_at, live.updated_at) AS updated_at,
      creator.name AS creator_name, editor.name AS editor_name,
      live.created_by AS creator_actor,
      coalesce(CASE WHEN edit.page_id IS NULL THEN live.updated_by ELSE edit.updated_by END, live.created_by) AS editor_actor,`
          : ""
      }
      CASE WHEN @rowParents AND p.kind = 'row' THEN p.parent_id ELSE parent.id END AS visible_parent,
      CASE WHEN parent.section = p.section AND
        ((p.section = 'space' AND parent.workspace_id = p.workspace_id) OR (p.section = 'shared' AND p.shared_depth > 0))
        THEN parent.id END AS tree_parent
    FROM visible_pages visible JOIN mobile_catalog_projection p ON p.id = visible.id
    ${
      metadata
        ? `JOIN pages live ON live.id = p.id
    LEFT JOIN mobile_library_page_metadata edit ON edit.page_id = p.id
    LEFT JOIN users creator ON creator.id = live.created_by AND (
      p.id IN (SELECT id FROM library_pages) OR
      (NOT creator.disabled AND (@directory IS NULL OR creator.id IN (SELECT id FROM library_directory)))
    )
    LEFT JOIN users editor ON editor.id = coalesce(CASE WHEN edit.page_id IS NULL THEN live.updated_by ELSE edit.updated_by END, live.created_by)
      AND ((NOT editor.disabled AND (@directory IS NULL OR editor.id IN (SELECT id FROM library_directory))) OR editor.id = creator.id)`
        : ""
    }
    LEFT JOIN mobile_catalog_projection parent ON parent.id = p.parent_id
      AND parent.id IN (SELECT id FROM visible_pages)
  ),
  browser_spaces AS (
    SELECT *, row_number() OVER () AS source_order
    FROM (
      SELECT DISTINCT w.id, w.name, w.kind, w.icon, w.created_at
      FROM effective_workspace_members effective JOIN workspaces w ON w.id = effective.workspace_id
      WHERE effective.user_id = @userId AND NOT @guest AND w.kind <> 'account'
      ORDER BY w.created_at
    )
  ),
  space_order AS MATERIALIZED (
    SELECT value AS id, max(CAST(key AS INTEGER)) AS position FROM json_each(@spaceOrder) GROUP BY value
  ),
  entries AS (
    SELECT NULL AS page_id, NULL AS role_rank, ${sidebar === 2 ? "json_patch(" : ""}json_object(
      'type', 'sidebar', 'hidden', json(@hidden),
      'homePageId', (SELECT id FROM visible_pages WHERE NOT @guest AND id = @home),
      'inboxPageId', NULL,
      'captureTargetPageId', (SELECT id FROM visible_pages WHERE NOT @guest AND id = @capture
        AND ${captureDestination})
    )${sidebar === 2 ? ", @sidebarExtras)" : ""} AS payload
    UNION ALL
    SELECT NULL, NULL, json_object(
      'type', 'space', 'id', w.id, 'name', w.name, 'kind', w.kind, 'icon', w.icon,
      'role', json_extract(@workspaceRoles, '$[' || (${WORKSPACE_ROLES.length} - members.rank) || ']'),
      'order', row_number() OVER (ORDER BY o.position IS NULL, o.position, w.source_order) - 1
    )
    FROM browser_spaces w JOIN members ON members.workspace_id = w.id LEFT JOIN space_order o ON o.id = w.id
    UNION ALL
    SELECT id, role_rank, json_object(
      'type', 'page', 'id', id, 'workspaceId', workspace_id, 'parentId', visible_parent,
      'kind', kind, 'pageType', page_type, 'title', title, 'icon', icon, 'position', position,
      'role', json_extract(@pageRoles, '$[' || (role_rank - 1) || ']'),
       'tree', json(CASE WHEN section IS NOT NULL THEN json_object(
        'section', section, 'parentId', tree_parent, 'createdAt', created_at,
        'spaceRow', CASE WHEN section = 'space' THEN source_order END,
        'sharedGrant', CASE WHEN section = 'shared' AND tree_parent IS NULL THEN grant_order END
      ) END)${sidebar ? ", 'locked', json(CASE WHEN locked THEN 'true' ELSE 'false' END), 'editVersion', coalesce(edit_version, 0)" : ""}
      ${
        metadata
          ? `, 'library', json_object(
        'createdAt', strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch'),
        'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch'),
        'createdByName', creator_name, 'updatedByName', editor_name
      )`
          : ""
      }
    )
    FROM ordered_pages
    UNION ALL
    -- A database somebody opens a part of: what the web sends them of it (loadPart), and nothing that a change to the rest
    -- of it moves, such as its place, its edit version or when it was last edited.
    SELECT p.id, ${roleRank("viewer")}, json_object(
      'type', 'page', 'id', p.id, 'workspaceId', p.workspace_id, 'parentId', NULL,
      'kind', 'database', 'pageType', NULL, 'title', p.title, 'icon', p.icon, 'position', 0, 'role', 'viewer', 'tree', NULL,
      'partial', json('true')${sidebar ? ", 'locked', json(CASE WHEN p.locked THEN 'true' ELSE 'false' END), 'editVersion', 0" : ""}
    )
    FROM json_each(@parts) part CROSS JOIN pages p WHERE p.id = part.value
    UNION ALL
    SELECT NULL, NULL, json_object(
      'type', 'favorite', 'pageId', f.page_id, 'order', row_number() OVER (ORDER BY f.position, f.created_at, f.page_id) - 1
    )
    FROM favorite_candidates f JOIN visible_pages p ON p.id = f.page_id
    UNION ALL
    SELECT NULL, NULL, json_object(
      'type', 'recent', 'pageId', page_id, 'order', row_number() OVER (ORDER BY visit_order) - 1,
      'visitedAt', strftime('%Y-%m-%dT%H:%M:%fZ', visited_at / 1000.0, 'unixepoch')
    )
    FROM recent
  )`;

export const catalogEntryOrder = `CASE json_extract(payload, '$.type')
  WHEN 'sidebar' THEN 0 WHEN 'space' THEN 1 WHEN 'page' THEN 2 WHEN 'favorite' THEN 3 ELSE 4 END,
  page_id, json_extract(payload, '$.order'), payload`;

export const catalogEntries = catalogEntriesFor();
export const materializeCatalog = (sidebar: MobileCatalogSidebarVersion = 0, metadata = false) => `${catalogEntriesFor(sidebar, metadata)}
INSERT INTO mobile_catalog_entries (snapshot_id, ordinal, page_id, role_rank, payload)
SELECT @snapshotId, row_number() OVER (ORDER BY ${catalogEntryOrder}), page_id, role_rank, payload FROM entries`;
