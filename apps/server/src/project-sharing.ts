import { randomUUID } from "node:crypto";
import { atLeast, t, type DatabaseProperty, type PageGroupShare, type PageRole, type PageShare } from "@nibloft/shared";
import { addView, arrangedLayout, completeDocument, inLayout, listedAt, placeSection, startDocument } from "@nibloft/shared/arrange-page";
import { layoutSections, resolveLayout, textTab } from "@nibloft/shared/page-arrangement";
import { MANY_PROJECTS, roleOnItems, type ItemsShared, type NewReaders, type SharedThrough } from "@nibloft/shared/project-sharing";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { and, eq, isNull, sql } from "drizzle-orm";
import { canShareProjects } from "./access-columns.js";
import { createDatabaseView } from "./database-mutations.js";
import { listProperties, toRow } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, groups, pageGroupPermissions, pagePermissions, pages, rowScopes, users } from "./db/schema.js";
import { groupFitsWorkspace, memberCounts } from "./groups.js";
import { isGuest } from "./guests.js";
import { notFound } from "./http.js";
import { numberedRow } from "./item-keys.js";
import { getPageMeta, type PageMeta } from "./pages.js";
import { accessColumnOf, databaseAccess, getChain, getPageRole, isTrashed, pageRolesForReaders, projectsOfRows, type ChainEntry } from "./permissions.js";
import { savePresentation } from "./presentations.js";
import { namesShown } from "./project-access.js";
import { requireDatabase, requireRow } from "./row-creation.js";
import { itemsGivenWith } from "./share-limits.js";
import { storedPresentation } from "./stored-presentation.js";
import { groupScopeForWorkspace } from "./team-workspaces.js";
import type { UserRow } from "./users.js";

/**
 * Sharing one project, as the share dialog tells of it: what comes along with a project, through which project somebody has an
 * item, and who sees an item from now on that was moved. Nothing here gives a right: that follows from the shares alone.
 */

// --- What comes along with a project ---

/** The relations of other databases that say what belongs to a project here, by their meaning. */
const projectColumns = (db: DbLike, projectsId: string) =>
  db
    .select({ id: databaseProperties.id, databaseId: databaseProperties.databaseId })
    .from(databaseProperties)
    .where(
      sql`${databaseProperties.type} = 'relation' AND json_extract(${databaseProperties.config}, '$.databaseId') = ${projectsId}
        AND EXISTS (SELECT 1 FROM json_each(${databaseProperties.config}, '$.meaning') WHERE value = 'tracker.project')`,
    )
    .all();

/** For who manages the sharing of a page: of each database whose items belong to it, whether they come along, and with what. */
export function itemsShared(db: DbLike, userId: string, page: PageMeta): ItemsShared[] {
  const projectsId = page.parentId;
  if (!canShareProjects() || page.kind !== "row" || page.template || !projectsId) return [];
  const following = itemsGivenWith(db, userId, page).flatMap(({ databaseId, propertyId, most }): ItemsShared[] => {
    const database = getPageMeta(db, databaseId);
    if (!database || isTrashed(getChain(db, databaseId)) || database.workspaceId !== page.workspaceId) return [];
    if (!most) return [{ follows: true, most }];
    const names = namesShown(db, userId, { id: propertyId, databaseId: projectsId }, databaseId, new Map([[page.id, most]]));
    const shown = showsItems(db, page, databaseId);
    return [
      {
        follows: true,
        most,
        database: { id: databaseId, title: database.title, propertyId, column: listProperties(db, databaseId).find(({ id }) => id === propertyId)?.name ?? "" },
        items: itemsIn(db, databaseId, propertyId, page.id),
        names,
        shown,
        ...(!shown && mayShowItems(db, userId, projectsId, databaseId) && { mayShow: true }),
      },
    ];
  });
  // A copy of a tracker, or one that nobody has switched it on for: said to whoever can open the items.
  const others = projectColumns(db, projectsId).flatMap(({ id, databaseId }): ItemsShared[] => {
    if (accessColumnOf(db, databaseId)) return [];
    const access = databaseAccess(db, userId, databaseId);
    if (access?.kind !== "whole" || access.page.workspaceId !== page.workspaceId) return [];
    const column = listProperties(db, databaseId).find((property) => property.id === id);
    const maySwitch = access.role === "full" && !!column && holdsOne(column) && getPageRole(db, userId, projectsId) === "full";
    return [
      { follows: false, database: { id: databaseId, title: access.page.title, propertyId: id, column: column?.name ?? "" }, ...(maySwitch && { maySwitch }) },
    ];
  });
  return [...following, ...others];
}

const itemsIn = (db: DbLike, databaseId: string, propertyId: string, projectId: string) => {
  const cell = `$."${propertyId}"`;
  return db
    .select({ count: sql<number>`count(*)` })
    .from(pages)
    .where(
      and(
        numberedRow(databaseId),
        isNull(pages.deletedAt),
        sql`json_array_length(${pages.props}, ${cell}) = 1 AND json_extract(${pages.props}, ${`${cell}[0]`}) = ${projectId}`,
      ),
    )
    .get()!.count;
};

