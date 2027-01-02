import { t, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import {
  canHoldOne,
  holdsOne,
  meaningProblem,
  rolesOf,
  setMeaning,
  SEVERAL_ENTRIES_MAX,
  type SetPropertyMeaning,
  type SeveralEntries,
  type SpaceOf,
} from "@nibloft/shared/property-meanings";
import { TASK_PARTS, type SetTaskColumns } from "@nibloft/shared/task-columns";
import { and, eq, sql } from "drizzle-orm";
import { assertKeepsOne } from "./access-columns.js";
import { columnAsSent, columnsAsSent, listProperties, liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { setNumbering } from "./numbering.js";
import { getPageMeta } from "./pages.js";
import { getChain, isTrashed } from "./permissions.js";
import { requireDatabase, writeRowEdit } from "./row-creation.js";
import { canWriteRelation } from "./row-rights.js";
import { tidying } from "./row-changes.js";
import { meaningsChosen } from "./tracker-endings.js";

/** What a column means (docs/TRACKER_CONTRACTS.md, "Meanings of columns"): the one way to change it, and to read it on the server. */

export const spaceOf =
  (db: DbLike): SpaceOf =>
  (databaseId) => {
    const chain = getChain(db, databaseId);
    return chain[0]?.kind === "database" && !isTrashed(chain) ? chain[0].workspaceId : undefined;
  };

/** The meanings of a database's columns, checked now. It says nothing about who may read them. */
export function databaseRoles(db: DbLike, databaseId: string) {
  const database = getPageMeta(db, databaseId);
  if (!database) throw notFound();
  return rolesOf({ workspaceId: database.workspaceId, properties: listProperties(db, databaseId) }, spaceOf(db));
}

/** Changes what a column means, after checking the rows there are. Refused with the list of rows when several have more than one entry. */
export function setPropertyMeaning(
  db: DbLike,
  userId: string,
  databaseId: string,
  propertyId: string,
  input: SetPropertyMeaning,
  /** With `numberBy`: see `setNumbering`. */
  claim?: (tx: DbLike) => void,
) {
  const { page: database } = requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const properties = listProperties(db, databaseId);
  const prop = properties.find((p) => p.id === propertyId);
  if (!prop) throw notFound();
  const unfit = () => new HttpError(400, "meaning_unfit", t("error.meaningUnfit", { name: prop.name }));
  // The key column is marked with the ID column that uses it. Kinds of links have their own route (link-kinds.ts).
  const had = prop.config.meaning ?? [];
  const meaning = input.meaning ?? had;
  if (meaning.includes("number.key") !== had.includes("number.key")) throw unfit();
  if (input.single && !canHoldOne(prop)) throw unfit();
  if (input.single === false && prop.config.single) assertKeepsOne(db, databaseId, prop);

  const next: DatabaseProperty = { ...prop, config: setMeaning(prop.config, input) };
  const cleared: DatabaseProperty[] = [];
  for (const name of meaning) {
    const problem = meaningProblem(next, name, database.workspaceId, spaceOf(db));
    if (problem === "single") throw new HttpError(400, "meaning_needs_one_entry", t("error.meaningNeedsOneEntry", { name: prop.name }));
    if (had.includes(name)) continue;
    if (problem) throw unfit();
    for (const other of properties) {
      if (other.id === prop.id || !other.config.meaning?.includes(name)) continue;
      if (!meaningProblem(other, name, database.workspaceId, spaceOf(db))) {
        throw new HttpError(409, "meaning_taken", t("error.meaningTaken", { name: other.name }));
      }
      // One that no longer fits counts as missing: choosing another column repairs it.
      const left = other.config.meaning.filter((m) => m !== name);
      cleared.push({ ...other, config: { ...other.config, meaning: left.length ? left : undefined } });
    }
  }

  const store = (tx: DbLike, { id, config }: DatabaseProperty) => tx.update(databaseProperties).set({ config }).where(eq(databaseProperties.id, id)).run();
  const holdOne = (tx: DbLike, column: DatabaseProperty) => {
    keepOneEntry(tx, userId, databaseId, properties, column, input.keep === "first");
    store(tx, column);
    // A project that was in the trash when its item moved still lists it, and would when it comes back.
    settleOwnedLists(tx, databaseId, column.id);
  };
  const write = (tx: DbLike) => {
    if (next.config.single && !prop.config.single) holdOne(tx, next);
    for (const column of [next, ...cleared]) store(tx, column);
    meaningsChosen(
      tx,
      databaseId,
      [...had, ...meaning].filter((name) => had.includes(name) !== meaning.includes(name)),
    );
    if (input.numberBy !== undefined || input.next) {
      setNumbering(
        tx,
        userId,
        databaseId,
        next,
        input,
        (relation) => holdOne(tx, { ...relation, config: { ...relation.config, single: true } }),
        claim && (() => claim(tx)),
      );
    } else if (next.config.single && !prop.config.single && properties.some((p) => p.config.numberBy?.relationPropertyId === prop.id)) {
      // The numbers per project paused without it.
      settleKeys(tx, databaseId);
    }
  };
  tidying("column", () => db.transaction(write));
  return { property: columnAsSent(db, userId, databaseId, prop.id)! };
}

/**
 * Makes a database a task list, with all three columns at once, or none any more: carries out
 * `PUT /api/databases/:id/task-columns`. Everything or nothing, so that nobody meets half a task list.
 */
export function setTaskColumns(db: DbLike, userId: string, databaseId: string, input: SetTaskColumns) {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  db.transaction((tx) => {
    for (const part of TASK_PARTS) {
      const name = `task.${part}` as const;
      const columns = listProperties(tx, databaseId);
      // The column that had it gives it up first, also one that no longer fits.
      for (const { id, config } of columns) {
        if (id === input[part] || !config.meaning?.includes(name)) continue;
        setPropertyMeaning(tx, userId, databaseId, id, { meaning: config.meaning.filter((meaning) => meaning !== name) });
      }
      const chosen = input[part];
      if (chosen === null) continue;
      const had = columns.find(({ id }) => id === chosen)?.config.meaning ?? [];
      if (!had.includes(name)) setPropertyMeaning(tx, userId, databaseId, chosen, { meaning: [...had, name] });
    }
  });
  return { properties: columnsAsSent(db, userId, databaseId) };
}

/**
 * Leaves one entry in each row of a column, those in the trash (they can come back) and the templates included. Links to
 * rows that are gone or in the trash aren't shown and give way without a question.
 */
function keepOneEntry(tx: DbLike, userId: string, databaseId: string, properties: DatabaseProperty[], prop: DatabaseProperty, first: boolean) {
  const path = `$."${prop.id}"`;
  const several = tx
    .select({ id: pages.id, title: pages.title, template: pages.template, deletedAt: pages.deletedAt, props: pages.props })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), sql`json_array_length(${pages.props}, ${path}) > 1`))
    .orderBy(pages.position)
    .all()
    .map((row) => ({ ...row, entries: (row.props as Record<string, CellValue>)[prop.id] as string[] }));
  if (!several.length) return;
  const named = [...new Set(several.flatMap((row) => row.entries))];
  const live = new Set(
    prop.type === "relation"
      ? tx
          .select({ id: pages.id })
          .from(pages)
          .where(and(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(named)}))`, liveRowOf(prop.config.databaseId!)))
          .all()
          .map(({ id }) => id)
      : named,
  );
  const shown = several.map((row) => ({ ...row, entries: row.entries.filter((id) => live.has(id)) }));
  const asked = shown.filter(({ entries }) => entries.length > 1);
  if (asked.length && !first) {
    const data: SeveralEntries = {
      total: asked.length,
      rows: asked.slice(0, SEVERAL_ENTRIES_MAX).map(({ id, title, entries, template, deletedAt }) => ({
        id,
        title,
        entries: entries.length,
        ...(template && { template: true as const }),
        ...(deletedAt && { trashed: true as const }),
      })),
    };
    throw new HttpError(409, "several_entries", t("error.severalEntries", { name: prop.name, count: asked.length }), { ...data });
  }
  // The other side of the links changes with them.
  if (prop.type === "relation" && !canWriteRelation(tx, userId, prop)) throw notFound();
  const changed = properties.map((p) => (p.id === prop.id ? prop : p));
  for (const [i, row] of several.entries()) {
    const kept = shown[i]!.entries[0] ?? row.entries[0]!;
    writeRowEdit(tx, userId, databaseId, row.id, { properties: changed, values: { [prop.id]: [kept] }, title: undefined });
  }
}

/**
 * Makes the lists on the other side right where a cell takes one entry: a row stays in the list of its entry only, and in
 * none when it has no entry. The cell decides, as it is what people see on the row. For links whose two sides may disagree:
 * after an import that writes them as it finds them, and when "one entry only" is switched on (`propertyId`).
 */
export function settleOwnedLists(tx: DbLike, databaseId: string, propertyId?: string) {
  for (const prop of listProperties(tx, databaseId)) {
    if (propertyId && prop.id !== propertyId) continue;
    if (prop.type !== "relation" || !holdsOne(prop) || !prop.config.twinPropertyId || !prop.config.databaseId) continue;
    const { databaseId: listsIn, twinPropertyId: list } = prop.config;
    const cell = (props: unknown, id: string) => ((props as Record<string, CellValue> | null)?.[id] as string[] | undefined) ?? [];
    const lists = tx
      .select({ id: pages.id, props: pages.props })
      .from(pages)
      .where(and(eq(pages.parentId, listsIn), eq(pages.kind, "row")))
      .all();
    const owners = new Map(
      tx
        .select({ id: pages.id, props: pages.props })
        .from(pages)
        .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row")))
        .all()
        .map((row) => [row.id, cell(row.props, prop.id)[0]]),
    );
    for (const row of lists) {
      const rows = cell(row.props, list);
      const kept = rows.filter((id) => !owners.has(id) || owners.get(id) === row.id);
      if (kept.length === rows.length) continue;
      const props = { ...row.props };
      if (kept.length) props[list] = kept;
      else delete props[list];
      tx.update(pages).set({ props }).where(eq(pages.id, row.id)).run();
    }
  }
}
