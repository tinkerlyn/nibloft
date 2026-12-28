import { and, eq, placeholder, sql } from "drizzle-orm";
import type { CellValue } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { databaseProperties, idCounters, itemKeys, pages } from "./db/schema.js";

/**
 * The numbers of ID columns. `settleKeys` is the only place that gives them out, inside the transaction of every write
 * that can create a row: a write that is undone takes its numbers back with it, and two writes never see the same
 * counter. A number is never given out twice, even once its row is deleted for good: its key stays in `item_keys`.
 *
 * Nothing here checks access. A key tells that a row exists, so a lookup must check the page it points to first.
 */

type Props = Record<string, CellValue>;

const idColumns = (db: DbLike, databaseId: string) =>
  db
    .select({ id: databaseProperties.id })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.databaseId, databaseId), eq(databaseProperties.type, "unique_id")))
    .orderBy(databaseProperties.position)
    .all()
    .map(({ id }) => id);

const among = (ids: string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** Row templates aren't rows: they have no number. */
const isNumberedRow = and(eq(pages.kind, "row"), eq(pages.template, false));
const numberedRow = (databaseId: string) => and(eq(pages.parentId, databaseId), isNumberedRow);

const isNumber = (value: unknown): value is number => typeof value === "number";
/** A number a counter can give, and go on after. */
const isKeyNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && value !== Number.MAX_SAFE_INTEGER;

function readCounter(db: DbLike, databaseId: string, propertyId: string): { next: number; stored: boolean } {
  const counter = db
    .select({ next: idCounters.next })
    .from(idCounters)
    .where(and(eq(idCounters.propertyId, propertyId), eq(idCounters.prefix, "")))
    .get();
  if (counter) return { next: counter.next, stored: true };
  // A new column: after the numbers its rows hold already, those in the trash included.
  const path = `$."${propertyId}"`;
  const highest = db
    .select({ value: sql<number | null>`max(json_extract(${pages.props}, ${path}))` })
    .from(pages)
    .where(
      and(
        numberedRow(databaseId),
        sql`json_type(${pages.props}, ${path}) = 'integer' AND json_extract(${pages.props}, ${path}) BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER - 1}`,
      ),
    )
    .get()?.value;
  return { next: (highest ?? 0) + 1, stored: false };
}

/** Counters only go up. */
function raiseCounter(db: DbLike, propertyId: string, next: number) {
  db.insert(idCounters)
    .values({ propertyId, next })
    .onConflictDoUpdate({ target: [idCounters.propertyId, idCounters.prefix], set: { next: sql`max(${idCounters.next}, excluded.next)` } })
    .run();
}

/** Keeps a number the row came with as its key, unless another row has it or had it. Its former key stays reserved. */
function holdKey(db: DbLike, propertyId: string, pageId: string, number: number) {
  const key = String(number);
  const where = and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, key));
  const holder = db.select({ pageId: itemKeys.pageId }).from(itemKeys).where(where).get();
  if (holder && holder.pageId !== pageId) return;
  db.update(itemKeys)
    .set({ current: false })
    .where(and(eq(itemKeys.pageId, pageId), eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, true)))
    .run();
  if (holder) db.update(itemKeys).set({ current: true }).where(where).run();
  else db.insert(itemKeys).values({ propertyId, key, number, pageId }).run();
}

/**
 * Gives a number to the rows of a database's ID columns that have none, in the order they were made. A row that had one
 * before (its column was a text for a while, an import wrote its cells again) gets it back; the others get the next of
 * the counter. Numbers that came with a row (an import, a copied database) are kept, and the counter goes on after them.
 *
 * Call it in the transaction of the write. `rowIds`: only the rows written (all of them by default).
 */
