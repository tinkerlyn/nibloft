import type Database from "better-sqlite3";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  atLeast,
  documentPageReferenceIds,
  maxRole,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type PageKind,
  type PageRole,
  type PageTitleLookup,
  type ProseMirrorNode,
  type WorkspaceRole,
} from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { effectivePagePermissions, effectiveWorkspaceMembers, groupMembers, groups, pages } from "./db/schema.js";
import { notFound } from "./http.js";
import { getPageMeta } from "./pages.js";
import { currentTokenScope, scopeAllows } from "./api-tokens.js";
import { guestBarrier } from "./sharing-policy.js";
import { pluginRequestAllowsWorkspace } from "./plugin-policy.js";

/**
 * Single source of truth for who can see what. Every route that touches a page goes through here.
 *
 * Effective role on a page = the best of:
 *  - the user's role in the page's workspace (mapped to a page role), given to them or to one of their groups,
 *  - any share granted to the user or to one of their groups on the page or on one of its ancestors (shares are
 *    inherited),
 *  - when a row of a database, itself or an ancestor, points to another row through the access column of its database:
 *    any share of that other row itself, at most as an editor (see db/row-scopes.ts).
 * The last two are the view `effective_page_access`: whatever asks who can read or change a page reads that one, and never
 * `page_permissions` or `effective_page_permissions`, which are the shares alone (test/access-sources.test.ts).
 * A page in the trash (itself or through an ancestor) is invisible unless explicitly asked for.
 */

/**
 * Access to a part of a database: its rows that point to a row somebody has a share of. Off until every place that shows
 * rows, or facts about them, keeps to that part. While it is, no access column can be set (access-columns.ts), so nobody
 * has more than the shares they were given. Not a setting: only tests turn it on (`usePartialDatabases`).
 */
export const partialDatabases = { on: false };

export interface ChainEntry {
  id: string;
  parentId: string | null;
  workspaceId: string;
  kind: PageKind;
  title: string;
  icon: string | null;
  deletedAt: number | null;
  template: number;
}

/** The page followed by its ancestors, up to the root. Empty if the page does not exist. */
export function getChain(db: DbLike, pageId: string): ChainEntry[] {
  return db.all<ChainEntry>(sql`
    WITH RECURSIVE chain(id, parent_id, workspace_id, kind, title, icon, deleted_at, template, depth) AS (
      SELECT id, parent_id, workspace_id, kind, title, icon, deleted_at, template, 0 FROM pages WHERE id = ${pageId}
      UNION ALL
      SELECT p.id, p.parent_id, p.workspace_id, p.kind, p.title, p.icon, p.deleted_at, p.template, chain.depth + 1
      FROM pages p JOIN chain ON p.id = chain.parent_id
      WHERE chain.depth < 1000
    )
    SELECT id, parent_id AS parentId, workspace_id AS workspaceId, kind, title, icon, deleted_at AS deletedAt, template
    FROM chain ORDER BY depth
  `);
}

const WORKSPACE_RANK: Record<WorkspaceRole, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

/** The better of two space roles. */
export function bestWorkspaceRole(a: WorkspaceRole | null, b: WorkspaceRole | null): WorkspaceRole | null {
  if (!a) return b;
  if (!b) return a;
  return WORKSPACE_RANK[a] >= WORKSPACE_RANK[b] ? a : b;
}

export function getWorkspaceRole(db: DbLike, userId: string, workspaceId: string): WorkspaceRole | null {
  // A request made with a personal token only reaches the token's spaces, and only reads with a read-only one.
  if (!scopeAllows(workspaceId) || !pluginRequestAllowsWorkspace(db, workspaceId)) return null;
  // Given to the person, or to one of their groups: the best one counts.
  const rows = db
    .select({ role: effectiveWorkspaceMembers.role })
    .from(effectiveWorkspaceMembers)
    .where(and(eq(effectiveWorkspaceMembers.workspaceId, workspaceId), eq(effectiveWorkspaceMembers.userId, userId)))
    .all();
  const role = rows.reduce<WorkspaceRole | null>((best, r) => bestWorkspaceRole(best, r.role), null);
  if (role && currentTokenScope()?.readOnly) return "viewer";
  return role;
}

