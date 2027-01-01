import { projectKeySchema } from "@nibloft/shared/row-keys";
import { holdsOne, rolesOf, type NumberBy } from "@nibloft/shared/property-meanings";
import { t, type CellValue, type DatabaseProperty, type DatabaseRow } from "@nibloft/shared";
import { and, eq, inArray, isNull, placeholder, sql } from "drizzle-orm";
import { InvalidDatabaseCell, listProperties, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, idCounters, itemKeys, pages } from "./db/schema.js";
import { getPageMeta } from "./pages.js";
import { databaseRoles, spaceOf } from "./property-meanings.js";
import { tidying } from "./row-changes.js";

/**
 * The numbers and keys of ID columns. `settleKeys` is the only place that gives them out, inside the transaction of every
 * write that can create a row or change its project: a write that is undone takes its numbers back with it, and two
 * writes never see the same counter. A number is never given out twice, even once its row is deleted for good: its key
 * stays in `item_keys`.
 *
 * A column counts all its rows together, or (`numberBy`) those of each project for themselves: WEB-1, WEB-2, APP-1. The
 * cell holds the number, `item_keys` the whole key.
 *
 * Nothing here checks access, except `addKeys`. A key tells that a row exists, so a lookup must check the page it points
 * to first.
 */

type Props = Record<string, CellValue>;
interface Row {
  id: string;
  props: Props;
  deletedAt: Date | null;
}
interface Key {
  key: string;
  number: number;
  projectId: string | null;
}

const idColumns = (db: DbLike, databaseId: string) =>
  db
    .select({ id: databaseProperties.id, config: databaseProperties.config })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.databaseId, databaseId), eq(databaseProperties.type, "unique_id")))
    .orderBy(databaseProperties.position)
    .all()
    .map(({ id, config }) => ({ id, config: config as DatabaseProperty["config"], numberBy: (config as DatabaseProperty["config"]).numberBy }));

const among = (ids: string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** Row templates aren't rows: they have no number. */
const isNumberedRow = and(eq(pages.kind, "row"), eq(pages.template, false));
export const numberedRow = (databaseId: string) => and(eq(pages.parentId, databaseId), isNumberedRow);

const isNumber = (value: unknown): value is number => typeof value === "number";
/** A number a counter can give, and go on after. */
const isKeyNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && value !== Number.MAX_SAFE_INTEGER;
/** The key of a column that counts all its rows together is the number alone; its prefix is only a way to show it. */
const isPlain = ({ key, number }: Key) => key === String(number);

/** The next number of a column (prefix "") or of a prefix in it: after every number it has given or found, whatever became of the rows. */
export function nextNumber(db: DbLike, databaseId: string, propertyId: string, prefix = ""): { next: number; projectId: string | null; stored: boolean } {
  const counter = db
    .select({ next: idCounters.next, projectId: idCounters.projectId })
    .from(idCounters)
    .where(and(eq(idCounters.propertyId, propertyId), eq(idCounters.prefix, prefix)))
    .get();
  if (counter) return { ...counter, next: prefix ? freeNumber(db, propertyId, prefix, counter.next) : counter.next, stored: true };
  let highest: number | null | undefined;
  if (prefix) {
    // "." comes right after "-".
    highest = db
      .select({ value: sql<number | null>`max(${itemKeys.number})` })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, propertyId), sql`${itemKeys.key} > ${`${prefix}-`} AND ${itemKeys.key} < ${`${prefix}.`}`))
      .get()?.value;
  } else {
    // A new column: after the numbers its rows hold already, those in the trash included.
    const path = `$."${propertyId}"`;
    highest = db
      .select({ value: sql<number | null>`max(json_extract(${pages.props}, ${path}))` })
      .from(pages)
      .where(
        and(
          numberedRow(databaseId),
          sql`json_type(${pages.props}, ${path}) = 'integer' AND json_extract(${pages.props}, ${path}) BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER - 1}`,
        ),
      )
      .get()?.value;
  }
  return { next: (highest ?? 0) + 1, projectId: null, stored: false };
}

