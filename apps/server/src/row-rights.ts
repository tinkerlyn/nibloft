import { atLeast, t, type CellLimits, type CellValue, type DatabaseProperty, type PageRole } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import { InvalidDatabaseCell, listProperties, liveRowsNamed } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { getPageMeta, type PageMeta } from "./pages.js";
import { accessColumnOf, databaseAccess, getPageRole, partialDatabases, projectsToMakeIn, requirePageRole, type DatabaseAccess, type WholeAccess } from "./permissions.js";

/**
 * Writing with rights on some rows of a database: as an editor of a project, and not of the database its items are in. See
 * docs/TRACKER_CONTRACTS.md, "Writing with rights on a part".
 *
 * One rule settles every case: the choice of a new target is checked, the server's tidying up after it isn't. What can't be read
 * is refused in the words for what doesn't exist.
 *
 * Nothing here applies while `partialDatabases` is off: then a right to write is one on the whole database, or on the single row.
 */

/** Somebody who may make rows in a database, and give them their place in its order. */
export interface RowMaker {
  page: PageMeta;
  /** Null: anywhere, as an editor of the whole database. Else each row has to belong to one of these projects. */
  within: { access: DatabaseAccess; column: DatabaseProperty; projects: ReadonlySet<string> } | null;
}

/** "Not found" for whoever may make no row here. */
export function requireRowMaker(db: DbLike, userId: string, databaseId: string): RowMaker {
  if (partialDatabases.on) {
    const access = databaseAccess(db, userId, databaseId);
    const columnId = access && access.createIn !== "anywhere" && access.createIn.size ? accessColumnOf(db, databaseId) : null;
    const column = columnId && listProperties(db, databaseId).find(({ id }) => id === columnId);
    if (access && column) return { page: access.page, within: { access, column, projects: access.createIn as ReadonlySet<string> } };
  }
  const { page } = requirePageRole(db, userId, databaseId, "editor");
  if (page.kind !== "database") throw notFound();
  return { page, within: null };
}

/** Whether somebody may make rows in some projects of a database, and not anywhere in it. */
export const makesRowsInPart = (db: DbLike, userId: string, databaseId: string): boolean => {
  const createIn = partialDatabases.on ? databaseAccess(db, userId, databaseId)?.createIn : undefined;
  return !!createIn && createIn !== "anywhere" && createIn.size > 0;
};

/** Whether a row isn't somebody's to read any more. Not asked while the switch is off: an answer is then given again as it was. */
export const rowLeft = (db: DbLike, userId: string, rowId: string): boolean => partialDatabases.on && !getPageRole(db, userId, rowId, { includeTrashed: true });

/** The one project that these cells of a row name. Null: none, or several. */
export function projectIn(column: Pick<DatabaseProperty, "id">, values: Record<string, unknown> | null | undefined): string | null {
  const cell = values?.[column.id];
  return Array.isArray(cell) && cell.length === 1 && typeof cell[0] === "string" ? cell[0] : null;
}

/** A row that would be left without a project of theirs. */
export const needsProject = (column: Pick<DatabaseProperty, "id" | "name">, named = column) =>
  new InvalidDatabaseCell(column.id, "project_needed", t("error.projectNeeded", { name: named.name }));

/** Whether somebody may link any row of the related database: to edit it where the link shows on both sides, and else to read it. */
export const canWriteRelation = (db: DbLike, userId: string, prop: DatabaseProperty) => {
  const { databaseId, twinPropertyId } = prop.config;
  if (!databaseId) return false;
  try {
    return requirePageRole(db, userId, databaseId, twinPropertyId ? "editor" : "viewer").page.kind === "database";
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return false;
    throw err;
  }
};

export interface LinkRule {
  /** Whether they may link this row here. */
  links(rowId: string): boolean;
  /** `links` is true for every row there is. */
  all: boolean;
  /** The column can't be written at all, not even to take an entry out: only while rights on a part are switched off. */
  closed?: true;
  /** Whether they know of this row. */
  reads(rowId: string): boolean;
  /** Set where taking an entry out would leave a row without a project of theirs: the column that names it. */
  keeps?: { column: DatabaseProperty; side: "item" | "project" };
}

/**
 * Which rows somebody may link in the relation columns of a row (`rowId`; null: of a new one). They must be able to read each, and to edit
 * it where the link shows on it too, or says what belongs to what. The project of an item is one they may make items in. Ask it
 * once for each request.
 */
