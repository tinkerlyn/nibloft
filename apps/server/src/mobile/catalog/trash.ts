import { createHash } from "node:crypto";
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
import { catalogClockQuery, type CatalogClock } from "../changes/generation.js";
import { catalogAccessHead } from "./positions.js";
import { streamPositions } from "../changes/cursor.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { inheritedTeamShareAllowedSql } from "../../team-access-sql.js";

export const TRASH_FIRST_PAGE = 50;
const CURSOR_TTL = 30 * 60_000;
const maxCheckpoints = 256;
const rolesWithFullAccess = WORKSPACE_ROLES.filter((role) => WORKSPACE_ROLE_TO_PAGE_ROLE[role] === "full")
  .map((role) => `'${role}'`)
  .join(", ");
type Position = { at: number; id: string };
type TrashRow = Pick<MobileCatalogTrashedPage, "id" | "workspaceId" | "title" | "icon" | "pageType"> & { kind: PageKind; at: number };

export function catalogTrash(db: Db, secret: string) {
  const positions = streamPositions("trash", secret);
  const clock = db.$client.prepare<[], CatalogClock>(catalogClockQuery);
  const accessHead = catalogAccessHead(db);
  const checkpoints = new Map<string, { revision: string; through: string; access: string }>();
  // TrashPage queries the user's workspaces. Within each one the browser uses
  // getPageRole(includeTrashed: true) and requires full access to the page.
  const spaces = db.$client.prepare<[string], { id: string; full: number }>(`
    SELECT workspace_id AS id, max(role IN (${rolesWithFullAccess})) AS full
    FROM effective_workspace_members WHERE user_id = ? GROUP BY workspace_id ORDER BY workspace_id
  `);
  const columns = `p.id, p.workspace_id AS workspaceId, p.title, p.icon, p.page_type AS pageType, p.kind, p.deleted_at AS at`;
  const boundary = `p.deleted_at IS NOT NULL AND p.kind <> 'block' AND (p.deleted_at, p.id) < (@at, @id)`;
  const list = db.$client.prepare<{ space: string; at: number; id: string; limit: number }, TrashRow>(`
    SELECT ${columns} FROM pages p INDEXED BY mobile_catalog_trash_order_idx
    WHERE p.workspace_id = @space AND ${boundary}
    ORDER BY p.deleted_at DESC, p.id DESC LIMIT @limit
  `);
  // Seek by Trash order first. Readers with partial access check a candidate's
  // ancestors, including a full grant across workspace edges.
  const shared = db.$client.prepare<{ space: string; userId: string; at: number; id: string; limit: number }, TrashRow>(`
    WITH RECURSIVE roots(id, local_only) AS MATERIALIZED (
      SELECT DISTINCT page_id, local_only FROM effective_page_permissions WHERE user_id = @userId AND role = 'full'
    )
    SELECT ${columns} FROM pages p INDEXED BY mobile_catalog_trash_order_idx
    WHERE p.workspace_id = @space AND ${boundary}
      AND EXISTS (SELECT 1 FROM roots)
      AND EXISTS (
        WITH RECURSIVE lineage(id, depth) AS (
          SELECT p.id, 0
          UNION ALL SELECT ancestor.parent_id, l.depth + 1
          FROM lineage l JOIN pages ancestor ON ancestor.id = l.id WHERE ancestor.parent_id IS NOT NULL AND l.depth < 1000
        )
        SELECT 1 FROM lineage l JOIN roots r ON r.id = l.id JOIN pages ancestor ON ancestor.id = l.id
        WHERE ${inheritedTeamShareAllowedSql("p.workspace_id", "ancestor.workspace_id", "@userId", "r.local_only")}
      )
    ORDER BY p.deleted_at DESC, p.id DESC LIMIT @limit
  `);
  const possible = db.$client
    .prepare<{ since: string; fullSpaces: string; sharedSpaces: string }, number>(
      `
    WITH RECURSIVE affected(id) AS (
      SELECT entity_id FROM mobile_catalog_changes WHERE seq > @since AND entity IN ('page_move', 'page_delete')
      UNION SELECT p.id FROM affected a JOIN pages p ON p.parent_id = a.id
    )
    SELECT EXISTS (
      SELECT 1 FROM mobile_catalog_changes c WHERE c.seq > @since AND c.entity = 'trash'
        AND (c.scope_id IN (SELECT value FROM json_each(@fullSpaces) UNION ALL SELECT value FROM json_each(@sharedSpaces))
          OR c.previous_scope_id IN (SELECT value FROM json_each(@fullSpaces) UNION ALL SELECT value FROM json_each(@sharedSpaces)))
    ) OR (@sharedSpaces <> '[]' AND EXISTS (
      SELECT 1 FROM affected a JOIN pages p ON p.id = a.id WHERE p.deleted_at IS NOT NULL
      AND p.workspace_id IN (SELECT value FROM json_each(@sharedSpaces))
    ))
  `,
    )
    .pluck();
  const project = ({ at, kind, pageType, ...page }: TrashRow): MobileCatalogTrashedPage => ({
    ...page,
    pageType: resolvePageType(kind, pageType),
    deletedAt: new Date(at).toISOString(),
  });
  function scope(principal: MobilePrincipal) {
    const userId = principal.user.id;
    // Trash requires space membership even when the reader has a full page share.
    const eligible = principal.user.role === "guest" ? [] : spaces.all(userId);
    return {
      userId,
      eligible,
      fullSpaces: eligible.filter(({ full }) => full).map(({ id }) => id),
      sharedSpaces: eligible.filter(({ full }) => !full).map(({ id }) => id),
    };
  }
  function read({ userId, eligible }: ReturnType<typeof scope>, limit: number, after?: Position) {
    const query = { at: after?.at ?? Number.MAX_SAFE_INTEGER, id: after?.id ?? "", limit: limit + 1 };
    let rows: TrashRow[] = [];
    for (const { id: space, full } of eligible) {
      const page = full ? list.all({ ...query, space }) : shared.all({ ...query, userId, space });
      rows = rows
        .concat(page)
        .sort((a, b) => b.at - a.at || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id)))
        .slice(0, limit + 1);
    }
    return rows;
  }
  function stamp({ userId, eligible }: ReturnType<typeof scope>) {
    const digest = createHash("sha256");
    const query = { at: Number.MAX_SAFE_INTEGER, id: "", limit: -1 };
    for (const { id: space, full } of eligible) {
      const rows = full ? list.iterate({ ...query, space }) : shared.iterate({ ...query, userId, space });
      for (const row of rows) digest.update(JSON.stringify(row)).update("\n");
    }
    return digest.digest("base64url");
  }
  return {
    first(principal: MobilePrincipal) {
      const rows = read(scope(principal), TRASH_FIRST_PAGE);
      return { pages: rows.slice(0, TRASH_FIRST_PAGE).map(project), more: rows.length > TRASH_FIRST_PAGE };
    },
    page(principal: MobilePrincipal, query: MobileCatalogTrashQuery): MobileCatalogTrashPage {
      const invalid = () => new HttpError(400, "invalid_input", t("error.invalidInput"));
      const restart = () => new HttpError(409, "catalog_trash_changed", "Refresh Trash to continue paging.");
      const now = Date.now();
      const readable = scope(principal);
      const { incarnation, seq, floor } = clock.get()!;
      const key = JSON.stringify([principal.sessionId, incarnation]);
      const access = accessHead(principal.user.id, principal.user.role === "guest");
      let revision: string | undefined;
      let expires = now + CURSOR_TTL;
      let after: Position | undefined;
      if (query.cursor) {
        const decoded = positions.read(principal, query.cursor);
        if (!decoded) throw invalid();
        if (query.cursor.generation !== incarnation) throw restart();
        const [expiry, savedRevision, at, id] = JSON.parse(decoded) as [number, string, number, string];
        if (expiry <= now) throw restart();
        const checked = checkpoints.get(key);
        const valid =
          checked?.revision === savedRevision &&
          checked.access === access &&
          BigInt(checked.through) >= BigInt(floor) &&
          BigInt(checked.through) <= BigInt(seq) &&
          (checked.through === seq ||
            !possible.get({ since: checked.through, fullSpaces: JSON.stringify(readable.fullSpaces), sharedSpaces: JSON.stringify(readable.sharedSpaces) }));
        revision = valid ? savedRevision : stamp(readable);
        if (revision !== savedRevision) throw restart();
        expires = expiry;
        after = { at, id };
      }
      const rows = read(readable, query.limit, after);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      const last = rows.at(-1);
      if (more) revision ??= stamp(readable);
      if (revision) {
        checkpoints.delete(key);
        if (checkpoints.size >= maxCheckpoints) checkpoints.delete(checkpoints.keys().next().value!);
        checkpoints.set(key, { revision, through: seq, access });
      }
      const cursor = more && last ? positions.issue(principal, incarnation, JSON.stringify([expires, revision, last.at, last.id])) : null;
      return { pages: rows.map(project), cursor };
    },
  };
}