/** A number from here on that no key has yet: old IDs can be ahead of a counter, where a tracker was made of a database that had some. */
function freeNumber(db: DbLike, propertyId: string, prefix: string, from: number): number {
  const has = db
    .select({ number: itemKeys.number })
    .from(itemKeys)
    .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, placeholder("key"))))
    .prepare();
  let number = from;
  while (has.get({ key: `${prefix}-${number}` })) number++;
  return number;
}

/** Counters only go up. */
export function raiseCounter(db: DbLike, propertyId: string, next: number, prefix = "", projectId: string | null = null) {
  db.insert(idCounters)
    .values({ propertyId, prefix, projectId, next })
    .onConflictDoUpdate({
      target: [idCounters.propertyId, idCounters.prefix],
      set: { next: sql`max(${idCounters.next}, excluded.next)`, projectId: sql`coalesce(excluded.project_id, ${idCounters.projectId})` },
    })
    .run();
}

/** The keys of a column's rows, with the statements that change them. */
function keysOf(db: DbLike, propertyId: string, rowIds?: string[]) {
  const held = new Map<string, Key>(
    db
      .select({ pageId: itemKeys.pageId, key: itemKeys.key, number: itemKeys.number, projectId: itemKeys.projectId })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, true), rowIds && sql`${itemKeys.pageId} IN ${among(rowIds)}`))
      .all()
      .map(({ pageId, ...key }) => [pageId!, key]),
  );
  /** Its former key stays reserved, and finds it. */
  const retire = (pageId: string) => {
    if (!held.has(pageId)) return;
    db.update(itemKeys)
      .set({ current: false })
      .where(and(eq(itemKeys.pageId, pageId), eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, true)))
      .run();
  };
  const show = (pageId: string, key: Key) => {
    retire(pageId);
    db.update(itemKeys)
      .set({ current: true })
      .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, key.key)))
      .run();
    held.set(pageId, key);
    return key;
  };
  // Refused by the table, should another row ever hold the key.
  const insert = db
    .insert(itemKeys)
    .values({ propertyId, key: placeholder("key"), number: placeholder("number"), projectId: placeholder("projectId"), pageId: placeholder("pageId") })
    .prepare();
  const give = (pageId: string, key: Key) => {
    retire(pageId);
    insert.run({ ...key, pageId });
    held.set(pageId, key);
    return key;
  };
  const former = db
    .select({ key: itemKeys.key, number: itemKeys.number, projectId: itemKeys.projectId })
    .from(itemKeys)
    .where(and(eq(itemKeys.pageId, placeholder("pageId")), eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, false)))
    .orderBy(sql`${itemKeys.number} DESC`)
    .prepare();
  return { held, show, give, former: (pageId: string): Key[] => former.all({ pageId }) };
}

type Put = (row: Row, number: number) => void;

/** One count for the whole column. */
function settleTogether(tx: DbLike, databaseId: string, propertyId: string, rows: Row[], rowIds: string[] | undefined, keepOnly: boolean, put: Put) {
  const keys = keysOf(tx, propertyId, rowIds);
  const counter = nextNumber(tx, databaseId, propertyId);
  let { next } = counter;
  // Numbers already there come first, so that none of them is given to another row.
  for (const { id, props } of rows) {
    const number = props[propertyId];
    if (!isKeyNumber(number)) continue;
    next = Math.max(next, number + 1);
    const own = keys.held.get(id);
    if (own && isPlain(own) && own.number === number) continue;
    // Kept as its key, unless another row has it or had it.
    const key = { key: String(number), number, projectId: null };
    const holder = tx
      .select({ pageId: itemKeys.pageId })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, key.key)))
      .get();
    if (!holder) keys.give(id, key);
    else if (holder.pageId === id) keys.show(id, key);
  }
  if (!keepOnly) {
    for (const row of rows) {
      // A row in the trash without a number gets one when it is restored.
      if (row.deletedAt || isNumber(row.props[propertyId])) continue;
      const own = keys.held.get(row.id);
      const earlier = own && isPlain(own) ? own : counter.stored ? keys.former(row.id).find(isPlain) : undefined;
      if (earlier && earlier !== own) keys.show(row.id, earlier);
      put(row, (earlier ?? keys.give(row.id, { key: String(next), number: next++, projectId: null })).number);
    }
  }
  if (!counter.stored || next > counter.next) raiseCounter(tx, propertyId, next);
}

