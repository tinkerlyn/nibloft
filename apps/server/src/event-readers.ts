import { atLeast, type PageRole } from "@nibloft/shared";
import type { CellChange, ChangeSource, RowEvent } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import { canReadAs, listProperties, readableColumns } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import type { OtherEvent } from "./event-delivery.js";
import { narrowedToRow } from "./narrowing.js";
import { entranceOf, getPageRole, historyStart, historyStarts, pageReader } from "./permissions.js";

/**
 * An event as one person may know of it, at this moment. Whatever tells a person of an event takes this type and not the
 * event: it only comes from `eventForPerson`.
 */
export interface PersonalEvent {
  /** For whom. Nobody else gets it. */
  userId: string;
  id: number;
  at: number;
  kind: string;
  pageId: string;
  /** Theirs on the page now. */
  role: PageRole;
  actorId: string | null;
  /** Null for what isn't a change of a row. Its content isn't here: what it names has to be read with this person's rights. */
  source: ChangeSource | null;
  cells: RowEvent["cells"];
  snapshot: RowEvent["snapshot"];
}

export const isRowEvent = (event: RowEvent | OtherEvent): event is RowEvent => "rowId" in event;

/**
 * Null: this person is not told, whatever the reason, and also if nothing is left that they may see. The rights are those of
 * now, so a row that was theirs to read when it changed and isn't any more gives nothing.
 */
export function eventForPerson(db: DbLike, userId: string, event: RowEvent | OtherEvent): PersonalEvent | null {
  const pageId = isRowEvent(event) ? event.rowId : event.pageId;
  if (pageId === null) return null;
  const account = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
  if (!account || account.disabled) return null;
  const role = getPageRole(db, userId, pageId, { includeTrashed: event.kind === "row.trashed" });
  if (!role || !atLeast(role, "viewer")) return null;
  const start = historyStart(db, userId, pageId);
  if (start === null || event.at < start) return null;
  const { id, at, kind, actorId } = event;
  const known = { userId, id, at, kind, pageId, role, actorId };
  if (!isRowEvent(event)) return { ...known, source: null, cells: null, snapshot: null };

  const { databaseId, source } = event;
  const entrance = entranceOf(db, pageId, databaseId, start);
  if (entrance && at === start && event.changeId < entrance.line) return null;
  const canRead = canReadAs(db, userId);
  const properties =
    canRead.grants(databaseId) === true
      ? readableColumns(db, databaseId, listProperties(db, databaseId), canRead)
      : narrowedToRow(db, userId, databaseId, pageId, role, { canRead }).properties;
  const columns = new Map(properties.map((property) => [property.id, property]));
  const isRelation = (id: string, labels?: CellChange[2]) => columns.get(id)!.type === "relation" || !!labels?.databaseId;

  /** Of the change that brought the row to them: whom and what it added to lists, and no value from before. */
  const sinceEntrance = ([id, [was, is, labels]]: [string, CellChange]): [string, CellChange][] =>
    Array.isArray(was) && Array.isArray(is) ? [[id, [[], is, labels]]] : [];
  const changed = Object.entries(event.cells ?? {})
    .filter(([column]) => columns.has(column))
    .flatMap((cell) => (entrance?.line === event.changeId && cell[0] !== entrance.column ? sinceEntrance(cell) : [cell]));
  const held = Object.entries(event.snapshot ?? {}).filter(([column]) => columns.has(column));
  const related = [
    ...changed.flatMap(([column, [was, is, labels]]) => (isRelation(column, labels) ? [was, is] : [])),
    ...held.flatMap(([column, value]) => (isRelation(column) ? [value] : [])),
  ];
  const readable = pageReader(
    db,
    userId,
    related.flat().filter((id): id is string => typeof id === "string"),
  );
  const since = historyStarts(db, userId);
  /** The rows in a cell of this column that they read, and already did then, if they have only some of its database. */
  const theirs = <T>(value: T, column: string): T => {
    if (!Array.isArray(value)) return value;
    const { databaseId } = columns.get(column)!.config;
    const allOfThem = !!databaseId && canRead.grants(databaseId) === true;
    return value.filter((id) => typeof id === "string" && readable(id) && (allOfThem || (since(id) ?? Infinity) <= event.at)) as T;
  };

  const cells = changed.flatMap(([column, [was, is, labels]]): [string, CellChange][] => {
    const change: CellChange = isRelation(column, labels) ? [theirs(was, column), theirs(is, column)] : [was, is];
    if (change.every((side) => Array.isArray(side) && !side.length)) return [];
    if (!labels) return [[column, change]];
    const { config } = columns.get(column)!;
    const options = config.options && new Set(config.options.map((option) => option.id));
    const names = Object.entries(labels.names ?? {}).filter(([option]) => !options || options.has(option));
    return [[column, [change[0], change[1], { column: labels.column, ...(names.length ? { names: Object.fromEntries(names) } : {}) }]]];
  });
  if (!cells.length && kind === "row.changed") return null;
  return {
    ...known,
    source,
    cells: cells.length ? Object.fromEntries(cells) : null,
    snapshot: event.snapshot && Object.fromEntries(held.map(([column, value]) => [column, isRelation(column) ? theirs(value, column) : value])),
  };
}
