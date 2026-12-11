import {
  resolvePageType,
  t,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  WORKSPACE_ROLES,
  type MobileCatalogTrashPage,
  type MobileCatalogTrashQuery,
  type MobileCatalogTrashedPage,
  type PageKind,
} from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { streamPositions } from "../changes/cursor.js";
import type { CatalogClock } from "../changes/generation.js";
import type { MobilePrincipal } from "../sessions/store.js";

export const TRASH_FIRST_PAGE = 50;
const CURSOR_TTL = 30 * 60_000;
const rolesWithFullAccess = WORKSPACE_ROLES.filter((role) => WORKSPACE_ROLE_TO_PAGE_ROLE[role] === "full")
  .map((role) => `'${role}'`)
  .join(", ");
type Position = { at: number; id: string };
type TrashRow = Pick<MobileCatalogTrashedPage, "id" | "workspaceId" | "title" | "icon" | "pageType"> & { kind: PageKind; at: number };

export function catalogTrash(db: Db, secret: string) {
  const positions = streamPositions("trash", secret);
  // TrashPage queries the user's workspaces. Within each one the browser uses
  // getPageRole(includeTrashed: true) and requires full access to the page.
  const spaces = db.$client.prepare<[string], { id: string; full: number }>(`
    SELECT workspace_id AS id, max(role IN (${rolesWithFullAccess})) AS full
    FROM effective_workspace_members WHERE user_id = ? GROUP BY workspace_id
  `);
  const columns = `p.id, p.workspace_id AS workspaceId, p.title, p.icon, p.page_type AS pageType, p.kind, p.deleted_at AS at`;
  const boundary = `p.deleted_at IS NOT NULL AND p.kind <> 'block' AND (p.deleted_at, p.id) < (@at, @id)`;
  const list = db.$client.prepare<{ space: string; at: number; id: string; limit: number }, TrashRow>(`
    SELECT ${columns} FROM pages p INDEXED BY mobile_catalog_trash_order_idx
    WHERE p.workspace_id = @space AND ${boundary}
    ORDER BY p.deleted_at DESC, p.id DESC LIMIT @limit
  `);
  // A grant can span workspace edges. Walk its descendants once and then
  // intersect with the account's spaces. A nested full share starts its own
  // walk, so overlapping roots do not visit the same descendants repeatedly.
  const shared = db.$client.prepare<{ spaces: string; userId: string; at: number; id: string; limit: number }, TrashRow>(`
    WITH RECURSIVE roots(id) AS MATERIALIZED (
      SELECT DISTINCT page_id FROM effective_page_permissions WHERE user_id = @userId AND role = 'full'
    ),
    shared_tree(id, depth) AS (
      SELECT id, 0 FROM roots
      UNION ALL
      SELECT p.id, t.depth + 1 FROM shared_tree t CROSS JOIN pages p ON p.parent_id = t.id
      WHERE t.depth < 1000 AND p.id NOT IN (SELECT id FROM roots)
    )
    SELECT ${columns} FROM shared_tree t CROSS JOIN pages p ON p.id = t.id
    WHERE p.workspace_id IN (SELECT value FROM json_each(@spaces)) AND ${boundary}
    ORDER BY p.deleted_at DESC, p.id DESC LIMIT @limit
  `);
  const stale = db.$client
    .prepare<{ since: string; userId: string }, number>(
      `
    WITH RECURSIVE
    members AS MATERIALIZED (
      SELECT workspace_id, max(role IN (${rolesWithFullAccess})) AS full
      FROM effective_workspace_members WHERE user_id = @userId GROUP BY workspace_id
    ),
    affected AS MATERIALIZED (
      SELECT c.entity_id, c.parent_id, c.previous_parent_id, max(coalesce(m.full, 0), coalesce(old.full, 0)) AS full
      FROM mobile_catalog_changes c LEFT JOIN members m ON m.workspace_id = c.scope_id
      LEFT JOIN members old ON old.workspace_id = c.previous_scope_id
      WHERE c.seq > @since AND c.entity IN ('trash', 'page_move', 'page_delete')
        AND (m.workspace_id IS NOT NULL OR old.workspace_id IS NOT NULL)
    ),
    full_grants AS MATERIALIZED (
      SELECT page_id FROM effective_page_permissions WHERE user_id = @userId AND role = 'full'
    ),
    lineage(id, depth) AS (
      SELECT entity_id, 0 FROM affected
      UNION SELECT parent_id, 1 FROM affected WHERE parent_id IS NOT NULL
      UNION SELECT previous_parent_id, 1 FROM affected WHERE previous_parent_id IS NOT NULL
      UNION SELECT p.parent_id, l.depth + 1 FROM lineage l JOIN pages p ON p.id = l.id
      WHERE p.parent_id IS NOT NULL AND l.depth < 1000
    )
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM mobile_catalog_changes c WHERE c.seq > @since AND (
        (c.entity IN ('user_grants', 'user_page_grant_delete') AND c.entity_id = @userId)
        OR (c.entity IN ('group_grants', 'group_page_grant_delete') AND c.entity_id IN (SELECT group_id FROM group_members WHERE user_id = @userId))
      )) THEN 1
      WHEN EXISTS (SELECT 1 FROM affected WHERE full) THEN 1
      WHEN EXISTS (SELECT 1 FROM full_grants) AND EXISTS (SELECT 1 FROM lineage l JOIN full_grants g ON g.page_id = l.id) THEN 1
      ELSE 0
    END
  `,
    )
    .pluck();
  const project = ({ at, kind, pageType, ...page }: TrashRow): MobileCatalogTrashedPage => ({
    ...page,
    pageType: resolvePageType(kind, pageType),
    deletedAt: new Date(at).toISOString(),
  });
  function read(principal: MobilePrincipal, limit: number, after?: Position) {
    if (principal.user.role === "guest") return [];
    const userId = principal.user.id;
    const eligible = spaces.all(userId);
    const sharedSpaces = eligible.filter(({ full }) => !full).map(({ id }) => id);
    const query = { at: after?.at ?? Number.MAX_SAFE_INTEGER, id: after?.id ?? "", limit: limit + 1 };
    let rows = sharedSpaces.length ? shared.all({ ...query, userId, spaces: JSON.stringify(sharedSpaces) }) : [];
    for (const { id: space, full } of eligible) {
      if (!full) continue;
      rows = rows
        .concat(list.all({ ...query, space }))
        .sort((a, b) => b.at - a.at || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id)))
        .slice(0, limit + 1);
    }
    return rows;
  }
  return {
    first(principal: MobilePrincipal) {
      const rows = read(principal, TRASH_FIRST_PAGE);
      return { pages: rows.slice(0, TRASH_FIRST_PAGE).map(project), more: rows.length > TRASH_FIRST_PAGE };
    },
    page(principal: MobilePrincipal, clock: CatalogClock, query: MobileCatalogTrashQuery): MobileCatalogTrashPage {
      const invalid = () => new HttpError(400, "invalid_input", t("error.invalidInput"));
      const restart = () => new HttpError(409, "catalog_trash_changed", "Refresh Trash to continue paging.");
      const now = Date.now();
      let seq = clock.seq;
      let expires = now + CURSOR_TTL;
      let after: Position | undefined;
      if (query.cursor) {
        const decoded = positions.read(principal, query.cursor);
        if (!decoded) throw invalid();
        if (query.cursor.generation !== clock.incarnation) throw restart();
        const [expiry, savedSeq, at, id] = JSON.parse(decoded) as [number, string, number, string];
        if (
          expiry <= now ||
          BigInt(savedSeq) < BigInt(clock.floor) ||
          BigInt(savedSeq) > BigInt(clock.seq) ||
          stale.get({ since: savedSeq, userId: principal.user.id })
        ) {
          throw restart();
        }
        seq = savedSeq;
        expires = expiry;
        after = { at, id };
      }
      const rows = read(principal, query.limit, after);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      const last = rows.at(-1);
      const cursor = more && last ? positions.issue(principal, clock.incarnation, JSON.stringify([expires, seq, last.at, last.id])) : null;
      return { pages: rows.map(project), cursor };
    },
  };
}
