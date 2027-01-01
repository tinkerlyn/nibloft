import { createHmac } from "node:crypto";
import {
  PAGE_ROLES,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  WORKSPACE_ROLES,
  atLeast,
  roleRank,
  type MobileCatalogEntry,
  type MobileCatalogPageRevisions,
} from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { guestWorkspaceAllowedSql } from "../../guest-policy-sql.js";
import { inheritedTeamShareAllowedSql } from "../../team-access-sql.js";
import { createRevisions, type Actor } from "../commands/revisions.js";
import type { MobilePrincipal } from "../sessions/store.js";

/** Separate the extended projection's checkpoints from the legacy projection. */
export const catalogSidebarSecrets = (secret: string) => [
  secret,
  ...[1, 2].map((version) => createHmac("sha256", secret).update(`nibloft:catalog:sidebar:v${version}`).digest("base64url")),
];

type VersionRow = Parameters<ReturnType<typeof createRevisions>["catalogPage"]>[1];
type RevisionAccess = Parameters<ReturnType<typeof createRevisions>["catalogPage"]>[4];
const fields = `p.created_at AS createdAt, p.title, p.icon, p.parent_id AS parentId, p.workspace_id AS workspaceId, p.position,
  p.field_clock AS fieldClock, p.deleted_at AS deletedAt, p.cover, p.cover_position AS coverPosition,
  p.cover_credit AS coverCredit, p.mobile_cover_version AS coverVersion`;
const pageRank = `CASE role ${PAGE_ROLES.map((role) => `WHEN '${role}' THEN ${roleRank(role)}`).join(" ")} END`;
const workspaceRank = `CASE role ${WORKSPACE_ROLES.map((role) => `WHEN '${role}' THEN ${roleRank(WORKSPACE_ROLE_TO_PAGE_ROLE[role])}`).join(" ")} END`;
const editorRank = roleRank("editor");
const fullRank = roleRank("full");

// Keep the requested IDs and their ancestors on the outer side of each page
// join, so SQLite looks up the keys regardless of the total page count.
export const catalogRevisionQuery = `
    WITH RECURSIVE requested(id, ordinal) AS MATERIALIZED (SELECT value, key FROM json_each(@ids)),
    targets(id) AS (
      SELECT id FROM requested
      UNION
      SELECT p.parent_id FROM requested r CROSS JOIN pages p ON p.id = r.id WHERE p.parent_id IS NOT NULL
    ),
    spaces(id) AS MATERIALIZED (
      SELECT DISTINCT p.workspace_id FROM targets t CROSS JOIN pages p ON p.id = t.id
    ),
    workspace_roles(id, rank) AS MATERIALIZED (
      SELECT workspace_id, max(${workspaceRank}) FROM effective_workspace_members
      WHERE user_id = @userId AND NOT @guest AND workspace_id IN (SELECT id FROM spaces) GROUP BY workspace_id
    ),
    lineage(root, id, parent_id, deleted_at, workspace_rank, depth) AS MATERIALIZED (
      SELECT p.id, p.id, p.parent_id, p.deleted_at, coalesce(m.rank, 0), 0
      FROM targets t CROSS JOIN pages p ON p.id = t.id
      LEFT JOIN workspace_roles m ON m.id = p.workspace_id
      WHERE p.kind <> 'block' AND ${guestWorkspaceAllowedSql("p.workspace_id")}
      UNION ALL
      SELECT l.root, p.id, p.parent_id, p.deleted_at, l.workspace_rank, l.depth + 1
      FROM lineage l CROSS JOIN pages p ON p.id = l.parent_id WHERE l.depth < 1000
    ),
    grants(id, rank, local_only) AS MATERIALIZED (
      SELECT page_id, max(${pageRank}), local_only FROM effective_page_access
      WHERE user_id = @userId AND page_id IN (SELECT DISTINCT id FROM lineage) GROUP BY page_id, local_only
    ),
    authorized AS MATERIALIZED (
      SELECT l.root AS id, max(max(l.workspace_rank), coalesce(max(g.rank), 0)) AS effective_rank,
        max(l.deleted_at IS NOT NULL) AS trashed
      FROM lineage l JOIN pages target ON target.id = l.root JOIN pages ancestor ON ancestor.id = l.id
      LEFT JOIN grants g ON g.id = l.id AND ${inheritedTeamShareAllowedSql("target.workspace_id", "ancestor.workspace_id", "@userId", "g.local_only")}
      GROUP BY l.root HAVING effective_rank > 0
    )
    SELECT p.id, ${fields}, allowed_parent.id AS visibleParent, a.trashed,
      (NOT a.trashed AND NOT p.locked AND a.effective_rank >= ${editorRank}) AS canEdit,
      (NOT a.trashed AND a.effective_rank = ${fullRank} AND p.kind <> 'row') AS canMove
    FROM requested r
    CROSS JOIN pages p ON p.id = r.id
    JOIN authorized a ON a.id = r.id
    LEFT JOIN authorized allowed_parent ON allowed_parent.id = p.parent_id AND NOT allowed_parent.trashed
    WHERE (NOT a.trashed AND (@extended OR (a.effective_rank >= ${editorRank} AND NOT p.locked)))
      OR (@extended AND p.deleted_at IS NOT NULL AND a.effective_rank = ${fullRank})
    ORDER BY r.ordinal
`;

