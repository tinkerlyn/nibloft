import { atLeast, COMPUTED_TYPES, type DatabaseProperty, type DatabaseRow, type PageRole } from "@nibloft/shared";
import { namedInPart, narrowDatabase } from "@nibloft/shared/narrow-database";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { eq, sql } from "drizzle-orm";
import { canReadAs, collectPeople, enrichRows, keepReadableRelations, listProperties, readableColumns, toRow, withoutButtonSteps, withoutFormula, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages, users } from "./db/schema.js";
import { notFound } from "./http.js";
import { onlyKeys } from "./item-keys.js";
import { getPageRole, pageReader } from "./permissions.js";
import { storedPresentation } from "./stored-presentation.js";
import { knownUserIds } from "./users.js";

/** A row somebody may read, its cells as they are stored, and what they may do with it. */
export interface PartRow {
  values: DatabaseRow["values"];
  role: PageRole;
  /** The cells as a change would leave them: it may choose what is offered then. */
  next?: DatabaseRow["values"];
}

/**
 * The columns and the layout of a database for somebody who may read these rows and has no role on the database. Who has one
 * gets everything: ask `canRead.grants(databaseId) === true` first. What the settings and the layout name is asked about in
 * one batch. Not through `databaseAccess`, which has no answer for a single row while access to a part is switched off.
 * `opens`: of which databases the layout may show views, if not only those they read as a whole.
 */
export function narrowedTo(
  db: DbLike,
  userId: string,
  databaseId: string,
  rows: readonly PartRow[],
  given: { canRead?: CanRead; properties?: DatabaseProperty[]; document?: PresentationDocument | null; opens?: (databaseId: string) => boolean } = {},
) {
  const { canRead = canReadAs(db, userId), properties = listProperties(db, databaseId), document = storedPresentation(db, databaseId).document } = given;
  const named = namedInPart({ properties, document });
  const readable = pageReader(db, userId, [...named.rows, ...named.databases]);
  // Null: they know everybody.
  const known = named.people.size ? knownTo(db, userId) : null;
  const seen = rows.map(({ values }) => ({ values: { ...values } }));
  keepReadableRelations(db, properties, seen, canRead);
  const part = narrowDatabase(
    {
      properties,
      document,
      rows: seen.map(({ values }) => values),
      choosing: rows.flatMap(({ role, values, next = values }) => (atLeast(role, "editor") ? [next] : [])),
    },
    { row: readable, person: (id) => !known || known.has(id), database: given.opens ?? readable, gone: (id) => canRead.knows(null, id, databaseId) },
  );
  return { ...part, properties: withoutButtonSteps(part.properties) };
}

/**
 * The columns with a value that somebody with a part of the database may still not be sent: those worked out, an ID column
 * among them, that the layout limits to some rows (`narrowDatabase`). Any other column that has a value is sent. Ask this
 * first: telling what somebody is sent of a row means reading all they have of the database.
 */
export function limitedColumns(db: DbLike, databaseId: string, properties: readonly Pick<DatabaseProperty, "id" | "type">[]): Set<string> {
  const conditions = storedPresentation(db, databaseId).document?.properties ?? {};
  return new Set(properties.filter(({ id, type }) => COMPUTED_TYPES.includes(type) && Object.hasOwn(conditions, id)).map(({ id }) => id));
}

/** The ID columns of a database whose keys not everybody gets who may read a row. They stay out of its text for the search. */
export const limitedKeys = (db: DbLike, databaseId: string, properties: readonly Pick<DatabaseProperty, "id" | "type">[]) =>
  limitedColumns(
    db,
    databaseId,
    properties.filter(({ type }) => type === "unique_id"),
  );

/** Has the text of all rows of a database for the search made again: which keys belong in it has changed. */
export function searchKeysAgain(db: DbLike, databaseId: string) {
  db.run(sql`INSERT OR IGNORE INTO search_stale (page_id) SELECT id FROM pages WHERE parent_id = ${databaseId} AND kind = 'row'`);
}

/** The same for one row, by its id. Whether they may read it is the caller's to check, who knows their role on it. */
export function narrowedToRow(db: DbLike, userId: string, databaseId: string, rowId: string, role: PageRole, given: Parameters<typeof narrowedTo>[4] = {}) {
  const properties = given.properties ?? listProperties(db, databaseId);
  const row = db.select().from(pages).where(eq(pages.id, rowId)).get();
  return narrowedTo(db, userId, databaseId, row ? [{ role, values: toRow(row, properties).values }] : [], { ...given, properties });
}