/** How a column with `numberBy` counts now, or what keeps it from giving out keys. */
export type Numbering = { relation: DatabaseProperty; projectsIn: string; keyId: string; prefix?: string; paused?: undefined } | { paused: "relation" | "key" };

/** Read at each use: the columns and databases it needs can change or go at any time. */
export function numberingOf(db: DbLike, databaseId: string, numberBy: NumberBy): Numbering {
  const relation = listProperties(db, databaseId).find((p) => p.id === numberBy.relationPropertyId);
  const projectsIn = relation?.type === "relation" && holdsOne(relation) ? relation.config.databaseId : undefined;
  if (!relation || !projectsIn) return { paused: "relation" };
  const space = spaceOf(db)(projectsIn);
  if (!space || space !== getPageMeta(db, databaseId)?.workspaceId) return { paused: "relation" };
  if (databaseRoles(db, projectsIn).columns["number.key"]?.id !== numberBy.keyPropertyId) return { paused: "key" };
  return { relation, projectsIn, keyId: numberBy.keyPropertyId, prefix: numberBy.prefix };
}

/**
 * The other form in which `item_keys` can have the text of a key. A column that counts all its rows together has "12" there
 * and shows TASK-12; one that counts by project has TASK-12. A column that was switched has some of both.
 */
export function sameText({ numberBy, prefix }: DatabaseProperty["config"], key: string, number: number): string | undefined {
  const text = prefix && `${prefix.normalize("NFC").toUpperCase()}-${number}`;
  if (!text) return undefined;
  if (!numberBy) return text;
  return key === text ? String(number) : undefined;
}

/** The key a project's cell holds; none when it is empty or isn't one. */
export const projectKey = (value: unknown) => projectKeySchema.safeParse(value).data;

type ActiveNumbering = Extract<Numbering, { paused?: undefined }>;

/** The project a row's cells name. */
export const projectOf = (props: Props, { relation }: ActiveNumbering) => (props[relation.id] as string[] | null | undefined)?.[0] ?? null;

/** What projects give their rows as prefix now, by their ids; nothing for one without a key of its own. */
export function projectPrefixes(db: DbLike, propertyId: string, { projectsIn, keyId }: ActiveNumbering, ids: (string | null)[]) {
  const projects = new Map(
    db
      .select({ id: pages.id, key: sql<unknown>`json_extract(${pages.props}, ${`$."${keyId}"`})` })
      .from(pages)
      .where(and(sql`${pages.id} IN ${among([...new Set(ids.flatMap((id) => id ?? []))])}`, sql`+${pages.parentId} = ${projectsIn}`))
      .all()
      .map(({ id, key }) => [id, projectKey(key)]),
  );
  for (const [id, key] of projects) if (key && keyTaken(db, propertyId, projectsIn, keyId, key, id)) projects.set(id, undefined);
  return projects;
}

/** Each project for itself. A row keeps its last key when it has no project any more, and gets the old one back when it returns. */
function settleByProject(tx: DbLike, databaseId: string, propertyId: string, numbering: Numbering, rows: Row[], rowIds: string[] | undefined, put: Put) {
  // The keys stay as they are, and new rows get none.
  if (numbering.paused) return;
  const { prefix } = numbering;
  const projects = projectPrefixes(
    tx,
    propertyId,
    numbering,
    rows.map((row) => projectOf(row.props, numbering)),
  );
  const keys = keysOf(tx, propertyId, rowIds);
  const counters = new Map<string, { next: number; projectId: string | null }>();
  for (const row of rows) {
    // One in the trash gets its key when it is restored.
    if (row.deletedAt) continue;
    const projectId = projectOf(row.props, numbering);
    const by = projectId ? projects.get(projectId) : prefix;
    const had = keys.held.get(row.id);
    let key = had;
    if (by && (projectId || !key || isPlain(key))) {
      const fits = (k: Key) => k.projectId === projectId && k.key === `${by}-${k.number}`;
      if (!key || !fits(key)) {
        const earlier = keys.former(row.id).find(fits);
        if (earlier) key = keys.show(row.id, earlier);
        else {
          let counter = counters.get(by);
          if (!counter) counters.set(by, (counter = { next: nextNumber(tx, databaseId, propertyId, by).next, projectId }));
          const number = freeNumber(tx, propertyId, by, counter.next);
          counter.next = number + 1;
          key = keys.give(row.id, { key: `${by}-${number}`, number, projectId });
        }
      }
    }
    if (key && (row.props[propertyId] !== key.number || key !== had)) put(row, key.number);
  }
  for (const [prefix, { next, projectId }] of counters) raiseCounter(tx, propertyId, next, prefix, projectId);
}

