import { and, eq, isNull, placeholder, sql } from "drizzle-orm";
import { matchTitle, t, type CellValue, type DatabaseProperty, type KnownPageType, type PageRole } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { listProperties, listRowPages, optionValueById, syncTwin, validateValues } from "./databases.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { assertUnlocked } from "./locks.js";
import { assertChoosablePeople } from "./person-cells.js";
import { nextPosition } from "./pages.js";
import { catalogReorder } from "./mobile/catalog/reorder.js";
import { requirePageRole } from "./permissions.js";
import { requirePluginRequestPage } from "./plugin-policy.js";
import { checkRoleLinks, keepOneParent, shiftDependents } from "./subitems.js";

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

/** Cell values keyed by column names and with option names, as scripts write them, turned into ids. */
export function valuesByIds(properties: DatabaseProperty[], values: Record<string, unknown>, idsOnly = false): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(values)) {
    const prop = idsOnly ? properties.find((p) => p.id === key) : findProperty(properties, key);
    if (!prop) {
      out[key] = value;
      continue;
    }
    out[prop.id] = optionValueById(prop, value);
  }
  return out;
}

/** After a row's links were written: a row given as a sub-item leaves its previous parent. */
export function afterRoleLinks(
  tx: DbLike,
  databaseId: string,
  properties: DatabaseProperty[],
  rowId: string,
  values: Record<string, CellValue>,
  before: Record<string, CellValue> = {},
) {
  const children = properties.find((p) => p.type === "relation" && p.config.role === "children");
  if (!children || !(children.id in values)) return;
  const list = (v: CellValue | undefined) => (Array.isArray(v) ? (v as string[]) : []);
  keepOneParent(tx, databaseId, properties, rowId, list(before[children.id]), list(values[children.id]));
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
 * of the related database matching the filters' texts. Columns already given, texts that match no row or several, and
 * databases the user can't link to are left out, so the row is still created.
 */
const linkedByTitle = (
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
    const ids = [...new Set(texts.map((text) => matchTitle(text, candidates)).filter((id): id is string => !!id))];
    if (ids.length) out[prop.id] = ids;
  }
  return out;
};

/** Renumbers the rows of a database so that `rowId` comes right after `after` (null: first). */
export function placeRow(tx: DbLike, databaseId: string, rowId: string, after: string | null) {
  const rows = tx
    .select({ id: pages.id, position: pages.position, createdAt: pages.createdAt })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), eq(pages.template, false), isNull(pages.deletedAt)))
    .all()
    .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
  const moved = rows.find((r) => r.id === rowId);
  if (!moved) throw notFound();
  const others = rows.filter((r) => r.id !== rowId);
  const at = after === null ? 0 : others.findIndex((r) => r.id === after) + 1;
  if (after !== null && at === 0) throw new HttpError(400, "unknown_row", t("error.rowNotInDatabase"));
  others.splice(at, 0, moved);
  catalogReorder(tx, (batch) => {
    batch.run(sql`INSERT INTO mobile_database_row_reorder VALUES (1)`);
    const setPosition = batch
      .update(pages)
      .set({ position: sql`${placeholder("position")}` })
      .where(eq(pages.id, placeholder("id")))
      .prepare();
    others.forEach((r, i) => {
      if (r.position !== i) setPosition.run({ id: r.id, position: i });
    });
    batch.run(sql`DELETE FROM mobile_database_row_reorder WHERE id = 1`);
    if (rows.indexOf(moved) !== at) {
      batch.run(sql`
        INSERT INTO mobile_database_row_order_fields VALUES (${rowId}, 1)
        ON CONFLICT(row_id) DO UPDATE SET version = version + 1
      `);
    }
  });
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
}

/** Shared validation for blank, typed and template-based rows. */
export function prepareRow(db: DbLike, input: NewRow) {
  const { page: database } = requireDatabase(db, input.userId, input.databaseId, "editor");
  const properties = listProperties(db, database.id);
  const valuesById = valuesByIds(properties, input.values, input.pageType === "file");
  if (input.links) Object.assign(valuesById, linkedByTitle(db, input, properties, valuesById, input.links));
  checkRelationAccess(db, input.userId, properties, valuesById);
  // Before validateValues: an unknown account is refused exactly like one without access (no way to tell them apart).
  assertChoosablePeople(db, input.userId, database.id, properties, valuesById, null);
  const { values, title } = validateValues(db, properties, null, valuesById);
  checkRoleLinks(db, database.id, properties, input.id, values);
  return { database, properties, values, title };
}

/** The row and all its effects belong to the caller's transaction. */
export function insertRow(tx: DbLike, input: NewRow, prepared = prepareRow(tx, input)) {
  const { database, properties, values, title } = prepared;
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
  for (const p of properties) {
    const targets = values[p.id];
    if (p.type === "relation" && Array.isArray(targets)) syncTwin(tx, p, input.id, [], targets as string[]);
  }
  afterRoleLinks(tx, input.databaseId, properties, input.id, values);
  if (input.after !== undefined) placeRow(tx, input.databaseId, input.id, input.after);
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
  const byId = valuesByIds(properties, input.values, idsOnly);
  checkRelationAccess(db, userId, properties, byId);
  const current = db.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get();
  assertChoosablePeople(db, userId, databaseId, properties, byId, (current?.props ?? null) as Record<string, CellValue> | null);
  const { values, title } = validateValues(db, properties, rowId, byId);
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
  afterRoleLinks(tx, databaseId, properties, rowId, values, before);
  // Rows waiting on this one follow its dates, when the database asks for it.
  shiftDependents(tx, databaseId, properties, rowId, before, props);
  settleKeys(tx, databaseId, [rowId]);
}