// --- The items on the page of a project ---

/** The layout of a project's page, if somebody arranged one. */
function layoutOf(db: DbLike, projectId: string, properties: DatabaseProperty[], document: PresentationDocument | null) {
  const row = db.select().from(pages).where(eq(pages.id, projectId)).get();
  return (row && document && resolveLayout(document, properties, toRow(row, properties).values)) || undefined;
}

/** Whether its page has the items on it, in a section or in its text: who has only the project finds them nowhere else. */
function showsItems(db: DbLike, { id, parentId }: PageMeta, databaseId: string): boolean {
  const layout = layoutOf(db, id, listProperties(db, parentId!), storedPresentation(db, parentId!).document);
  if (layout && layoutSections(layout).some((section) => section.kind === "view" && "databaseId" in section && section.databaseId === databaseId)) return true;
  const text = db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, id)).get()?.json;
  return !!text && JSON.stringify(text).includes(`"pageId":"${databaseId}"`);
}

const mayShowItems = (db: DbLike, userId: string, projectsId: string, databaseId: string) =>
  atLeast(getPageRole(db, userId, projectsId), "editor") && atLeast(getPageRole(db, userId, databaseId), "viewer") && !getPageMeta(db, projectsId)?.locked;

/** Puts a table of its items on the page of a project, first in the tab with the text, and so on that of every project with the same layout. */
export function showItems(tx: DbLike, userId: string, projectId: string, databaseId: string) {
  if (!canShareProjects()) throw notFound();
  const { parentId: projectsId } = requireRow(tx, userId, getPageMeta(tx, projectId)?.parentId ?? "", projectId, "viewer").page;
  requireDatabase(tx, userId, projectsId!, "editor", { structure: true });
  const { page: database } = requireDatabase(tx, userId, databaseId, "viewer");
  const within = accessColumnOf(tx, databaseId);
  if (!within || listProperties(tx, databaseId).find(({ id }) => id === within)?.config.databaseId !== projectsId) throw notFound();
  // Somebody else put them there, or the same person twice.
  if (showsItems(tx, getPageMeta(tx, projectId)!, databaseId)) return;
  const properties = listProperties(tx, projectsId!);
  const stored = storedPresentation(tx, projectsId!);
  const start = completeDocument(stored.document ?? startDocument(properties, randomUUID), randomUUID);
  const layout = layoutOf(tx, projectId, properties, start) ?? arrangedLayout(start)!;
  const [id, viewId] = [randomUUID(), randomUUID()];
  createDatabaseView(tx, userId, databaseId, viewId, {
    name: database.title || t("common.untitled"),
    type: "table",
    owner: { pageId: projectsId!, blockId: id },
  });
  const place = { tab: textTab(layout).id, column: "main" } as const;
  const document = inLayout(start, layout.id, (alone) => {
    const [first] = listedAt(alone, place);
    return placeSection(addView(alone, place, { id, databaseId, viewId, within }), id, place, first?.id ?? null);
  });
  savePresentation(tx, userId, projectsId!, { baseVersion: stored.version, document });
}

/** Where somebody lands who used an invitation: the page they were invited to. Everything they have is there. */
export const invitedTo = (db: DbLike, { pageId }: { pageId: string | null }): { pageId?: string } =>
  pageId && canShareProjects() && getPageMeta(db, pageId) ? { pageId } : {};

// --- Many projects for one person ---

/** Of the people and groups a project is shared with, those with so many projects that sharing all of them is better. */
export function withManyProjects(db: DbLike, projectsId: string): { people: Set<string>; groups: Set<string> } {
  const many = (table: string, column: string) =>
    new Set(
      db
        .all<{ id: string }>(
          sql`SELECT g.${sql.raw(column)} AS id FROM ${sql.raw(table)} g JOIN pages p ON p.id = g.page_id
            WHERE p.parent_id = ${projectsId} AND p.kind = 'row' AND p.template = 0 AND p.deleted_at IS NULL
            GROUP BY 1 HAVING count(DISTINCT p.id) >= ${MANY_PROJECTS}`,
        )
        .map(({ id }) => id),
    );
  return { people: many("effective_page_permissions", "user_id"), groups: many("page_group_permissions", "group_id") };
}

// --- Through which project somebody has an item ---

/**
 * For the share dialog of an item, or of a page below one: who has it by its project. Only for a reader of the project, who is
 * told as much on the project itself. `others`: who manages the sharing of the item and can't open the projects is told that there
 * may be somebody, whatever project it is in, or none.
 */
