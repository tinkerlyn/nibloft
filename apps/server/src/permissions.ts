import { and, eq, inArray, sql } from "drizzle-orm";
import { atLeast, documentPageReferenceIds, maxRole, WORKSPACE_ROLE_TO_PAGE_ROLE, type PageKind, type PageRole, type ProseMirrorNode, type WorkspaceRole } from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { effectivePagePermissions, effectiveWorkspaceMembers, groupMembers } from "./db/schema.js";
import { notFound } from "./http.js";
import { getPageMeta } from "./pages.js";
import { currentTokenScope, scopeAllows } from "./api-tokens.js";

/**
 * Single source of truth for who can see what. Every route that touches a page goes through here.
 *
 * Effective role on a page = the best of:
 *  - the user's role in the page's workspace (mapped to a page role), given to them or to one of their groups,
 *  - any share granted to the user or to one of their groups on the page or on one of its ancestors (shares are
 *    inherited).
 * A page in the trash (itself or through an ancestor) is invisible unless explicitly asked for.
 */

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
  if (!scopeAllows(workspaceId)) return null;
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

/** The pages shared with a user, or with one of their groups (their subpages not listed). */
export function sharedPageIdsOf(db: Db, userId: string): string[] {
  return db
    .selectDistinct({ id: effectivePagePermissions.pageId })
    .from(effectivePagePermissions)
    .where(eq(effectivePagePermissions.userId, userId))
    .all()
    .map((r) => r.id);
}

/** The groups a user is in. */
export function groupIdsOf(db: Db, userId: string): string[] {
  return db
    .select({ id: groupMembers.groupId })
    .from(groupMembers)
    .where(eq(groupMembers.userId, userId))
    .all()
    .map((r) => r.id);
}

export function roleFromChain(db: DbLike, userId: string, chain: ChainEntry[], missingPageId?: string): PageRole | null {
  // Mobile probes run both grant queries even when the target is missing. An empty workspace id can never grant access.
  const workspaceId = chain[0]?.workspaceId ?? "";
  if ((!chain.length && missingPageId === undefined) || !scopeAllows(workspaceId)) return null;
  const wsRole = getWorkspaceRole(db, userId, workspaceId);
  const pageIds = chain.length ? chain.map((c) => c.id) : [missingPageId!];
  let role: PageRole | null = wsRole ? WORKSPACE_ROLE_TO_PAGE_ROLE[wsRole] : null;
  const shares = db
    .select({ role: effectivePagePermissions.role })
    .from(effectivePagePermissions)
    .where(and(eq(effectivePagePermissions.userId, userId), inArray(effectivePagePermissions.pageId, pageIds)))
    .all();
  for (const s of shares) role = maxRole(role, s.role);
  if (!chain.length) return null;
  if (role && currentTokenScope()?.readOnly) return "viewer";
  return role;
}

export function isTrashed(chain: ChainEntry[]): boolean {
  return chain.some((c) => c.deletedAt !== null);
}

export function getPageRole(db: DbLike, userId: string, pageId: string, opts: { includeTrashed?: boolean } = {}): PageRole | null {
  const chain = getChain(db, pageId);
  if (chain.length === 0) return null;
  if (!opts.includeTrashed && isTrashed(chain)) return null;
  return roleFromChain(db, userId, chain);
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
    if (!page || !scopeAllows(page.workspaceId) || isTrashed(chain)) continue;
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
  const pageShares = new Map<string, Map<string, PageRole>>();
  for (const row of db.all<{ userId: string; id: string; role: PageRole }>(sql`
    SELECT user_id AS userId, page_id AS id, role FROM effective_page_permissions
    WHERE user_id IN (SELECT value FROM json_each(${usersJson}))
      AND page_id IN (SELECT value FROM json_each(${JSON.stringify([...ancestors])}))
  `)) {
    let shares = pageShares.get(row.userId);
    if (!shares) pageShares.set(row.userId, (shares = new Map()));
    shares.set(row.id, maxRole(shares.get(row.id) ?? null, row.role)!);
  }
  const readOnly = currentTokenScope()?.readOnly;
  return (userId: string, id: string): PageRole | null => {
    const chain = live.get(id);
    if (!chain) return null;
    const space = workspaceRoles.get(userId)?.get(chain[0]!.workspaceId);
    let role = space ? WORKSPACE_ROLE_TO_PAGE_ROLE[space] : null;
    const shares = pageShares.get(userId);
    if (shares) for (const ancestor of chain) role = maxRole(role, shares.get(ancestor.id) ?? null);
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

export function documentPageReader(db: DbLike, userId: string, documents: Iterable<ProseMirrorNode | null | undefined>) {
  const ids = new Set<string>();
  for (const document of documents) if (document) documentPageReferenceIds(document, ids);
  return pageReader(db, userId, ids);
}

/**
 * Throws 404 (never 403, so existence is not leaked) unless the user has at least `min` on the page.
 * Returns the page row, its chain and the user's role.
 */
export function requirePageRole(db: DbLike, userId: string, pageId: string, min: PageRole, opts: { includeTrashed?: boolean } = {}) {
  const chain = getChain(db, pageId);
  if (chain.length === 0) throw notFound();
  if (!opts.includeTrashed && isTrashed(chain)) throw notFound();
  const role = roleFromChain(db, userId, chain);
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
