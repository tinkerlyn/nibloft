import { eq, placeholder, sql, type SQL } from "drizzle-orm";
import { t, type RowPlace } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { catalogReorder } from "./mobile/catalog/reorder.js";

/*
 * The manual order of a database's rows: one for all its views. It is the rows' `position`, which has gaps: a row put
 * between two others gets a number between theirs, and nothing else is written. Only where there is no number left are
 * the rows around it spread out again, as few as will do.
 */

/** Between two rows that are spread out, and beyond the first and the last one. */
const GAP = 2 ** 24;
/** What spreading rows out has to leave between them: less, and the next moves to the same place would soon do it again. */
const ROOM = 2 ** 8;

/** The same for a row that is gone, one of another database, and one the person can't read. */
export const unknownPlace = () => new HttpError(400, "unknown_place", t("error.unknownPlace"));

interface Spot {
  id: string;
  position: number;
  created: number;
  rowid: number;
}
const spot = sql`id, position, created_at AS created, rowid`;
// Written as in mobile_database_delta_order_idx: SQLite doesn't use that index for a reworded condition.
const liveIn = (databaseId: string) => sql`parent_id = ${databaseId} AND kind = 'row' AND template = 0 AND deleted_at IS NULL AND position + 0 IS NOT NULL`;

/** Puts a live row right after or right before another one, or first. Who may do so is asked before (`checkPlace`). */
export function placeRow(tx: DbLike, databaseId: string, rowId: string, place: RowPlace) {
  const one = (condition: SQL) => tx.get<Spot | undefined>(sql`SELECT ${spot} FROM pages WHERE ${liveIn(databaseId)} AND ${condition} LIMIT 1`);
  const moved = one(sql`id = ${rowId}`);
  if (!moved) throw notFound();
  const target = "before" in place ? place.before : place.after;
  let lower: Spot | undefined;
  let upper: Spot | undefined;
  if (target === null) upper = one(sql`1 ORDER BY position, created_at, rowid`);
  else {
    const found = target === rowId ? undefined : one(sql`id = ${target}`);
    if (!found) throw unknownPlace();
    const here = sql`(${found.position}, ${found.created}, ${found.rowid})`;
    if ("before" in place) {
      upper = found;
      lower = one(sql`(position, created_at, rowid) < ${here} ORDER BY position DESC, created_at DESC, rowid DESC`);
    } else {
      lower = found;
      upper = one(sql`(position, created_at, rowid) > ${here} ORDER BY position, created_at, rowid`);
    }
  }
  // It is there already.
  if (lower?.id === rowId || upper?.id === rowId) return;

  const between = room(lower?.position, upper?.position, 1);
  const positions = between.step >= 1 ? new Map([[rowId, between.at(0)]]) : spread(tx, databaseId, moved, lower, upper);
  catalogReorder(tx, (batch) => {
    // Only the row that was moved gets a new proof of its place on devices, not those that made room for it.
    batch.run(sql`INSERT INTO mobile_database_row_reorder VALUES (1)`);
    // Prepared once: making room can write thousands of rows.
    const setPosition = batch
      .update(pages)
      .set({ position: sql`${placeholder("position")}` })
      .where(eq(pages.id, placeholder("id")))
      .prepare();
    for (const [id, position] of positions) setPosition.run({ id, position });
    batch.run(sql`DELETE FROM mobile_database_row_reorder WHERE id = 1`);
    batch.run(sql`
      INSERT INTO mobile_database_row_order_fields VALUES (${rowId}, 1)
      ON CONFLICT(row_id) DO UPDATE SET version = version + 1
    `);
  });
}

/** Numbers for `count` rows between two others (or beyond the first or the last one), evenly. `step` 0: there aren't as many. */
function room(lower: number | undefined, upper: number | undefined, count: number) {
  const step = lower === undefined || upper === undefined ? GAP : Math.floor((upper - lower) / (count + 1));
  const start = lower ?? (upper === undefined ? 0 : upper - GAP * (count + 1));
  return { step, at: (index: number) => start + step * (index + 1) };
}

/** New numbers for the row that was moved and as many rows around it as it takes to have room again. */
function spread(tx: DbLike, databaseId: string, moved: Spot, lower: Spot | undefined, upper: Spot | undefined) {
  // With those in the trash, so that they are where they were when they are restored.
  const rows = tx
    .all<Spot>(sql`SELECT ${spot} FROM pages WHERE parent_id = ${databaseId} AND kind = 'row' AND template = 0 ORDER BY position, created_at, rowid`)
    .filter(({ id }) => id !== moved.id);
  const at = lower ? rows.findIndex(({ id }) => id === lower.id) + 1 : rows.findIndex(({ id }) => id === upper!.id);
  rows.splice(at, 0, moved);
  for (let reach = 1; ; reach *= 2) {
    let first = Math.max(0, at - reach);
    let last = Math.min(rows.length - 1, at + reach);
    // Beyond the ends there is always room: then the rows on that side are enough.
    if (first === 0) last = at;
    else if (last === rows.length - 1) first = at;
    const { step, at: number } = room(rows[first - 1]?.position, rows[last + 1]?.position, last - first + 1);
    if (step >= ROOM) return new Map(rows.slice(first, last + 1).map(({ id }, index) => [id, number(index)]));
  }
}