/** The spaces a user is in, by themselves or through a group. */
export function memberWorkspaceIds(db: Db, userId: string): string[] {
  return db
    .selectDistinct({ id: effectiveWorkspaceMembers.workspaceId })
    .from(effectiveWorkspaceMembers)
    .where(eq(effectiveWorkspaceMembers.userId, userId))
    .all()
    .map((r) => r.id);
}

/** Direct grant seeds, including ones whose descendants may be readable in another workspace. */
export function pageGrantsOf(db: DbLike, userId: string) {
  const rows = db
    .selectDistinct({ id: effectivePagePermissions.pageId, workspaceId: pages.workspaceId, localOnly: effectivePagePermissions.localOnly })
    .from(effectivePagePermissions)
    .innerJoin(pages, eq(pages.id, effectivePagePermissions.pageId))
    .where(eq(effectivePagePermissions.userId, userId))
    .all();
  const byPage = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!byPage.has(row.id) || !row.localOnly) byPage.set(row.id, row);
  return [...byPage.values()];
}

/** Checks a target reached from a known workspace membership or page share. */
export function grantedPageWorkspaceReader(db: Db, userId: string, memberOf: ReadonlySet<string>) {
  const barrier = guestBarrier(db, [userId]);
  const revoked = revokedSpaces(db, [userId]).get(userId);
  const restricted = grantRestrictedSpaces(db);
  const inherits = (workspaceId: string, source: string, localOnly: boolean) =>
    workspaceId === source || (!localOnly && !restricted.has(workspaceId) && !revoked?.has(workspaceId));
  return {
    inherits,
    canRead: (workspaceId: string, source: string, localOnly = false) =>
      scopeAllows(workspaceId) &&
      pluginRequestAllowsWorkspace(db, workspaceId) &&
      (memberOf.has(workspaceId) || (inherits(workspaceId, source, localOnly) && !barrier.refused(userId, workspaceId))),
  };
}

/** The pages shared with a user, or with one of their groups (their subpages not listed). */
export function sharedPageIdsOf(db: Db, userId: string): string[] {
  const barrier = guestBarrier(db, [userId]);
  return pageGrantsOf(db, userId)
    .filter(({ workspaceId }) => !barrier.refused(userId, workspaceId))
    .map(({ id }) => id);
}

/** The groups a user is in. */
export function groupIdsOf(db: Db, userId: string): string[] {
  return db
    .select({ id: groupMembers.groupId })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(and(eq(groupMembers.userId, userId), isNull(groups.teamId)))
    .all()
    .map((r) => r.id);
}

const keptStatements = new WeakMap<Database.Database, Map<string, Database.Statement>>();

/**
 * A statement on `effective_page_access`, prepared once for each connection: that takes twenty times as long as the
 * answer, and rights are asked for every page anybody opens or changes. Compare a column with `(SELECT ?)`: with a
 * parameter beside it, SQLite would prepare the statement again for each value.
 */
function kept<Params extends unknown[], Row>(db: DbLike, text: string) {
  // The same connection for the database and for a transaction in it. Drizzle keeps it out of its types.
  const { client } = (db as unknown as { session: { client: Database.Database } }).session;
  let statements = keptStatements.get(client);
  if (!statements) keptStatements.set(client, (statements = new Map()));
  let statement = statements.get(text);
  if (!statement) statements.set(text, (statement = client.prepare(text)));
  return statement as Database.Statement<Params, Row>;
}

const accessQuery = `
  SELECT page_id AS pageId, role, local_only AS localOnly FROM effective_page_access
  WHERE user_id = (SELECT ?) AND page_id IN (SELECT value FROM json_each(?))`;

/** What somebody has on these pages other than by the space they are in. */
const accessOf = (db: DbLike, userId: string, pageIds: string[]) =>
  kept<[string, string], { pageId: string; role: PageRole; localOnly: number }>(db, accessQuery).all(userId, JSON.stringify(pageIds));

