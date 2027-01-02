import { createHash } from "node:crypto";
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
import { getPageMeta, type PageMeta } from "./pages.js";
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
  return kept<[string], ChainEntry>(db, chainQuery).all(pageId);
}

const chainQuery = `
  WITH RECURSIVE chain(id, parent_id, workspace_id, kind, title, icon, deleted_at, template, depth) AS (
    SELECT id, parent_id, workspace_id, kind, title, icon, deleted_at, template, 0 FROM pages WHERE id = (SELECT ?)
    UNION ALL
    SELECT p.id, p.parent_id, p.workspace_id, p.kind, p.title, p.icon, p.deleted_at, p.template, chain.depth + 1
    FROM pages p JOIN chain ON p.id = chain.parent_id
    WHERE chain.depth < 1000
  )
  SELECT id, parent_id AS parentId, workspace_id AS workspaceId, kind, title, icon, deleted_at AS deletedAt, template
  FROM chain ORDER BY depth`;

const WORKSPACE_RANK: Record<WorkspaceRole, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

/** The better of two space roles. */
export function bestWorkspaceRole(a: WorkspaceRole | null, b: WorkspaceRole | null): WorkspaceRole | null {
  if (!a) return b;
  if (!b) return a;
  return WORKSPACE_RANK[a] >= WORKSPACE_RANK[b] ? a : b;
}

const workspaceRoleQuery = "SELECT role FROM effective_workspace_members WHERE workspace_id = (SELECT ?) AND user_id = (SELECT ?)";

export function getWorkspaceRole(db: DbLike, userId: string, workspaceId: string): WorkspaceRole | null {
  // A request made with a personal token only reaches the token's spaces, and only reads with a read-only one.
  if (!scopeAllows(workspaceId) || !pluginRequestAllowsWorkspace(db, workspaceId)) return null;
  // Given to the person, or to one of their groups: the best one counts.
  const rows = kept<[string, string], { role: WorkspaceRole }>(db, workspaceRoleQuery).all(workspaceId, userId);
  const role = rows.reduce<WorkspaceRole | null>((best, r) => bestWorkspaceRole(best, r.role), null);
  if (role && currentTokenScope()?.readOnly) return "viewer";
  return role;
}

