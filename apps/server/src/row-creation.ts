import { eq } from "drizzle-orm";
import {
  hasConditions,
  linkedRow,
  withStartingStatus,
  type CellValue,
  type DatabaseProperty,
  type KnownPageType,
  type PageRole,
  type RowPlace,
} from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { columnsAsSent, listProperties, listRowPages, optionValueById, syncTwin, validateValues } from "./databases.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { linkWrites } from "./link-writes.js";
import { assertUnlocked } from "./locks.js";
import { columnsToWrite } from "./narrowing.js";
import { assertChoosablePeople } from "./person-cells.js";
import { nextPosition } from "./pages.js";
import { requirePageRole } from "./permissions.js";
import { requirePluginRequestPage } from "./plugin-policy.js";
import { placeRow, unknownPlace } from "./row-order.js";
import { checkRoleLinks, shiftDependents } from "./subitems.js";
import { requireKeyWishes, wishKeys } from "./wished-keys.js";

export function requireDatabase(db: DbLike, userId: string, id: string, min: PageRole, opts: { structure?: boolean; includeTrashed?: boolean } = {}) {
  const access = requirePageRole(db, userId, id, min, opts);
  if (access.page.kind !== "database") throw notFound();
  // Columns, views and row templates of a locked database stay as they are (its rows can still be filled in).
  if (opts.structure) assertUnlocked(access.page);
  return access;
}

/** A column named by its id or, for API users, by its name (any case). */
export function findProperty(properties: DatabaseProperty[], key: string): DatabaseProperty | undefined {
  return properties.find((p) => p.id === key) ?? properties.find((p) => p.name.toLowerCase() === key.toLowerCase());
}

/**
 * Cell values keyed by column names and with option names, as scripts write them, turned into ids. `inRow`: the cells of the row
 * with these values. Several options may have the same name: the one offered for the row is meant.
 */
export function valuesByIds(
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  idsOnly = false,
  inRow: (values: Record<string, unknown>) => Record<string, unknown> = (values) => values,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  const later: [DatabaseProperty, unknown][] = [];
  for (const [key, value] of Object.entries(values)) {
    const prop = idsOnly ? properties.find((p) => p.id === key) : findProperty(properties, key);
    out[prop?.id ?? key] = prop ? optionValueById(prop, value) : value;
    if (prop && hasConditions(prop)) later.push([prop, value]);
  }
  for (const [prop, value] of later) out[prop.id] = optionValueById(prop, value, { properties, values: inRow(out) });
  return out;
}

/** Writing a relation needs edit access for a backlink and read access for a one-way link. */
export const canWriteRelation = (db: DbLike, userId: string, prop: DatabaseProperty) => {
  const { databaseId, twinPropertyId } = prop.config;
  if (!databaseId) return false;
  try {
    requireDatabase(db, userId, databaseId, twinPropertyId ? "editor" : "viewer");
    return true;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return false;
    throw err;
  }
};

export const checkRelationAccess = (db: DbLike, userId: string, properties: DatabaseProperty[], values: Record<string, unknown>) => {
  for (const p of properties) {
    if (p.type !== "relation" || !(p.id in values) || !p.config.databaseId) continue;
    if (!canWriteRelation(db, userId, p)) throw notFound();
  }
};

/** A copy can still be made when the caller can only write some of its links. */
export const inaccessibleRelations = (db: DbLike, userId: string, properties: DatabaseProperty[], values: Record<string, CellValue>) =>
  properties.filter((p) => p.type === "relation" && p.id in values && !canWriteRelation(db, userId, p));

/**
 * Relation cells of a new row added from a view filtered on them ("Course contains Biological psychology"): the rows
 * of the related database that the filters name, by id or by a text matching the title. Columns already given, texts that match no row or several,
 * databases the user can't link to, and two rows for a column that takes one are left out, so the row is still created.
 */
const linkedByView = (
  db: DbLike,
  { userId, id }: Pick<NewRow, "userId" | "id">,
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  links: Record<string, string[]>,
) => {
  const out: Record<string, string[]> = {};
  for (const [key, texts] of Object.entries(links)) {
    const prop = findProperty(properties, key);
    if (prop?.type !== "relation" || !prop.config.databaseId || prop.id in values || !texts.length) continue;
    if (!canWriteRelation(db, userId, prop)) continue;
    const candidates = listRowPages(db, prop.config.databaseId).filter((row) => row.id !== id);
    const ids = [...new Set(texts.map((text) => linkedRow(text, candidates)).filter((id): id is string => !!id))];
    if (ids.length && !(ids.length > 1 && holdsOne(prop))) out[prop.id] = ids;
  }
  return out;
};

/**
 * Whether somebody may put a row of this database beside another one: as an editor of the whole database, which the order
 * belongs to, and only beside a row they can read.
 */
export function checkPlace(db: DbLike, userId: string, databaseId: string, place: RowPlace) {
  requireDatabase(db, userId, databaseId, "editor");
  const target = "before" in place ? place.before : place.after;
  if (target === null) return;
  try {
    requireRow(db, userId, databaseId, target, "viewer");
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) throw unknownPlace();
    throw err;
  }
}

export interface NewRow {
  id: string;
  databaseId: string;
  userId: string;
  title?: string;
  icon?: string | null;
  values: Record<string, unknown>;
  links?: Record<string, string[]>;
  after?: string | null;
  pageType?: KnownPageType;
  /** Keys it is to have, by the id or name of the ID column: see wished-keys.ts. */
  keys?: Record<string, string | number>;
}