const accessOfManyQuery = `
  SELECT user_id AS userId, page_id AS id, role, local_only AS localOnly FROM effective_page_access
  WHERE user_id IN (SELECT value FROM json_each(?)) AND page_id IN (SELECT value FROM json_each(?))`;

const pagesOutsideQuery = `
  SELECT DISTINCT a.page_id FROM effective_page_access a JOIN pages p ON p.id = a.page_id
  WHERE a.user_id = (SELECT ?) AND p.workspace_id NOT IN (SELECT value FROM json_each(?))`;

/** The pages outside these spaces that somebody has something on, not those below them. They may be in the trash. */
export const pagesOutsideSpaces = (db: DbLike, userId: string, workspaceIds: string[]) =>
  kept<[string, string], string>(db, pagesOutsideQuery).pluck().all(userId, JSON.stringify(workspaceIds)) as string[];

/**
 * Of a page that does not exist, pass the id asked for: the same query then runs as for one that does, so that the time
 * of the answer doesn't tell a missing page from a hidden one.
 */
export function roleFromChain(db: DbLike, userId: string, chain: ChainEntry[], missingPageId?: string): PageRole | null {
  const shares = accessOf(db, userId, chain.length || missingPageId === undefined ? chain.map((c) => c.id) : [missingPageId]);
  // An empty workspace id can never grant access.
  const workspaceId = chain[0]?.workspaceId ?? "";
  if ((!chain.length && missingPageId === undefined) || !scopeAllows(workspaceId) || !pluginRequestAllowsWorkspace(db, workspaceId)) return null;
  const wsRole = getWorkspaceRole(db, userId, workspaceId);
  const localSharesOnly = chain.some((c) => c.workspaceId !== workspaceId) && requiresLocalPageShares(db, userId, workspaceId);
  let role: PageRole | null = wsRole ? WORKSPACE_ROLE_TO_PAGE_ROLE[wsRole] : null;
  const ownWorkspace = new Set(chain.filter((c) => c.workspaceId === workspaceId).map((c) => c.id));
  for (const s of shares) if (ownWorkspace.has(s.pageId) || (!s.localOnly && !localSharesOnly)) role = maxRole(role, s.role);
  if (!chain.length) return null;
  // Guests are never members: all they have comes from shares, which the owner of the space can turn off.
  if (role && !wsRole && guestBarrier(db, [userId]).refused(userId, workspaceId)) return null;
  if (role && currentTokenScope()?.readOnly) return "viewer";
  return role;
}

/** The spaces of teams that ended someone's access, or in which they wait for a place. */
function revokedSpaces(db: DbLike, userIds: Iterable<string>) {
  const result = new Map<string, Set<string>>();
  const ids = JSON.stringify([...userIds]);
  for (const { userId, workspaceId } of db.all<{ userId: string; workspaceId: string }>(sql`
    SELECT r.user_id AS userId, wo.workspace_id AS workspaceId
    FROM team_access_revocations r JOIN workspace_ownership wo ON wo.team_id = r.team_id
    WHERE r.user_id IN (SELECT value FROM json_each(${ids}))
    UNION
    SELECT tm.user_id, wo.workspace_id FROM team_members tm JOIN workspace_ownership wo ON wo.team_id = tm.team_id
    WHERE tm.user_id IN (SELECT value FROM json_each(${ids})) AND tm.waiting_id IS NOT NULL
  `)) {
    let spaces = result.get(userId);
    if (!spaces) result.set(userId, (spaces = new Set()));
    spaces.add(workspaceId);
  }
  return result;
}

function grantRestrictedSpaces(db: DbLike, ids?: ReadonlySet<string>) {
  return new Set(
    db
      .all<{ id: string }>(
        sql`
    SELECT workspace_id AS id FROM workspace_ownership WHERE team_grants_only = 1
    ${ids ? sql`AND workspace_id IN (SELECT value FROM json_each(${JSON.stringify([...ids])}))` : sql.empty()}
  `,
      )
      .map(({ id }) => id),
  );
}