/** The spaces a user is in, by themselves or through a group. */
export function memberWorkspaceIds(db: DbLike, userId: string): string[] {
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
export function kept<Params extends unknown[], Row>(db: DbLike, text: string) {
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

const sharedSpacesQuery = `
  SELECT DISTINCT p.workspace_id FROM effective_page_permissions s CROSS JOIN pages p ON p.id = s.page_id WHERE s.user_id = (SELECT ?)`;

/**
 * The spaces of the pages shared with somebody by themselves. A row they reach through its project is in the project's
 * space, so these are all the spaces they have something in beyond their own.
 */
export const sharedSpaces = (db: DbLike, userId: string) => kept<[string], string>(db, sharedSpacesQuery).pluck().all(userId) as string[];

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

/**
 * Whether somebody has this item by itself, with no role on its database. They are sent what belongs to the item. Its place
 * among the others is for whoever has the database.
 */
export const hasItemAlone = (db: DbLike, userId: string, { kind, parentId }: Pick<PageMeta, "kind" | "parentId">) =>
  kind === "row" && parentId !== null && getPageRole(db, userId, parentId, { includeTrashed: true }) === null;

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

/**
 * What somebody may do with a database and its rows (`databaseAccess`): with the whole of it, or with a part. Ask `kind`
 * first; what only one of them has can't be read before.
 */
export type DatabaseAccess = WholeAccess | PartAccess;

/** They have a role on the database itself, and with it every row, view and column. */
export interface WholeAccess {
  kind: "whole";
  page: PageMeta;
  /** On the database, and so on each of its rows. */
  role: PageRole;
  /** The rows on which they have more than `role`, and what. Usually none: the others give `role`. */
  more: ReadonlyMap<string, PageRole>;
  /** Where they may make a row: anywhere as an editor, else in these projects. */
  createIn: "anywhere" | ReadonlySet<string>;
  /** On a live row of this database, for lists. That of a single row comes from `getPageRole`. */
  roleOf(rowId: string): PageRole;
  /** Changes with the shares behind `more` and `createIn`, and not when a row comes or goes. */
  grants: string;
}

/** They have no role on the database: `rows` is all they get of it, and no other row may show in any way. */
export interface PartAccess {
  kind: "part";
  page: PageMeta;
  /** Every row they can read, with their role on it, row templates too. None at all in an empty project. */
  rows: ReadonlyMap<string, PageRole>;
  /** The live rows its access column can point to that are shared with them, and what each gives on the rows pointing there. */
  projects: ReadonlyMap<string, PageRole>;
  /** Whether they get the database itself: its title, columns and list of rows. One row shared on its own doesn't give that. */
  opens: boolean;
  /** The projects in which they may make a row. */
  createIn: ReadonlySet<string>;
  /** Of `rows`, those shared on their own: they stay readable in any project. */
  shared: ReadonlySet<string>;
  /** As above; null for a row they can't read. */
  roleOf(rowId: string): PageRole | null;
  /** Changes with the shares behind `projects` and `rows`, and not when a row comes or goes. */
  grants: string;
}

/** Rows of a database shared on their own, also those in the trash. */
const sharedRowsQuery = `
  SELECT DISTINCT p.id, g.role FROM effective_page_permissions g CROSS JOIN pages p
  WHERE g.user_id = (SELECT ?) AND p.id = g.page_id AND p.parent_id = (SELECT ?) AND p.kind = 'row'`;

/** The projects somebody has a share of, for the database whose access column points to them (as in `effective_page_access`). */
const sharedProjectsQuery = `
  SELECT DISTINCT p.id, g.role FROM effective_page_permissions g CROSS JOIN pages p CROSS JOIN access_columns a CROSS JOIN pages d
  WHERE g.user_id = (SELECT ?) AND p.id = g.page_id AND a.database_id = (SELECT ?) AND p.parent_id = a.scope_database_id
    AND p.kind = 'row' AND p.template = 0 AND d.id = a.database_id AND d.workspace_id = p.workspace_id`;

/** The databases that somebody may have projects in: those whose access column points to a database with a row they have a share of. */
const databasesOfProjectsQuery = `
  SELECT DISTINCT a.database_id FROM effective_page_permissions g CROSS JOIN pages p CROSS JOIN access_columns a
  WHERE g.user_id = (SELECT ?) AND p.id = g.page_id AND p.kind = 'row' AND a.scope_database_id = p.parent_id`;

/** More than they can open: ask `databaseAccess` of each. Always none while access to a part is switched off. */
export const databasesWithProjectsOf = (db: DbLike, userId: string) =>
  partialDatabases.on ? (kept<[string], string>(db, databasesOfProjectsQuery).pluck().all(userId) as string[]) : [];

/** The rows that point to one of these projects. From the projects to the rows: a database has many more rows. */
const rowsOfProjectsQuery = `
  SELECT s.row_id FROM json_each(?) j CROSS JOIN row_scopes s WHERE s.scope_row_id = j.value AND s.database_id = (SELECT ?)`;

const lesserRole = (a: PageRole, b: PageRole) => (atLeast(a, b) ? b : a);
const once = <T>(make: () => T) => {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
};

/**
 * What somebody may do with a database: the one question for every place that shows its rows, or facts about them. Null
 * means "not found": no role on it, no project and no row. Ask it once for each request and database, and never keep it
 * for later: it answers for this moment.
 *
 * `requireDatabase` asks for the whole database and stays closed to somebody with a part of it.
 */
export function databaseAccess(db: DbLike, userId: string, databaseId: string): DatabaseAccess | null {
  const chain = getChain(db, databaseId);
  const role = roleFromChain(db, userId, chain, databaseId);
  const isDatabase = () => chain[0]?.kind === "database" && !isTrashed(chain);
  if (role) {
    if (!isDatabase()) return null;
    // Costs queries, and most places only need the role on the whole.
    const beyond = once(() => partOf(db, userId, databaseId, role));
    return {
      kind: "whole",
      page: getPageMeta(db, databaseId)!,
      role,
      get more() {
        return beyond().rows;
      },
      get createIn() {
        return atLeast(role, "editor") ? "anywhere" : editable(beyond().projects);
      },
      roleOf: (rowId) => beyond().rows.get(rowId) ?? role,
      get grants() {
        return grantsOf(beyond());
      },
    };
  }
  if (!partialDatabases.on) return null;
  const { projects, rows, shares } = partOf(db, userId, databaseId, null);
  // Before looking whether there is such a database, so that the time of the answer doesn't tell a missing one from a hidden one.
  if ((!projects.size && !rows.size) || !isDatabase()) return null;
  return {
    kind: "part",
    page: getPageMeta(db, databaseId)!,
    rows,
    projects,
    opens: projects.size > 0,
    createIn: editable(projects),
    shared: new Set(shares.flatMap(([id]) => (rows.has(id) ? [id] : []))),
    roleOf: (rowId) => rows.get(rowId) ?? null,
    get grants() {
      return grantsOf({ projects, shares });
    },
  };
}

/** Whether somebody has a project whose items are in this database. */
export function hasProjectsIn(db: DbLike, userId: string, databaseId: string): boolean {
  if (!partialDatabases.on) return false;
  const given = sharedProjects(db, userId, databaseId);
  return given.size > 0 && projectsNow(given, userId, pageRolesForReaders(db, [userId], given.keys())).size > 0;
}

// The people as a list to look in: joined to it, SQLite would work out the shares of everybody first.
const projectsOfManyQuery = `
  SELECT DISTINCT g.user_id AS userId, p.id, p.workspace_id AS workspaceId FROM effective_page_permissions g CROSS JOIN pages p
  WHERE g.user_id IN (SELECT value FROM json_each(?)) AND p.id = g.page_id AND p.kind = 'row' AND p.template = 0 AND p.parent_id = (SELECT ?)`;

/**
 * Of these people, those with projects in a database of projects, and which: for live events, which ask for everybody
 * connected at once. Also those who can read the whole of it. `workspaceId`: that of the items, without which a project gives
 * nothing. `restored`: as if these pages weren't in the trash. Nobody while access to a part is switched off.
 */
export function projectReaders(db: DbLike, userIds: Iterable<string>, projectsId: string, workspaceId: string, restored?: ReadonlySet<string>) {
  const readers = new Map<string, Set<string>>();
  if (!partialDatabases.on) return readers;
  const given = kept<[string, string], { userId: string; id: string; workspaceId: string }>(db, projectsOfManyQuery)
    .all(JSON.stringify([...userIds]), projectsId)
    .filter((share) => share.workspaceId === workspaceId);
  if (!given.length) return readers;
  const chains = getPageChains(
    db,
    given.map(({ id }) => id),
  );
  if (restored) for (const [id, chain] of chains) chains.set(id, untrashed(chain, restored));
  const role = pageRolesFromChains(db, new Set(given.map(({ userId }) => userId)), chains);
  for (const { userId, id } of given) {
    if (!role(userId, id)) continue;
    let projects = readers.get(userId);
    if (!projects) readers.set(userId, (projects = new Set()));
    projects.add(id);
  }
  return readers;
}

/** A chain as it is without these pages being in the trash. */
export const untrashed = (chain: ChainEntry[], pageIds: ReadonlySet<string>) =>
  chain.map((page) => (pageIds.has(page.id) ? { ...page, deletedAt: null } : page));

const sharesOfManyQuery = `
  SELECT DISTINCT g.user_id AS userId, g.page_id AS id FROM effective_page_permissions g
  WHERE g.user_id IN (SELECT value FROM json_each(?)) AND g.page_id IN (SELECT value FROM json_each(?))`;

/** Which of these pages each of these people was given by itself, whatever has become of the page since. */
export function sharedAmong(db: DbLike, userIds: Iterable<string>, pageIds: Iterable<string>): Map<string, ReadonlySet<string>> {
  const shared = new Map<string, Set<string>>();
  for (const { userId, id } of kept<[string, string], { userId: string; id: string }>(db, sharesOfManyQuery).all(
    JSON.stringify([...userIds]),
    JSON.stringify([...pageIds]),
  )) {
    let ids = shared.get(userId);
    if (!ids) shared.set(userId, (ids = new Set()));
    ids.add(id);
  }
  return shared;
}

const scopesOfRowsQuery =
  "SELECT row_id AS id, database_id AS databaseId, scope_row_id AS project FROM row_scopes WHERE row_id IN (SELECT value FROM json_each(?))";
/** The projects by which these rows are read, of those that are read by one. */
export const projectsOfRows = (db: DbLike, rowIds: Iterable<string>) =>
  new Map(
    kept<[string], { id: string; databaseId: string; project: string }>(db, scopesOfRowsQuery)
      .all(JSON.stringify([...rowIds]))
      .map((row) => [row.id, row]),
  );

/** The databases with an access column, and the one its projects are in. */
export const databasesWithProjects = (db: DbLike) =>
  kept<[], { databaseId: string; projectsId: string }>(db, "SELECT database_id AS databaseId, scope_database_id AS projectsId FROM access_columns").all();

/** The databases that somebody opens a part of (`opens`), and in which projects they may make rows there. */
export function partsOf(db: DbLike, userId: string): Map<string, { createIn: ReadonlySet<string> }> {
  const parts = new Map<string, { createIn: ReadonlySet<string> }>();
  const chains = getPageChains(db, databasesWithProjectsOf(db, userId));
  const role = pageRolesFromChains(db, [userId], chains);
  for (const [id, chain] of chains) {
    if (isTrashed(chain) || role(userId, id) || !hasProjectsIn(db, userId, id)) continue;
    parts.set(id, { createIn: projectsToMakeIn(db, userId, id) });
  }
  return parts;
}

/** `createIn` alone of somebody who is no editor of the database, without looking at its rows. */
export const projectsToMakeIn = (db: DbLike, userId: string, databaseId: string): ReadonlySet<string> => {
  const given = sharedProjects(db, userId, databaseId);
  return given.size ? editable(projectsNow(given, userId, pageRolesForReaders(db, [userId], [...given.keys()]))) : new Set();
};

const editable = (projects: ReadonlyMap<string, PageRole>) => new Set([...projects].flatMap(([id, role]) => (atLeast(role, "editor") ? [id] : [])));

const grantsOf = ({ projects, shares }: Pick<Part, "projects" | "shares">) =>
  createHash("sha1")
    .update(JSON.stringify([[...projects].sort(), shares]))
    .digest("base64url");

interface Part {
  projects: ReadonlyMap<string, PageRole>;
  rows: ReadonlyMap<string, PageRole>;
  /** The rows shared on their own. */
  shares: [id: string, role: PageRole][];
}

type Share = { id: string; role: PageRole };

/** The projects somebody has a share of, with the most it gives. */
function sharedProjects(db: DbLike, userId: string, databaseId: string) {
  const given = new Map<string, PageRole>();
  for (const share of kept<[string, string], Share>(db, sharedProjectsQuery).all(userId, databaseId))
    given.set(share.id, maxRole(given.get(share.id) ?? null, share.role)!);
  return given;
}

const projectShareQuery = `SELECT role FROM effective_page_permissions WHERE user_id = (SELECT ?) AND page_id = (SELECT ?)`;
/**
 * What somebody may pass on of the items of a project by a share of it, whether or not access follows it (yet). Null: nothing.
 * Only by a share with full access: an editor of the project who gets that on all projects, from somebody who may not even have
 * the items, still has no more than an editor's share of these.
 */
export function givenByProject(db: DbLike, userId: string, projectId: string): PageRole | null {
  const roles = kept<[string, string], PageRole>(db, projectShareQuery).pluck().all(userId, projectId) as PageRole[];
  if (!roles.includes("full")) return null;
  return projectsNow(new Map([[projectId, "full"]]), userId, pageRolesForReaders(db, [userId], [projectId])).get(projectId) ?? null;
}

/** The items of a project get at most `editor`, and no more than the project itself gives. */
function projectsNow(given: ReadonlyMap<string, PageRole>, userId: string, roleOn: ReturnType<typeof pageRolesForReaders>) {
  const projects = new Map<string, PageRole>();
  for (const [id, share] of given) {
    const now = roleOn(userId, id);
    if (now) projects.set(id, lesserRole(lesserRole(share, "editor"), now));
  }
  return projects;
}

/** The projects and rows of a database that somebody has beyond a role on the whole of it. All go through the one check of a page's role. */
function partOf(db: DbLike, userId: string, databaseId: string, role: PageRole | null): Part {
  // Nothing is more than `full`, and a project gives at most `editor`.
  const direct = role === "full" ? [] : kept<[string, string], Share>(db, sharedRowsQuery).all(userId, databaseId);
  const given = atLeast(role, "editor") ? new Map<string, PageRole>() : sharedProjects(db, userId, databaseId);
  const pointing = kept<[string, string], string>(db, rowsOfProjectsQuery).pluck();
  const inProjects = given.size ? (pointing.all(JSON.stringify([...given.keys()]), databaseId) as string[]) : [];
  const ids = new Set([...direct.map(({ id }) => id), ...inProjects]);
  const roleOn = pageRolesForReaders(db, [userId], [...given.keys(), ...ids]);
  const projects = projectsNow(given, userId, roleOn);
  const rows = new Map<string, PageRole>();
  for (const id of ids) {
    const now = roleOn(userId, id);
    if (now && !atLeast(role, now)) rows.set(id, now);
  }
  return { projects, rows, shares: direct.map(({ id, role }): Part["shares"][number] => [id, role]).sort() };
}

/**
 * From when on somebody may see the past of a page (its versions, comments, activity), in milliseconds: 0 is everything,
 * null is nothing at all. Only a row they reach through its project has one that begins later: when it entered the first of
 * the projects that they may read and that it has been in without a gap since. For a subpage, that of the row above it.
 *
 * What it doesn't say is whether they may read the page: ask that first. The times are those of the server's clock when the
 * row moved, so a clock that was set back then can count a change made shortly before as one made after.
 */
export function historyStart(db: DbLike, userId: string, pageId: string): number | null {
  const chain = getChain(db, pageId);
  const workspaceId = chain[0]?.workspaceId;
  if (workspaceId === undefined) return null;
  if (getWorkspaceRole(db, userId, workspaceId)) return 0;
  const ids = JSON.stringify(chain.map(({ id }) => id));
  const above = new Map(chain.map((page) => [page.id, page]));
  // The shares that count for the page: as in roleFromChain.
  const localSharesOnly = chain.some((page) => page.workspaceId !== workspaceId) && requiresLocalPageShares(db, userId, workspaceId);
  const shares = kept<[string, string], { pageId: string; localOnly: number }>(db, sharesAboveQuery).all(userId, ids);
  if (shares.some(({ pageId, localOnly }) => above.get(pageId)!.workspaceId === workspaceId || (!localOnly && !localSharesOnly))) return 0;
  return kept<[string, string], number | null>(db, historyQuery).pluck().get(userId, ids) as number | null;
}

const sharesAboveQuery = `
  SELECT page_id AS pageId, local_only AS localOnly FROM effective_page_permissions
  WHERE user_id = (SELECT ?) AND page_id IN (SELECT value FROM json_each(?))`;

/** From the project a row is in, back through those it came from, as long as each is shared with the person. */
const historyQuery = `
  WITH RECURSIVE
    mine(id) AS MATERIALIZED (SELECT page_id FROM effective_page_permissions WHERE user_id = (SELECT ?)),
    run(row_id, since) AS (
      SELECT row_id, since FROM row_scopes WHERE row_id IN (SELECT value FROM json_each(?)) AND scope_row_id IN (SELECT id FROM mine)
      UNION ALL
      SELECT p.row_id, p.since FROM run JOIN row_scope_past p ON p.row_id = run.row_id AND p.until = run.since
      WHERE p.scope_row_id IN (SELECT id FROM mine))
  SELECT min(since) FROM run`;

/** `historyStart` of many pages for one person, each looked up once. */
export function historyStarts(db: DbLike, userId: string): (pageId: string) => number | null {
  const found = new Map<string, number | null>();
  return (pageId) => {
    let start = found.get(pageId);
    if (start === undefined) found.set(pageId, (start = historyStart(db, userId, pageId)));
    return start;
  };
}

/**
 * Whether somebody may know what the API tokens of others are called that wrote on a page: not on a row, or below one, of a
 * database that they don't have the whole of. A name can say who the others are.
 */
export function mayNameTokens(db: DbLike, userId: string, pageId: string): boolean {
  if (!partialDatabases.on) return true;
  const databases = getChain(db, pageId).filter(({ id, kind }) => kind === "database" && id !== pageId);
  const role = pageRolesForReaders(
    db,
    [userId],
    databases.map(({ id }) => id),
  );
  return databases.every(({ id }) => atLeast(role(userId, id), "viewer"));
}

/** Whether others have access to a page through one above it that somebody can't open, of which they'd learn nothing otherwise. */
export const sharedFromAbove = (chain: ChainEntry[], canRead: (id: string) => boolean) => partialDatabases.on && chain.some(({ id }) => !canRead(id));

/** The column by which a database's rows are read by those who have only a project of theirs. Null: it has none. */
export const accessColumnOf = (db: DbLike, databaseId: string) =>
  kept<[string], string>(db, "SELECT property_id FROM access_columns WHERE database_id = ?").pluck().get(databaseId) ?? null;

/** The databases whose rows are read by those of this one: it has the projects. */
export const databasesFollowing = (db: DbLike, projectsId: string) =>
  kept<[string], { databaseId: string; propertyId: string }>(
    db,
    "SELECT database_id AS databaseId, property_id AS propertyId FROM access_columns WHERE scope_database_id = ? ORDER BY database_id",
  ).all(projectsId);

const projectSharedQuery = `
  SELECT s.scope_row_id FROM row_scopes s WHERE s.row_id = @row AND s.scope_row_id IN (SELECT page_id FROM effective_page_permissions WHERE user_id = @user)
    AND NOT EXISTS (SELECT 1 FROM effective_page_permissions WHERE user_id = @user AND page_id = @row) ORDER BY 1 LIMIT 1`;
/** Of a row that somebody reads without its database: the project shared with them that it belongs to, or null if it is shared by itself. */
export const projectSharedWith = (db: DbLike, userId: string, rowId: string) =>
  (kept<{ row: string; user: string }[], string>(db, projectSharedQuery).pluck().get({ row: rowId, user: userId }) as string | undefined) ?? null;

/**
 * The line of the change record with which a row came to somebody whose past of it begins later (`historyStart` above 0): the
 * first since then that has the column which gives access. What else it changed says what the row was before, which isn't
 * theirs to know. A line before it can have the same moment.
 */
export function entranceOf(db: DbLike, rowId: string, databaseId: string, start: number): { line: number; column: string } | null {
  const column = start > 0 ? accessColumnOf(db, databaseId) : null;
  const line = column === null ? undefined : kept<[string, number, string], number>(db, entranceQuery).pluck().get(rowId, start, column);
  return column === null || line === undefined ? null : { line: line as number, column };
}
const entranceQuery = `
  SELECT id FROM row_changes WHERE row_id = ? AND at >= ? AND EXISTS (SELECT 1 FROM json_each(cells) WHERE key = ?) ORDER BY id LIMIT 1`;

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