/** Shared validation for blank, typed and template-based rows. */
export function prepareRow(db: DbLike, input: NewRow) {
  const { page: database } = requireDatabase(db, input.userId, input.databaseId, "editor");
  if (input.keys) requireKeyWishes(db, input.userId, database.id);
  const properties = listProperties(db, database.id);
  // Names are looked up among the options this person is sent: no other is told from one that doesn't exist.
  const sent = columnsAsSent(db, input.userId, database.id);
  const idsOnly = input.pageType === "file";
  const links = input.links && linkedByView(db, input, properties, valuesByIds(sent, input.values, idsOnly), input.links);
  const valuesById = Object.assign(
    valuesByIds(sent, input.values, idsOnly, (values) => ({ ...links, ...values })),
    links,
  );
  checkRelationAccess(db, input.userId, properties, valuesById);
  // Before validateValues: an unknown account is refused exactly like one without access (no way to tell them apart).
  assertChoosablePeople(db, input.userId, database.id, properties, valuesById, null);
  const { values, title } = validateValues(db, properties, null, valuesById);
  checkRoleLinks(db, database.id, properties, input.id, values);
  return { database, properties, sent, values, title };
}

/** The row and all its effects belong to the caller's transaction. */
export function insertRow(tx: DbLike, input: NewRow, prepared = prepareRow(tx, input)) {
  const { database, properties, title } = prepared;
  // One of those they are sent: a row would tell them of any other.
  const values = withStartingStatus(prepared.sent, prepared.values);
  const page = tx
    .insert(pages)
    .values({
      id: input.id,
      kind: "row",
      workspaceId: database.workspaceId,
      parentId: database.id,
      title: title ?? input.title ?? "",
      icon: input.icon,
      props: values,
      position: nextPosition(tx, database.workspaceId, database.id),
      createdBy: input.userId,
      pageType: input.pageType === "document" ? null : input.pageType,
    })
    .returning()
    .get();
  finishRow(tx, input, properties, values);
  return page;
}

export function finishRow(tx: DbLike, input: NewRow, properties: DatabaseProperty[], values: Record<string, CellValue>) {
  // First of all: linking the row to its project can make the project number its rows.
  if (input.keys) wishKeys(tx, input.databaseId, properties, input.id, values, input.keys);
  for (const p of properties) {
    const targets = values[p.id];
    if (p.type === "relation" && Array.isArray(targets)) syncTwin(tx, p, input.id, [], targets as string[]);
  }
  if (input.after !== undefined) {
    checkPlace(tx, input.userId, input.databaseId, { after: input.after });
    placeRow(tx, input.databaseId, input.id, { after: input.after });
  }
  settleKeys(tx, input.databaseId, [input.id]);
}

export function requireRow(db: DbLike, userId: string, databaseId: string, rowId: string, min: PageRole, opts: { includeTrashed?: boolean } = {}) {
  const access = requirePageRole(db, userId, rowId, min, opts);
  if (access.page.kind !== "row" || access.page.parentId !== databaseId) throw notFound();
  requirePluginRequestPage(db, databaseId);
  return access;
}

export function prepareRowEdit(
  db: DbLike,
  userId: string,
  databaseId: string,
  rowId: string,
  input: { values: Record<string, unknown>; title?: string },
  idsOnly = false,
) {
  const properties = listProperties(db, databaseId);
  // As they stand now: nothing else is written between this and the write, which is in the same turn.
  const current = db.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get();
  const stored = (current?.props ?? null) as Record<string, CellValue> | null;
  const linksOf = (columns: DatabaseProperty[], given: Record<string, unknown>) => linkWrites(db, userId, columns, stored ?? {}, given);
  /** The row as the change leaves it. */
  const inRow = (given: Record<string, unknown>) => ({ ...stored, ...linksOf(properties, given).result() });
  const theirs = columnsToWrite(db, userId, databaseId, rowId, properties, () =>
    linksOf(properties, valuesByIds(properties, input.values, idsOnly, inRow)).result(),
  );
  // Names are looked up among the options this person is sent, also where they may read the whole database.
  const sent = theirs === properties ? columnsAsSent(db, userId, databaseId) : theirs;
  const byId = valuesByIds(sent, input.values, idsOnly, inRow);
  checkRelationAccess(db, userId, theirs, byId);
  const links = linksOf(theirs, byId);
  assertChoosablePeople(db, userId, databaseId, theirs, byId, stored);
  const { values, title } = validateValues(db, theirs, rowId, links.check());
  links.settle(values);
  checkRoleLinks(db, databaseId, properties, rowId, values);
  return { properties, values, title: title ?? input.title };
}

export function writeRowEdit(tx: DbLike, userId: string, databaseId: string, rowId: string, edit: ReturnType<typeof prepareRowEdit>) {
  const { properties, values, title } = edit;
  const current = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()!;
  const before = { ...(current.props ?? {}) } as Record<string, CellValue>;
  const props = { ...before };
  for (const [k, v] of Object.entries(values)) {
    if (v === null) delete props[k];
    else props[k] = v;
  }
  tx.update(pages)
    .set({
      props,
      updatedAt: new Date(),
      updatedBy: userId,
      ...(title !== undefined ? { title } : {}),
    })
    .where(eq(pages.id, rowId))
    .run();
  for (const p of properties) {
    if (p.type === "relation" && p.id in values) syncTwin(tx, p, rowId, (before[p.id] as string[] | null) ?? [], (props[p.id] as string[] | null) ?? []);
  }
  // Rows waiting on this one follow its dates, when the database asks for it.
  shiftDependents(tx, databaseId, properties, rowId, before, props);
  settleKeys(tx, databaseId, [rowId]);
}