export function linkRules(db: DbLike, userId: string, databaseId: string, rowId: string | null) {
  const asked = new Map<string, DatabaseAccess | null>();
  const accessTo = (id: string) => {
    if (!asked.has(id)) asked.set(id, databaseAccess(db, userId, id));
    return asked.get(id)!;
  };
  const isEditor = (access: DatabaseAccess | null) => access?.kind === "whole" && atLeast(access.role, "editor");
  const mayMakeIn = (access: DatabaseAccess | null, project: string | null) =>
    !!access && project !== null && (access.createIn === "anywhere" || access.createIn.has(project));

  return (prop: DatabaseProperty): LinkRule => {
    if (!partialDatabases.on) {
      const open = canWriteRelation(db, userId, prop);
      return { links: () => open, all: open, reads: () => open, ...(!open && { closed: true }) };
    }
    const { databaseId: related, twinPropertyId: twin, role } = prop.config;
    const target = related ? accessTo(related) : null;
    if (!related || !target) return { links: () => false, all: false, reads: () => false };
    const reads = (id: string) => target.kind === "whole" || target.rows.has(id);
    const edits = (id: string) => isEditor(target) || atLeast(target.roleOf(id), "editor");
    if (prop.id === accessColumnOf(db, databaseId) && !isEditor(accessTo(databaseId))) {
      return { reads, links: (id) => reads(id) && mayMakeIn(accessTo(databaseId), id), all: false, keeps: { column: prop, side: "item" } };
    }
    if (twin && !isEditor(target) && twin === accessColumnOf(db, related)) {
      const column = listProperties(db, related).find(({ id }) => id === twin)!;
      return { reads, links: (id) => edits(id) && mayMakeIn(target, rowId), all: false, keeps: { column, side: "project" } };
    }
    return twin || role ? { reads, links: edits, all: isEditor(target) } : { reads, links: reads, all: target.kind === "whole" };
  };
}

export interface LinkEdit {
  /** The rows it links that weren't there, as far as the writer was told. */
  added: string[];
  /** Those they were told of that it takes out. */
  removed: string[];
  /** Whether the cell has an entry afterwards. */
  filled: boolean;
}

/** Refuses what somebody may not do to the relation cells of a row. `edit`: by column, what `values` do to its cell. */
export function checkLinks(
  db: DbLike,
  rules: (prop: DatabaseProperty) => LinkRule,
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  edit: (id: string) => LinkEdit | undefined,
) {
  for (const prop of properties) {
    if (prop.type !== "relation" || !(prop.id in values) || !prop.config.databaseId) continue;
    const rule = rules(prop);
    if (rule.closed) throw notFound();
    const change = edit(prop.id);
    if (change) checkLinkEdit(db, prop, rule, change);
  }
}

/** Of a row they can't read, in the words for one that doesn't exist. */
function checkLinkEdit(db: DbLike, prop: DatabaseProperty, rule: LinkRule, { added, removed, filled }: LinkEdit) {
  const { databaseId } = prop.config;
  if (!rule.all && added.some((id) => !rule.links(id))) {
    // Whether one of them doesn't exist comes first: the answer to a hidden one is the same whatever else is named.
    const readable = added.filter(rule.reads);
    const live = databaseId ? db.select({ id: pages.id }).from(pages).where(liveRowsNamed(databaseId, readable)).all() : [];
    if (live.length < new Set(added).size) throw new InvalidDatabaseCell(prop.id, "unknown_row", t("error.unknownRow", { name: prop.name }));
    throw new InvalidDatabaseCell(prop.id, "link_needs_editor", t("error.linkNeedsEditor", { name: prop.name }));
  }
  if (rule.keeps && removed.length && (rule.keeps.side === "project" || !filled)) throw needsProject(prop, rule.keeps.column);
}

/** The ids among what was sent for a cell. Anything else in it is refused with the value (`validateValues`). */
export const idsSent = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/** Takes out of the cells of a copy the links that whoever copies may not make themselves. Returns the columns it changed. */
export function keepOwnLinks(db: DbLike, userId: string, databaseId: string, properties: DatabaseProperty[], values: Record<string, CellValue>) {
  const rules = linkRules(db, userId, databaseId, null);
  return properties.filter((prop) => {
    if (prop.type !== "relation" || !(prop.id in values)) return false;
    const rule = rules(prop);
    const [cell, kept] = [idsSent(values[prop.id]), idsSent(values[prop.id]).filter((id) => rule.links(id))];
    if (rule.all || (cell.length && kept.length === cell.length)) return false;
    if (kept.length) values[prop.id] = kept;
    else delete values[prop.id];
    return true;
  });
}

/**
 * What a template sets was chosen by whoever may change the database: it is written whether or not this person knows of it. Not
 * yet while rights on a part are switched off.
 */
export function keepPresetLinks(...copy: Parameters<typeof keepOwnLinks>) {
  if (!partialDatabases.on) keepOwnLinks(...copy);
}

/** Whether links can be added to a row and taken out: as its editor. Which ones, `linkRules` says. */
export const mayEditLinks = (db: DbLike, userId: string, databaseId: string, rowId: string) =>
  atLeast(getPageRole(db, userId, partialDatabases.on ? rowId : databaseId), "editor");

/**
 * Whether somebody may move a row whose dates follow another one's. Undefined: all of them, as an editor of the whole database.
 */