export function settleKeys(tx: DbLike, databaseId: string, rowIds?: string[], options: { keepOnly?: boolean } = {}) {
  if (rowIds && !rowIds.length) return;
  const columns = idColumns(tx, databaseId);
  if (!columns.length) return;
  const rows = tx
    .select({ id: pages.id, props: pages.props, deletedAt: pages.deletedAt })
    .from(pages)
    // `+` keeps SQLite off the index on the parent, with which it would read the whole database to find these few rows.
    .where(rowIds ? and(sql`${pages.id} IN ${among(rowIds)}`, sql`+${pages.parentId} = ${databaseId}`, isNumberedRow) : numberedRow(databaseId))
    .orderBy(pages.createdAt, pages.position, sql`${pages}.rowid`)
    .all()
    .map((row) => ({ ...row, props: (row.props ?? {}) as Props }));
  const written = new Map<string, Props>();
  for (const propertyId of columns) {
    const held = new Map(
      tx
        .select({ pageId: itemKeys.pageId, number: itemKeys.number })
        .from(itemKeys)
        .where(and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.current, true), rowIds && sql`${itemKeys.pageId} IN ${among(rowIds)}`))
        .all()
        .map(({ pageId, number }) => [pageId, number]),
    );
    const counter = readCounter(tx, databaseId, propertyId);
    let { next } = counter;
    // Numbers already there come first, so that none of them is given to another row.
    for (const { id, props } of rows) {
      const number = props[propertyId];
      if (!isKeyNumber(number)) continue;
      if (held.get(id) !== number) holdKey(tx, propertyId, id, number);
      next = Math.max(next, number + 1);
    }
    if (!options.keepOnly) {
      // Refused by the table, should another row ever hold the number.
      const give = tx
        .insert(itemKeys)
        .values({ propertyId, key: placeholder("key"), number: placeholder("number"), pageId: placeholder("pageId") })
        .prepare();
      for (const row of rows) {
        // A row in the trash without a number gets one when it is restored.
        if (row.deletedAt || isNumber(row.props[propertyId])) continue;
        let number = held.get(row.id);
        if (number === undefined) {
          number = next++;
          give.run({ key: String(number), number, pageId: row.id });
        }
        row.props = { ...row.props, [propertyId]: number };
        written.set(row.id, row.props);
      }
    }
    if (!counter.stored || next > counter.next) raiseCounter(tx, propertyId, next);
  }
  if (!written.size) return;
  const write = tx
    .update(pages)
    .set({ props: sql`${placeholder("props")}` })
    .where(eq(pages.id, placeholder("id")))
    .prepare();
  for (const [id, props] of written) write.run({ id, props: JSON.stringify(props) });
}

/**
 * Before an import writes rows one after another: the counter goes on after the highest number it brings, so that no
 * row gets a number another one is about to arrive with.
 */
export function reserveNumbers(tx: DbLike, databaseId: string, propertyId: string, highest: number) {
  raiseCounter(tx, propertyId, Math.max(readCounter(tx, databaseId, propertyId).next, highest + 1));
}

/**
 * Takes out of a row's cells the numbers an import brings that another row has, or had: `settleKeys` then gives it one
 * of its own. A number the row shows already stays. Returns the columns concerned.
 */
export function dropTakenNumbers(tx: DbLike, databaseId: string, rowId: string, values: Props): string[] {
  const columns = idColumns(tx, databaseId).filter((id) => isNumber(values[id]));
  if (!columns.length) return [];
  const shown = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()?.props ?? {};
  const taken = columns.filter((id) => {
    if (shown[id] === values[id]) return false;
    const holder = tx
      .select({ pageId: itemKeys.pageId })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, id), eq(itemKeys.key, String(values[id]))))
      .get();
    return !!holder && holder.pageId !== rowId;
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

/** A row made from another (a copy, a template) gets numbers of its own. */
export function withoutNumbers(properties: { id: string; type: string }[], props: Props): Props {
  const own = { ...props };
  for (const p of properties) if (p.type === "unique_id") delete own[p.id];
  return own;
}