/**
 * Gives a number to the rows of a database's ID columns that have none, in the order they were made. A row that had one
 * before (its column was a text for a while, an import wrote its cells again) gets it back; the others get the next of
 * the counter. Numbers that came with a row (an import, a copied database) are kept, and the counter goes on after them.
 * Where projects count for themselves, a row that changed its project gets a key of the new one. When a row written is
 * itself such a project, its key is checked, and the rows that were waiting for it get theirs.
 *
 * Call it in the transaction of the write. `rowIds`: only the rows written (all of them by default).
 */
export function settleKeys(tx: DbLike, databaseId: string, rowIds?: string[], options: { keepOnly?: boolean } = {}) {
  if (rowIds && !rowIds.length) return;
  const columns = idColumns(tx, databaseId);
  if (columns.length) settleRows(tx, databaseId, columns, rowIds, options.keepOnly ?? false);
  if (!options.keepOnly) settleProjects(tx, databaseId, rowIds);
}

function settleRows(tx: DbLike, databaseId: string, columns: ReturnType<typeof idColumns>, rowIds: string[] | undefined, keepOnly: boolean) {
  const rows: Row[] = tx
    .select({ id: pages.id, props: pages.props, deletedAt: pages.deletedAt })
    .from(pages)
    // `+` keeps SQLite off the index on the parent, with which it would read the whole database to find these few rows.
    .where(rowIds ? and(sql`${pages.id} IN ${among(rowIds)}`, sql`+${pages.parentId} = ${databaseId}`, isNumberedRow) : numberedRow(databaseId))
    .orderBy(pages.createdAt, pages.position, sql`${pages}.rowid`)
    .all()
    .map((row) => ({ ...row, props: (row.props ?? {}) as Props }));
  const written = new Map<string, Props>();
  for (const { id, numberBy } of columns) {
    const put: Put = (row, number) => {
      const { [id]: former, ...others } = row.props;
      // Another key with the same number changes what the row shows, and nothing in its cells. Open screens, devices and
      // the search index notice a change of the stored cells: it is made by writing them in another order.
      row.props = former === number && Object.keys(row.props)[0] !== id ? { [id]: number, ...others } : { ...others, [id]: number };
      written.set(row.id, row.props);
    };
    if (!numberBy) settleTogether(tx, databaseId, id, rows, rowIds, keepOnly, put);
    else if (!keepOnly) settleByProject(tx, databaseId, id, numberingOf(tx, databaseId, numberBy), rows, rowIds, put);
  }
  writeProps(tx, written);
}

function writeProps(tx: DbLike, written: Map<string, Props>) {
  if (!written.size) return;
  const write = tx
    .update(pages)
    .set({ props: sql`${placeholder("props")}` })
    .where(eq(pages.id, placeholder("id")))
    .prepare();
  for (const [id, props] of written) write.run({ id, props: JSON.stringify(props) });
}

// --- Projects ---

/** The column that holds the keys of a database's rows, if an ID column somewhere takes its prefixes from it. */
export function keyColumn(properties: DatabaseProperty[]): string | undefined {
  // The key is a text: the space and the related database of a column, which `rolesOf` asks for, say nothing about it.
  return rolesOf({ workspaceId: "", properties }, () => undefined).columns["number.key"]?.id;
}