export function movableRows(db: DbLike, userId: string, databaseId: string): ((rowId: string) => boolean) | undefined {
  if (!partialDatabases.on || atLeast(getPageRole(db, userId, databaseId), "editor")) return undefined;
  const access = databaseAccess(db, userId, databaseId);
  return (rowId) => atLeast(access?.roleOf(rowId), "editor");
}

// --- Projects ---

/** Whether access to the items of another database follows the rows of this one. */
const givesAccess = (db: DbLike, databaseId: string) => !!db.get(sql`SELECT 1 FROM access_columns WHERE scope_database_id = ${databaseId} LIMIT 1`);

/** Whether somebody has a project, and no right on the database it is in: what everybody's items hang on isn't theirs to take away. */
const hasOnlyTheProject = (db: DbLike, userId: string, databaseId: string) =>
  givesAccess(db, databaseId) && !atLeast(getPageRole(db, userId, databaseId, { includeTrashed: true }), "editor");

/** What it takes to put a page in the trash: an editor of a row can, as with several at once. */
export const roleToTrash = (page: Pick<PageMeta, "kind"> | undefined): PageRole => (partialDatabases.on && page?.kind === "row" ? "editor" : "full");

/** The trash, and back out of it: of a project, for editors of the whole database it is in. */
export function assertLifecycleOfRow(db: DbLike, userId: string, page: Pick<PageMeta, "kind" | "parentId">) {
  if (page.kind === "row" && page.parentId && hasOnlyTheProject(db, userId, page.parentId))
    throw new HttpError(403, "needs_whole_database", t("error.projectTrash"));
}

/** Whether somebody may move this row to the trash, if that isn't what their role on it says. */
export function mayTrashRow(db: DbLike, userId: string, rowId: string, role: PageRole): { mayTrash?: boolean } {
  // Its database isn't in what they are sent of the page.
  const page = partialDatabases.on ? getPageMeta(db, rowId) : undefined;
  if (page?.kind !== "row" || !page.parentId) return {};
  const may = atLeast(role, "editor") && !hasOnlyTheProject(db, userId, page.parentId);
  return may === (role === "full") ? {} : { mayTrash: may };
}

const isKey = ({ config }: DatabaseProperty) => !!config.meaning?.includes("number.key");

/** What an editor of single rows can't do with their cells, among the columns they are sent: so that the app doesn't offer it. */
export function cellLimits(db: DbLike, userId: string, databaseId: string, properties: DatabaseProperty[]): { limits?: CellLimits } {
  if (!partialDatabases.on || atLeast(getPageRole(db, userId, databaseId), "editor")) return {};
  const scope = accessColumnOf(db, databaseId);
  const owns = givesAccess(db, databaseId);
  const fixed = owns ? properties.filter(isKey) : [];
  const kept = properties.filter(
    ({ id, config }) =>
      (scope && id === scope) || (owns && config.twinPropertyId && config.databaseId && accessColumnOf(db, config.databaseId) === config.twinPropertyId),
  );
  const ids = (list: DatabaseProperty[]) => list.map(({ id }) => id);
  const limits: CellLimits = { ...(fixed.length && { fixed: ids(fixed) }), ...(kept.length && { kept: ids(kept) }), ...(scope && { readers: true as const }) };
  return { limits };
}

/** What somebody may write beside their role on what they are sent: some rows of a database they may only read, or one row of it. */
export interface RowRights {
  createIn: string[];
  accessPropertyId?: string;
  /** The rows on which they have more than on the whole. */
  more?: ReadonlyMap<string, PageRole>;
  /** Another text when a share of theirs changes what they may write. */
  grants: string;
}

/** For the copy on a device, as the browser is told with the same rows. `row`: the copy is of this row alone. */
export function rowRightsOf(db: DbLike, userId: string, databaseId: string, whole: WholeAccess | null, row?: { role: PageRole }): RowRights | undefined {
  if (!partialDatabases.on) return undefined;
  const accessPropertyId = accessColumnOf(db, databaseId) ?? undefined;
  if (row) {
    if (!atLeast(row.role, "editor") || atLeast(getPageRole(db, userId, databaseId), "editor")) return undefined;
    const createIn = accessPropertyId ? [...projectsToMakeIn(db, userId, databaseId)] : [];
    return { createIn, ...(createIn.length && { accessPropertyId }), grants: createIn.join() };
  }
  if (!whole || !accessPropertyId || whole.createIn === "anywhere") return undefined;
  const createIn = [...whole.createIn];
  return { createIn, ...(createIn.length && { accessPropertyId }), more: whole.more, grants: whole.grants };
}

/** The key of a project is in the key of each of its items. */
export function assertProjectKeys(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  stored: Record<string, CellValue>,
  values: Record<string, CellValue>,
) {
  const key = properties.find((prop) => prop.id in values && isKey(prop) && (values[prop.id] ?? null) !== (stored[prop.id] ?? null));
  if (key && hasOnlyTheProject(db, userId, databaseId))
    throw new InvalidDatabaseCell(key.id, "needs_whole_database", t("error.projectKey", { name: key.name }));
}