export function requiresLocalPageShares(db: DbLike, userId: string, workspaceId: string): boolean {
  return !!db.get(sql`
    SELECT 1 FROM workspace_ownership wo
    LEFT JOIN team_access_revocations revoked ON revoked.team_id = wo.team_id AND revoked.user_id = ${userId}
    LEFT JOIN team_members member ON member.team_id = wo.team_id AND member.user_id = ${userId}
    WHERE wo.workspace_id = ${workspaceId} AND (wo.team_grants_only = 1 OR revoked.user_id IS NOT NULL OR member.waiting_id IS NOT NULL)
  `);
}

export function isTrashed(chain: ChainEntry[]): boolean {
  return chain.some((c) => c.deletedAt !== null);
}

export function getPageRole(db: DbLike, userId: string, pageId: string, opts: { includeTrashed?: boolean } = {}): PageRole | null {
  const chain = getChain(db, pageId);
  const role = roleFromChain(db, userId, chain, pageId);
  return !opts.includeTrashed && isTrashed(chain) ? null : role;
}

/** The usual page chains, with a single recursive query for the requested pages. */
export function getPageChains(db: DbLike, pageIds: Iterable<string>): Map<string, ChainEntry[]> {
  const ids = [...new Set(pageIds)];
  const chains = new Map<string, ChainEntry[]>();
  if (!ids.length) return chains;
  for (const { target, ...row } of db.all<ChainEntry & { target: string }>(sql`
    WITH RECURSIVE chain(target, id, parent_id, workspace_id, kind, title, icon, deleted_at, template, depth) AS (
      SELECT id, id, parent_id, workspace_id, kind, title, icon, deleted_at, template, 0 FROM pages
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      UNION ALL
      SELECT chain.target, p.id, p.parent_id, p.workspace_id, p.kind, p.title, p.icon, p.deleted_at, p.template, chain.depth + 1
      FROM chain JOIN pages p ON p.id = chain.parent_id
      WHERE chain.depth < 1000
    )
    SELECT target, id, parent_id AS parentId, workspace_id AS workspaceId, kind, title, icon, deleted_at AS deletedAt, template
    FROM chain ORDER BY depth
  `)) {
    let chain = chains.get(target);
    if (!chain) chains.set(target, (chain = []));
    chain.push(row);
  }
  return chains;
}

/** Resolve the same effective workspace and inherited roles as roleFromChain, for several readers. */
export function pageRolesFromChains(db: DbLike, userIds: Iterable<string>, chains: ReadonlyMap<string, ChainEntry[]>) {
  const readers = new Set(userIds);
  const ancestors = new Set<string>();
  const spaces = new Set<string>();
  const live = new Map<string, ChainEntry[]>();
  for (const [id, chain] of chains) {
    const page = chain[0];
    if (!page || !scopeAllows(page.workspaceId) || !pluginRequestAllowsWorkspace(db, page.workspaceId) || isTrashed(chain)) continue;
    live.set(id, chain);
    spaces.add(page.workspaceId);
    for (const ancestor of chain) ancestors.add(ancestor.id);
  }
  if (!readers.size || !live.size) return (_userId: string, _pageId: string): PageRole | null => null;

  const usersJson = JSON.stringify([...readers]);
  const workspaceRoles = new Map<string, Map<string, WorkspaceRole>>();
  for (const row of db.all<{ userId: string; id: string; role: WorkspaceRole }>(sql`
    SELECT user_id AS userId, workspace_id AS id, role FROM effective_workspace_members
    WHERE user_id IN (SELECT value FROM json_each(${usersJson}))
      AND workspace_id IN (SELECT value FROM json_each(${JSON.stringify([...spaces])}))
  `)) {
    let roles = workspaceRoles.get(row.userId);
    if (!roles) workspaceRoles.set(row.userId, (roles = new Map()));
    roles.set(row.id, bestWorkspaceRole(roles.get(row.id) ?? null, row.role)!);
  }
  const pageShares = new Map<string, Map<string, { local: PageRole | null; foreign: PageRole | null }>>();
  for (const row of kept<[string, string], { userId: string; id: string; role: PageRole; localOnly: number }>(db, accessOfManyQuery).all(
    usersJson,
    JSON.stringify([...ancestors]),
  )) {
    let shares = pageShares.get(row.userId);
    if (!shares) pageShares.set(row.userId, (shares = new Map()));
    const grant = shares.get(row.id) ?? { local: null, foreign: null };
    grant.local = maxRole(grant.local, row.role);
    if (!row.localOnly) grant.foreign = maxRole(grant.foreign, row.role);
    shares.set(row.id, grant);
  }
  const readOnly = currentTokenScope()?.readOnly;
  const barrier = guestBarrier(db, readers);
  const revoked = revokedSpaces(db, readers);
  const restricted = grantRestrictedSpaces(db, spaces);
  return (userId: string, id: string): PageRole | null => {
    const chain = live.get(id);
    if (!chain) return null;
    const workspaceId = chain[0]!.workspaceId;
    const space = workspaceRoles.get(userId)?.get(workspaceId);
    let role = space ? WORKSPACE_ROLE_TO_PAGE_ROLE[space] : null;
    const shares = pageShares.get(userId);
    const localSharesOnly = restricted.has(workspaceId) || revoked.get(userId)?.has(workspaceId);
    if (shares) {
      for (const ancestor of chain) {
        const grant = shares.get(ancestor.id);
        if (!grant) continue;
        if (ancestor.workspaceId === workspaceId) role = maxRole(role, grant.local);
        else if (!localSharesOnly) role = maxRole(role, grant.foreign);
      }
    }
    if (role && !space && barrier.refused(userId, workspaceId)) return null;
    return role && readOnly ? "viewer" : role;
  };
}