/** The ID columns that take their prefixes from a column, in whichever database. */
export const numberedBy = (db: DbLike, keyPropertyId: string) =>
  db
    .select({ id: databaseProperties.id, databaseId: databaseProperties.databaseId, config: databaseProperties.config })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.type, "unique_id"), sql`json_extract(${databaseProperties.config}, '$.numberBy.keyPropertyId') = ${keyPropertyId}`))
    .all()
    .map(({ id, databaseId, config }) => ({ id, databaseId, numberBy: (config as DatabaseProperty["config"]).numberBy! }));

/** The prefix that the rows of a project have in their keys now. Rows in the trash get a new one, if need be, when they are restored. */
export function prefixInUse(tx: DbLike, projectId: string, columns: ReturnType<typeof numberedBy>): string | undefined {
  for (const { id, numberBy } of columns) {
    const used = tx
      .select({ key: itemKeys.key })
      .from(itemKeys)
      .innerJoin(pages, eq(pages.id, itemKeys.pageId))
      .where(
        and(
          eq(itemKeys.propertyId, id),
          eq(itemKeys.projectId, projectId),
          eq(itemKeys.current, true),
          isNull(pages.deletedAt),
          sql`json_extract(${pages.props}, ${`$."${numberBy.relationPropertyId}"[0]`}) = ${projectId}`,
        ),
      )
      .limit(1)
      .get();
    if (used) return used.key.replace(/-\d+$/, "");
  }
  return undefined;
}

/** Another project that counts with a key: two can only have the same one after an import, and the second gives none. */
function keyTaken(tx: DbLike, propertyId: string, projectsIn: string, keyId: string, key: string, projectId: string): boolean {
  const owner = tx
    .select({ projectId: idCounters.projectId })
    .from(idCounters)
    .where(and(eq(idCounters.propertyId, propertyId), eq(idCounters.prefix, key)))
    .get()?.projectId;
  if (!owner || owner === projectId) return false;
  const props = tx
    .select({ props: pages.props })
    .from(pages)
    .where(and(eq(pages.id, owner), eq(pages.parentId, projectsIn)))
    .get()?.props;
  return projectKey(props?.[keyId]) === key;
}

/** Whether another project has a key, one in the trash included (it can come back), or the rows without a project. */
const isTaken = (tx: DbLike, databaseId: string, keyId: string, columns: ReturnType<typeof numberedBy>, key: string, projectId: string) =>
  columns.some((column) => column.numberBy.prefix === key) ||
  !!tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(numberedRow(databaseId), sql`${pages.id} <> ${projectId}`, sql`upper(trim(json_extract(${pages.props}, ${`$."${keyId}"`}))) = ${key}`))
    .limit(1)
    .get();

/**
 * The keys of projects: one of a kind, in capitals, and the same as long as rows have it (changing it is a step of its
 * own). A project that gets its first key gives it to the rows it has.
 */