export function pageRevisionAccess(page: Pick<Extract<MobileCatalogEntry, { type: "page" }>, "role" | "kind" | "locked">) {
  return {
    canEdit: !page.locked && atLeast(page.role, "editor"),
    canMove: page.role === "full" && page.kind !== "row",
  };
}

export function catalogRevisionReader(db: Db, secret: string) {
  const page = db.$client.prepare<[string], VersionRow>(`
    SELECT ${fields}
    FROM pages p WHERE p.id = ?
  `);
  const readable = db.$client.prepare<
    { ids: string; userId: string; guest: number; extended: number },
    VersionRow & { id: string; visibleParent: string | null; canEdit: number; canMove: number; trashed: number }
  >(catalogRevisionQuery);
  const order = db.$client.prepare<[string], { field: string; state: string; clock: number }>(`
    SELECT field, state, clock FROM mobile_command_field_order WHERE page_id = ? AND field IN ('title', 'icon', 'location', 'cover', 'lifecycle')
  `);
  const sign = (actor: Actor) => {
    const revisions = createRevisions(actor, secret);
    return (id: string, row: VersionRow, parent: string | null, access: RevisionAccess) =>
      revisions.catalogPage(id, row, Object.fromEntries(order.all(id).map((cell) => [cell.field, cell])), parent, access);
  };
  return {
    forDelta(actor: Actor, extended: boolean) {
      const read = sign(actor);
      // Reconciliation has already authorized the frame. Use its visible parent.
      return {
        page(entry: Extract<MobileCatalogEntry, { type: "page" }>) {
          const { canEdit, canMove } = pageRevisionAccess(entry);
          // Of a database somebody has a part of they are told its title and icon. The proofs would tell of its cover too.
          if (entry.partial || (!canEdit && !extended)) return;
          const fields = read(entry.id, page.get(entry.id)!, entry.parentId, { canEdit, canMove, canReadCover: extended, lifecycle: extended });
          return Object.fromEntries(Object.entries(fields).map(([field, state]) => [field, state.revision]));
        },
        trash(ids: string[]) {
          return Object.fromEntries(
            ids.map((id) => {
              const fields = read(id, page.get(id)!, null, { canEdit: false, canMove: false, canReadCover: false, lifecycle: true });
              return [id, fields.lifecycle!.revision];
            }),
          );
        },
      };
    },
    bulk({ user, sessionId }: MobilePrincipal, incarnation: string, ids: string[], extended: boolean) {
      const read = sign({ userId: user.id, sessionId, incarnation });
      return readable
        .all({ ids: JSON.stringify([...new Set(ids)]), userId: user.id, guest: Number(user.role === "guest"), extended: Number(extended) })
        .map((row): { id: string; fields: MobileCatalogPageRevisions } => ({
          id: row.id,
          fields: read(row.id, row, row.visibleParent, {
            canEdit: !!row.canEdit,
            canMove: !!row.canMove,
            canReadCover: extended && !row.trashed,
            lifecycle: extended,
          }),
        }));
    },
  };
}