/** Batch form of getPageRole. Each chain and each set of effective grants is loaded once. */
export function pageRolesForReaders(db: DbLike, userIds: Iterable<string>, pageIds: Iterable<string>) {
  return pageRolesFromChains(db, userIds, getPageChains(db, pageIds));
}

export function pageReader(db: DbLike, userId: string, ids: Iterable<string>): (id: string) => boolean {
  const role = pageRolesForReaders(db, [userId], ids);
  return (id) => atLeast(role(userId, id), "viewer");
}

/** Live titles for a reader, with unreadable and missing targets omitted. */
export function readablePageTitles(db: DbLike, userId: string, ids: Iterable<string>): Map<string, string> {
  const chains = getPageChains(db, ids);
  const role = pageRolesFromChains(db, [userId], chains);
  const titles = new Map<string, string>();
  for (const [id, chain] of chains) if (atLeast(role(userId, id), "viewer")) titles.set(id, chain[0]!.title);
  return titles;
}

/** The titles of the pages these documents link to, for a reader: one lookup for all of them. */
export function documentPageTitles(db: DbLike, userId: string, documents: Iterable<ProseMirrorNode | null | undefined>): PageTitleLookup {
  const ids = new Set<string>();
  for (const document of documents) if (document) documentPageReferenceIds(document, ids);
  if (!ids.size) return () => undefined;
  const titles = readablePageTitles(db, userId, ids);
  return (id) => titles.get(id);
}

/**
 * Throws 404 (never 403, so existence is not leaked) unless the user has at least `min` on the page.
 * Returns the page row, its chain and the user's role.
 */
export function requirePageRole(db: DbLike, userId: string, pageId: string, min: PageRole, opts: { includeTrashed?: boolean } = {}) {
  const chain = getChain(db, pageId);
  const role = roleFromChain(db, userId, chain, pageId);
  if (!opts.includeTrashed && isTrashed(chain)) throw notFound();
  if (!atLeast(role, "viewer")) throw notFound();
  if (!atLeast(role, min)) throw notFound();
  const page = getPageMeta(db, pageId)!;
  return { page, chain, role: role! };
}

/** Same rule for workspaces: non-members get a 404. */
export function requireWorkspaceRole(db: DbLike, userId: string, workspaceId: string, allowed: readonly WorkspaceRole[]): WorkspaceRole {
  const role = getWorkspaceRole(db, userId, workspaceId);
  if (!role || !allowed.includes(role)) throw notFound();
  return role;
}

export const CAN_CREATE_ROOT_PAGES: readonly WorkspaceRole[] = ["owner", "editor"];