function settleProjects(tx: DbLike, databaseId: string, rowIds?: string[]) {
  const marked = tx
    .select({ id: databaseProperties.id })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.databaseId, databaseId), sql`json_type(${databaseProperties.config}, '$.meaning') IS NOT NULL`))
    .limit(1)
    .get();
  const keyId = marked && keyColumn(listProperties(tx, databaseId));
  const columns = keyId ? numberedBy(tx, keyId) : [];
  if (!keyId || !columns.length) return;
  const projects = tx
    .select({ id: pages.id, props: pages.props })
    .from(pages)
    .where(rowIds ? and(sql`${pages.id} IN ${among(rowIds)}`, sql`+${pages.parentId} = ${databaseId}`, isNumberedRow) : numberedRow(databaseId))
    .orderBy(pages.createdAt, pages.position)
    .all();
  for (const { id, props } of projects) {
    const refuse = (code: string, message: string) => new InvalidDatabaseCell(keyId, code, message, id);
    const value = (props as Props | null)?.[keyId];
    const key = projectKey(value);
    if (rowIds) {
      const used = prefixInUse(tx, id, columns);
      if (used && used !== key) throw refuse("project_key_used", t("error.projectKeyUsed", { key: used }));
      if (!key && typeof value === "string" && value.trim()) throw refuse("project_key_format", t("error.projectKeyFormat"));
    }
    if (!key) continue;
    const waiting = columns.filter((column) => {
      const counter = nextNumber(tx, column.databaseId, column.id, key);
      return !counter.stored || counter.projectId !== id;
    });
    // Written together with its items, it counts already: they were given their keys first.
    const reserved = columns.some((column) => column.numberBy.prefix === key);
    if ((waiting.length || reserved) && isTaken(tx, databaseId, keyId, columns, key, id)) {
      if (rowIds) throw refuse("project_key_taken", t("error.projectKeyTaken", { key }));
      continue;
    }
    if (value !== key) writeProps(tx, new Map([[id, { ...(props as Props), [keyId]: key }]]));
    for (const column of waiting) {
      const numbering = numberingOf(tx, column.databaseId, column.numberBy);
      if (numbering.paused || numbering.projectsIn !== databaseId) continue;
      raiseCounter(tx, column.id, nextNumber(tx, column.databaseId, column.id, key).next, key, id);
      const rows = tx
        .select({ id: pages.id })
        .from(pages)
        .where(and(numberedRow(column.databaseId), sql`json_extract(${pages.props}, ${`$."${numbering.relation.id}"[0]`}) = ${id}`))
        .all();
      tidying("column", () =>
        settleKeys(
          tx,
          column.databaseId,
          rows.map((row) => row.id),
        ),
      );
    }
  }
}

/**
 * Takes out of the cells an import brings for a project a key it can't have, or that would change one in use. Without a
 * key in the import (a column added here) the project keeps its own.
 */
export function dropUnfitKeys(tx: DbLike, databaseId: string, rowId: string, values: Props): string[] {
  const keyId = keyColumn(listProperties(tx, databaseId));
  const columns = keyId ? numberedBy(tx, keyId) : [];
  if (!keyId || !columns.length) return [];
  const shown = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()?.props?.[keyId];
  const brought = values[keyId];
  if (brought === undefined) {
    if (shown !== undefined) values[keyId] = shown as CellValue;
    return [];
  }
  if (prefixInUse(tx, rowId, columns)) {
    if (projectKey(brought) === projectKey(shown)) return [];
    values[keyId] = shown as CellValue;
    return [keyId];
  }
  if (brought === null) return [];
  const key = projectKey(brought);
  if (key && !isTaken(tx, databaseId, keyId, columns, key, rowId)) return [];
  delete values[keyId];
  return [keyId];
}

// --- Reading ---

/** More rows than this are looked up together. */
const LOOKED_UP_ALONE = 500;

/**
 * Whether a key is the one of the row's present project, or of the rows without one. Such a key goes with the row to
 * whoever may read it; one left behind by a former project is only for some (`mayKnowFormerKey`).
 */
export function goesWithRow({ relationPropertyId, prefix }: NumberBy, values: DatabaseRow["values"], key: { key: string; projectId: string | null }): boolean {
  const project = (values[relationPropertyId] as string[] | null | undefined)?.[0] ?? null;
  return project ? project === key.projectId : !key.projectId && !!prefix && key.key.startsWith(`${prefix}-`);
}

/**
 * Who gets a key that a row left behind, beside its cells (`addKeys`) and as something to find it by (key-lookup.ts):
 * whoever reads the whole database, and whoever may read the project it names. Nobody reads a project that is gone, for
 * good or to the trash.
 */
export const mayKnowFormerKey = (canRead: Pick<CanRead, "page">, whole: boolean, projectId: string | null) =>
  whole || (!!projectId && canRead.page(projectId));

/**
 * Puts the keys of rows beside their cells (`DatabaseRow.keys`), for the columns whose projects count for themselves. The
 * key of a row's project goes with the row. One it kept from an earlier project names that project, and is only for some
 * (`mayKnowFormerKey`); a visitor never counts as reading the whole database, whatever a public link shows. With `canRead`
 * always false: the keys that go with their rows for everybody.
 *
 * Call it before relations are cut down to what the reader may read: it asks for the project in the cell.
 */
