import { placeOf, type updateRowInput } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { z } from "zod";
import { rowSnapshot, type RowChange } from "./automations.js";
import { listsOfOwnedRows } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { assertUnlocked } from "./locks.js";
import { assertPageTypeUnspecified } from "./page-types.js";
import { recordChanges } from "./row-changes.js";
import { checkPlace, prepareRowEdit, requireRow, writeRowEdit } from "./row-creation.js";
import { placeRow } from "./row-order.js";

/**
 * A change to a row, whole: whether this person may change it, whether it is locked, whether the values may be there, then the
 * cells with the other side of their links, the keys and the dates that follow, and the change record, from which notices and
 * the other handlers of events hear of it. For one row (`PATCH …/rows/:rowId`) and for many at once (row-operations.ts).
 *
 * Two things are for whoever calls it, as they aren't a part of the write: telling the open tabs whose answer holds the change
 * already (`PreparedChange.aloneInAnswer`), and setting off the automations of the database with what `writeRowChange` returns.
 */
export interface RowTarget {
  userId: string;
  databaseId: string;
  rowId: string;
}
/** The cells, title and place somebody gives a row. */
export type RowChangeInput = Pick<z.output<typeof updateRowInput>, "values" | "title" | "after" | "before">;

/**
 * Checks a change as it stands at this moment, and writes nothing. Throws what the person is to be told: "not found" for what
 * they can't read as well as for what isn't there. `body`: the request as it came, for what its parsed form leaves out.
 */
export function prepareRowChange(db: DbLike, target: RowTarget, input: RowChangeInput, body?: unknown) {
  const { userId, databaseId, rowId } = target;
  const { page: row } = requireRow(db, userId, databaseId, rowId, "editor");
  assertPageTypeUnspecified(body);
  const asked = placeOf(input);
  const place = asked && checkPlace(db, userId, databaseId, rowId, asked);
  // Its place alone: nothing of the row itself changes.
  if (asked && !Object.keys(input.values).length && input.title === undefined) return { target, place, edit: null, aloneInAnswer: false };
  // A row locked on its own keeps its cells too.
  assertUnlocked(row);
  const edit = prepareRowEdit(db, userId, databaseId, rowId, input);
  // Through a relation, a rollup or formula of another row may read this cell (sub-items adding up in their parent).
  const has = (...types: string[]) => edit.properties.some((p) => types.includes(p.type));
  // A row given to this one can leave another row of this database.
  const lists = edit.properties.filter((p) => p.id in edit.values && p.config.databaseId !== databaseId);
  return {
    target,
    place,
    edit,
    /** Whether an answer that holds this row alone holds all that changes in the database. The order of the rows is not in it. */
    aloneInAnswer: !place && !(has("relation") && has("rollup", "formula")) && !listsOfOwnedRows(db, lists).length,
  };
}
export type PreparedChange = ReturnType<typeof prepareRowChange>;

/**
 * Writes what was prepared, in the same turn. Gives the change for the automations; null if there is none for them: the row only
 * has another place. `stays`: see `writeRowEdit`.
 */
export function writeRowChange(db: DbLike, { target, place, edit }: PreparedChange, change: ChangeContext, stays?: ReadonlySet<string>): RowChange | null {
  const { userId, databaseId, rowId } = target;
  if (!edit) {
    if (place) db.transaction((tx) => placeRow(tx, databaseId, rowId, place));
    return null;
  }
  const before = rowSnapshot(db, databaseId, rowId);
  recordChanges(db, change, () => {
    writeRowEdit(db, userId, databaseId, rowId, edit, { stays });
    if (place) placeRow(db, databaseId, rowId, place);
  });
  const after = rowSnapshot(db, databaseId, rowId);
  return before && after ? { databaseId, rowId, before, after, operationId: change.operationId } : null;
}