export function sharedThrough(db: DbLike, user: UserRow, chain: ChainEntry[], role: PageRole): { through?: SharedThrough; others?: true } {
  if (!canShareProjects()) return {};
  const scope = scopeAbove(db, chain);
  const item = chain.find(({ kind }) => kind === "row");
  if (!item?.parentId) return {};
  const mine = scope && getPageRole(db, user.id, scope.project);
  if (!scope || !mine) {
    if (role !== "full" || !accessColumnOf(db, item.parentId)) return {};
    const projectsId = listProperties(db, item.parentId).find(({ id }) => id === accessColumnOf(db, item.parentId!))?.config.databaseId;
    // Not to somebody who was given the item alone: of its database they know nothing.
    return getPageRole(db, user.id, item.parentId) && projectsId && !getPageRole(db, user.id, projectsId) ? { others: true } : {};
  }
  const project = getPageMeta(db, scope.project)!;
  const shares = db
    .select({ userId: users.id, name: users.name, email: users.email, role: pagePermissions.role, userRole: users.role })
    .from(pagePermissions)
    .innerJoin(users, eq(users.id, pagePermissions.userId))
    .where(eq(pagePermissions.pageId, project.id))
    .orderBy(users.name, users.id)
    .all()
    .map(({ userRole, role, ...share }): Omit<PageShare, "inheritedFrom"> => ({ ...share, role: roleOnItems(role), guest: userRole === "guest" }));
  const scopeOfGroups = groupScopeForWorkspace(db, project.workspaceId);
  const given = db
    .select({ groupId: groups.id, name: groups.name, teamId: groups.teamId, role: pageGroupPermissions.role })
    .from(pageGroupPermissions)
    .innerJoin(groups, eq(groups.id, pageGroupPermissions.groupId))
    .where(eq(pageGroupPermissions.pageId, project.id))
    .orderBy(groups.name, groups.id)
    .all()
    // As on the project: a group that no longer counts in this space gives nothing.
    .filter((group) => groupFitsWorkspace(group, scopeOfGroups));
  const counts = memberCounts(
    db as Parameters<typeof memberCounts>[0],
    given.map(({ groupId }) => groupId),
  );
  const groupShares = given.map(({ role, teamId: _, ...group }): Omit<PageGroupShare, "inheritedFrom"> => ({
    ...group,
    role: roleOnItems(role),
    memberCount: counts.get(group.groupId) ?? 0,
  }));
  if (!shares.length && !groupShares.length) return {};
  return {
    through: {
      project: { id: project.id, title: project.title, mayShare: mine === "full" && !isGuest(user) },
      shares,
      // As on the project itself: a guest sees who else is there, not the groups of the team.
      groupShares: isGuest(user) ? [] : groupShares,
    },
  };
}

// --- Who sees it from now on ---

/** The project by which a page is read, as an item or below one. */
function scopeAbove(db: DbLike, chain: ChainEntry[]) {
  const rows = chain.flatMap(({ id, kind }) => (kind === "row" ? [id] : []));
  const scopes = projectsOfRows(db, rows);
  return rows.map((id) => scopes.get(id)).find((scope) => scope);
}

/**
 * Before a page is moved, or an item given another project: who of the people with that project can't read it yet. Undefined where
 * nobody is to be told of: the project isn't one that gives access, or is nothing the person can open. Only for editors of the
 * whole database, who may move it there without having the project themselves; what it answers they can read on the project.
 */
export function beforeEntering(db: DbLike, userId: string, pageId: string, databaseId: string, projectId: string | null | undefined) {
  if (!projectId || !atLeast(getPageRole(db, userId, databaseId), "editor")) return undefined;
  const project = getPageMeta(db, projectId);
  if (!project || !getPageRole(db, userId, projectId)) return undefined;
  const readers = db.all<{ id: string }>(sql`SELECT DISTINCT user_id AS id FROM effective_page_permissions WHERE page_id = ${projectId}`).map(({ id }) => id);
  if (!readers.length) return undefined;
  const now = pageRolesForReaders(db, readers, [pageId]);
  const without = readers.filter((id) => !now(id, pageId));
  /** Once it has moved. */
  return (): { readers?: NewReaders } => {
    const then = pageRolesForReaders(db, without, [pageId]);
    const people = without.filter((id) => then(id, pageId)).length;
    if (!people) return {};
    const since = db.select({ since: rowScopes.since }).from(rowScopes).where(eq(rowScopes.rowId, pageId)).get()?.since;
    return { readers: { project: project.title, people, ...(since && { earlier: true as const }) } };
  };
}

/** The same for an item whose cells are about to change. */
export function beforeItemMoves(db: DbLike, userId: string, databaseId: string, rowId: string, values: Record<string, unknown>) {
  const column = canShareProjects() ? accessColumnOf(db, databaseId) : null;
  const cell = column !== null && values[column];
  return Array.isArray(cell) && cell.length === 1 ? beforeEntering(db, userId, rowId, databaseId, cell[0] as string) : undefined;
}

/** The same for a page that is moved below another one, which may be an item, or below one: whoever has its project sees all of the page. */
export function beforePageMoves(db: DbLike, userId: string, pageId: string, parentId: string | null | undefined) {
  const scope = canShareProjects() && parentId ? scopeAbove(db, getChain(db, parentId)) : undefined;
  return scope && beforeEntering(db, userId, pageId, scope.databaseId, scope.project);
}