export function addKeys(db: DbLike, properties: DatabaseProperty[], rows: Pick<DatabaseRow, "id" | "values" | "keys">[], canRead: CanRead) {
  if (!rows.length) return;
  for (const { id, config } of properties) {
    if (!config.numberBy) continue;
    const found = db.all<{ pageId: string; key: string; projectId: string | null }>(
      rows.length > LOOKED_UP_ALONE
        ? sql`SELECT page_id AS pageId, key, project_id AS projectId FROM item_keys WHERE property_id = ${id} AND current = 1 AND key <> CAST(number AS TEXT)`
        : sql`SELECT page_id AS pageId, key, project_id AS projectId FROM item_keys INDEXED BY item_keys_current_idx
              WHERE page_id IN ${among(rows.map((row) => row.id))} AND property_id = ${id} AND current = 1 AND key <> CAST(number AS TEXT)`,
    );
    if (!found.length) continue;
    const keys = new Map(found.map((key) => [key.pageId, key]));
    const databaseId = db.select({ id: databaseProperties.databaseId }).from(databaseProperties).where(eq(databaseProperties.id, id)).get()!.id;
    // The one place that asks who reads.
    const whole = canRead.grants(databaseId) === true && !canRead.visitor;
    for (const row of rows) {
      const key = keys.get(row.id);
      // Without its number the cell is hidden (a public page), or not there yet.
      if (!key || row.values[id] == null) continue;
      if (goesWithRow(config.numberBy, row.values, key) || mayKnowFormerKey(canRead, whole, key.projectId)) (row.keys ??= {})[id] = key.key;
    }
  }
}

/**
 * The keys that rows had before (WEB-1 of an item that is APP-3 now), for a copy that finds rows by them without the
 * server: those by which `findByKey` finds the row for this reader (`mayKnowFormerKey`). What a column showed before it counted by
 * project is found by the server alone for somebody with a part of the database. Only for the columns given: whoever isn't sent a
 * column isn't told its keys. Nobody is shown them as the row's own.
 */
export function formerKeys(db: DbLike, databaseId: string, columns: DatabaseProperty[], rowIds: string[], canRead: CanRead): Map<string, string[]> {
  const former = new Map<string, string[]>();
  if (!rowIds.length) return former;
  let whole: boolean | undefined;
  const alone = rowIds.length <= LOOKED_UP_ALONE;
  const wanted = new Set(rowIds);
  for (const { id, type } of columns) {
    if (type !== "unique_id") continue;
    const found = db.all<{ pageId: string; key: string; projectId: string | null }>(
      alone
        ? sql`SELECT page_id AS pageId, key, project_id AS projectId FROM item_keys INDEXED BY item_keys_page_idx
              WHERE page_id IN ${among(rowIds)} AND property_id = ${id} AND current = 0 AND instr(key, '-') ORDER BY key`
        : sql`SELECT page_id AS pageId, key, project_id AS projectId FROM item_keys
              WHERE property_id = ${id} AND current = 0 AND page_id IS NOT NULL AND instr(key, '-') ORDER BY key`,
    );
    for (const { pageId, key, projectId } of found) {
      if (!wanted.has(pageId)) continue;
      whole ??= canRead.grants(databaseId) === true && !canRead.visitor;
      if (!mayKnowFormerKey(canRead, whole, projectId)) continue;
      const keys = former.get(pageId);
      if (keys) keys.push(key);
      else former.set(pageId, [key]);
    }
  }
  return former;
}

/** The keys of a row in the columns that are sent; none rather than an empty list. */
export function onlyKeys(keys: DatabaseRow["keys"], columns: (id: string) => boolean): DatabaseRow["keys"] {
  const shown = Object.entries(keys ?? {}).filter(([id]) => columns(id));
  return shown.length ? Object.fromEntries(shown) : undefined;
}

// --- Imports, copies ---