/**
 * The columns a change to a row is judged by: whoever has no role on the database chooses among what they are sent. An option
 * that isn't offered to them, or a column they don't get, is refused like one that doesn't exist. Somebody with a role on it
 * can write any option by its id.
 */
export function columnsToWrite(db: DbLike, userId: string, databaseId: string, rowId: string, properties: DatabaseProperty[], change: () => Record<string, unknown>) {
  if (atLeast(getPageRole(db, userId, databaseId), "viewer")) return properties;
  const row = db.select().from(pages).where(eq(pages.id, rowId)).get();
  if (!row) throw notFound();
  const { values } = toRow(row, properties);
  // Not checked yet: what isn't a value of its column offers nothing, and is refused afterwards.
  const next = { ...values, ...(change() as DatabaseRow["values"]) };
  return narrowedTo(db, userId, databaseId, [{ values, next, role: "editor" }], { properties }).properties;
}

/** The same for a row to be made with these cells, by somebody who has no role on the database. */
export const columnsForNewRow = (db: DbLike, userId: string, databaseId: string, properties: DatabaseProperty[], cells: Record<string, unknown>) =>
  narrowedTo(db, userId, databaseId, [{ values: {}, next: cells as DatabaseRow["values"], role: "editor" }], { properties }).properties;

/**
 * The columns of somebody with a part of the database, without the text of formulas, which may name a hidden option or project:
 * the server works them out.
 */
export const withoutFormulas = (properties: DatabaseProperty[]) => properties.map(withoutFormula);

/**
 * One row as somebody gets it who may read it, with the columns of its database, and the related rows and people in its
 * cells: for a read of its own, the answer to a change, and an export. `role`: theirs on the row.
 */
export function readRow(db: DbLike, userId: string, databaseId: string, rowId: string, role: PageRole, canRead = canReadAs(db, userId)) {
  const all = listProperties(db, databaseId);
  // Read on its own. listRowPages leaves out row templates.
  const stored = db.select().from(pages).where(eq(pages.id, rowId)).get();
  if (!stored) throw notFound();
  const row = toRow(stored, all);
  // Before relations are cut down to what they can read: which options are offered depends on all of them.
  const part = canRead.grants(databaseId) === true ? null : narrowedTo(db, userId, databaseId, [{ values: row.values, role }], { canRead, properties: all });
  const { related, rollupTargets } = enrichRows(db, all, [row], canRead);
  const properties = part ? namedTargets(all, part.properties, rollupTargets) : readableColumns(db, databaseId, all, canRead);
  // Worked out with all columns, whatever is sent of them.
  row.values = forColumns(properties, row.values);
  row.keys = keysFor(properties, row.keys);
  const targets = forColumns(properties, rollupTargets);
  return { properties: canRead.part(databaseId) ? withoutFormulas(properties) : properties, row, people: collectPeople(db, properties, [row], targets), related, rollupTargets: targets };
}

/**
 * The columns of a part as they are sent: a rollup over rows of the same database doesn't name a column that was left out,
 * unless it comes with it as its target (`rollupTargets`). Which targets do is known once the rows are worked out.
 */
export function namedTargets(all: DatabaseProperty[], sent: DatabaseProperty[], rollupTargets: Record<string, DatabaseProperty | null>) {
  const kept = new Set(sent.map(({ id }) => id));
  const leftOut = new Set(all.flatMap(({ id }) => (kept.has(id) ? [] : [id])));
  return sent.map((property) => {
    const { targetPropertyId, ...config } = property.config;
    return targetPropertyId && leftOut.has(targetPropertyId) && !rollupTargets[property.id] ? { ...property, config } : property;
  });
}

/** The people this person knows. Null: everybody. */
export function knownTo(db: DbLike, userId: string) {
  const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get();
  return user ? knownUserIds(db, user) : new Set<string>();
}

/** The keys of a row, for these columns only. */
export function keysFor(properties: readonly DatabaseProperty[], keys: DatabaseRow["keys"]) {
  const sent = new Set(properties.map(({ id }) => id));
  return onlyKeys(keys, (id) => sent.has(id));
}

/** What is kept by column (cells, targets of rollups), for these columns only. */
export function forColumns<T>(properties: readonly DatabaseProperty[], byColumn: Record<string, T>): Record<string, T> {
  const sent = new Set(properties.map(({ id }) => id));
  return Object.fromEntries(Object.entries(byColumn).filter(([id]) => sent.has(id)));
}