/** A copied database keeps the keys of its rows, and counts on after them. Old keys stay with the original. */
export function copyKeys(tx: DbLike, propertyId: string, ids: ReadonlyMap<string, string>) {
  const copy = ids.get(propertyId)!;
  const keys = tx
    .select({ key: itemKeys.key, number: itemKeys.number, projectId: itemKeys.projectId, pageId: itemKeys.pageId })
    .from(itemKeys)
    .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, true), sql`${itemKeys.key} <> CAST(${itemKeys.number} AS TEXT)`))
    .all();
  const next = new Map<string, { next: number; projectId: string | null }>();
  for (const { key, number, projectId, pageId } of keys) {
    const page = ids.get(pageId!);
    if (!page) continue;
    const project = projectId && (ids.get(projectId) ?? projectId);
    tx.insert(itemKeys).values({ propertyId: copy, key, number, projectId: project, pageId: page }).run();
    const prefix = key.slice(0, -String(number).length - 1);
    const counter = next.get(prefix);
    next.set(prefix, { next: Math.max(counter?.next ?? 1, number + 1), projectId: counter?.projectId ?? project });
  }
  for (const [prefix, counter] of next) raiseCounter(tx, copy, counter.next, prefix, counter.projectId);
}

/**
 * Before an import writes rows one after another: the counter goes on after the highest number it brings, so that no
 * row gets a number another one is about to arrive with.
 */
export function reserveNumbers(tx: DbLike, databaseId: string, propertyId: string, highest: number) {
  raiseCounter(tx, propertyId, Math.max(nextNumber(tx, databaseId, propertyId).next, highest + 1));
}

/** The same where each project counts for itself, for the rows that have no key here yet. Only a prefix that counts already. */
export function reserveKeyNumbers(tx: DbLike, databaseId: string, propertyId: string, prefix: string, rows: { id: string; number: number }[]) {
  if (!nextNumber(tx, databaseId, propertyId, prefix).stored) return;
  const { held } = keysOf(
    tx,
    propertyId,
    rows.map((row) => row.id),
  );
  const highest = rows.reduce((most, { id, number }) => (held.has(id) ? most : Math.max(most, number)), 0);
  if (highest) raiseCounter(tx, propertyId, highest + 1, prefix);
}

/**
 * Takes out of a row's cells the numbers an import brings that another row has, or had: `settleKeys` then gives it one
 * of its own. A number the row shows already stays. Returns the columns concerned. Where each project counts for itself,
 * the row's key decides on the number: a key that is brought is a wish (`takeKey`, wished-keys.ts).
 */
export function dropTakenNumbers(tx: DbLike, databaseId: string, rowId: string, values: Props): string[] {
  const brought = idColumns(tx, databaseId).filter(({ id }) => isNumber(values[id]));
  for (const { id, numberBy } of brought) if (numberBy) delete values[id];
  const columns = brought.filter(({ numberBy }) => !numberBy);
  if (!columns.length) return [];
  const shown = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()?.props ?? {};
  const taken = columns.flatMap(({ id, config }) => {
    if (shown[id] === values[id]) return [];
    const key = String(values[id]);
    const other = sameText(config, key, values[id] as number) ?? key;
    const holders = tx
      .select({ pageId: itemKeys.pageId })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, id), inArray(itemKeys.key, [key, other])))
      .all();
    return holders.some(({ pageId }) => pageId !== rowId) ? [id] : [];
  });
  for (const id of taken) delete values[id];
  return taken;
}

/** Empties a column in every row of a database, those in the trash and the row templates included. */
export function clearNumbers(tx: DbLike, databaseId: string, propertyId: string) {
  const path = `$."${propertyId}"`;
  tx.update(pages)
    .set({ props: sql`json_remove(${pages.props}, ${path})` })
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), sql`json_type(${pages.props}, ${path}) IS NOT NULL`))
    .run();
}

/** What a row made from another (a copy, a template) doesn't take over: its numbers, and the key of a project. */
export const isOwnToRow = (p: DatabaseProperty) => p.type === "unique_id" || !!p.config.meaning?.includes("number.key");

export function withoutNumbers(properties: DatabaseProperty[], props: Props): Props {
  const own = { ...props };
  for (const p of properties) if (isOwnToRow(p)) delete own[p.id];
  return own;
}
