import { applyView, BLOCKED_FILTER_ID, blockedInputs, dependencyProps, needsPage, viewFilters, type CellValue, type DatabaseRow, type ViewConfig, type WatchedView } from "@nibloft/shared";
import type { CellChange } from "@nibloft/shared/row-events";
import { and, eq, isNull } from "drizzle-orm";
import { canReadAs, collectPeople, columnsToCompute, enrichRows, getRowPage, listProperties, listRowPages, storedInputs, toRow } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseViews, pages, viewWatches } from "./db/schema.js";
import type { PersonalEvent } from "./event-readers.js";
import { computingOutside } from "./formula-turns.js";
import { getPageMeta } from "./pages.js";
import { databaseAccess, getPageRole, kept } from "./permissions.js";

/**
 * Watching a saved view: whoever does is told when a row comes into its filter. Whether it does is worked out for each of them
 * with their own rights, as the view would show it to them: relations keep only rows they can read, and "me" is them.
 *
 * What comes in because time passes ("due this week"), or because another row changed (a rollup, the title of a linked page),
 * is not told: only changes of the row itself are looked at.
 */

/**
 * A view as this person may open it now, or null: whoever can't open the database can't open its views, and those of a linked
 * view belong to the page they lie on. Somebody with only a part of the database has no views of it. Ask it whenever a view
 * is watched, told of or named.
 */
export function viewFor(db: DbLike, userId: string, viewId: string) {
  const view = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), isNull(databaseViews.orphanedAt)))
    .get();
  const access = view && databaseAccess(db, userId, view.databaseId);
  if (access?.kind !== "whole") return null;
  const { ownerPageId } = view!;
  // The section of a layout: a view for each page of a row, and on none of them alone.
  const host = ownerPageId === null ? null : getPageRole(db, userId, ownerPageId) && getPageMeta(db, ownerPageId);
  if (ownerPageId !== null && (!host || host.kind === "database")) return null;
  const config = view!.config as ViewConfig;
  // Which rows a filter on "this page" lets through is only known there.
  return { id: viewId, name: view!.name, type: view!.type, config, database: access.page, host, watchable: !needsPage(config) };
}

const watchesViewQuery = "SELECT 1 FROM view_watches WHERE view_id = ? AND user_id = ?";
export const isWatchingView = (db: DbLike, userId: string, viewId: string) => !!kept<[string, string], unknown>(db, watchesViewQuery).get(viewId, userId);

/** Whether they may watch it is the caller's to ask (`viewFor`); stopping needs no right. */
export function setWatchingView(db: DbLike, userId: string, viewId: string, watching: boolean, at = new Date()) {
  if (watching) db.insert(viewWatches).values({ viewId, userId, at }).onConflictDoNothing().run();
  else
    db.delete(viewWatches)
      .where(and(eq(viewWatches.viewId, viewId), eq(viewWatches.userId, userId)))
      .run();
}

/** The views somebody watches and can open now, by database and name. */
export function watchedViews(db: DbLike, userId: string): WatchedView[] {
  const compare = new Intl.Collator().compare;
  return db
    .select({ id: viewWatches.viewId })
    .from(viewWatches)
    .where(eq(viewWatches.userId, userId))
    .all()
    .flatMap(({ id }) => {
      const view = viewFor(db, userId, id);
      if (!view) return [];
      const { id: databaseId, title, icon } = view.database;
      return [{ id, name: view.name, type: view.type as WatchedView["type"], database: { id: databaseId, title, icon }, page: view.host ? { id: view.host.id, title: view.host.title } : null }];
    })
    .sort((a, b) => compare(a.database.title, b.database.title) || compare(a.name, b.name));
}

/** Those of these views that somebody watches. */
export const watchedAmong = (db: DbLike, userId: string, viewIds: string[]) => viewIds.filter((id) => isWatchingView(db, userId, id));

// --- In the transaction of a change ---

const watchedQuery = `
  SELECT v.id, v.config, json_group_array(w.user_id) AS users FROM database_views v JOIN view_watches w ON w.view_id = v.id
  WHERE v.database_id = ? AND v.orphaned_at IS NULL GROUP BY v.id`;

export interface WatchersOfView {
  id: string;
  users: string[];
}

/**
 * The views of a database that somebody watches, and the stored columns their filters read: a change of none of those brings
 * no row into the view.
 */
export function viewsWatched(tx: DbLike, databaseId: string): (WatchersOfView & { columns: Set<string> })[] {
  const found = kept<[string], { id: string; config: string; users: string }>(tx, watchedQuery).all(databaseId);
  if (!found.length) return [];
  const properties = listProperties(tx, databaseId);
  return found.flatMap(({ id, config: stored, users }) => {
    const config = JSON.parse(stored) as ViewConfig;
    if (needsPage(config)) return [];
    const ids = viewFilters(config).flatMap(({ propertyId }) => (propertyId === BLOCKED_FILTER_ID ? blockedInputs(properties) : [propertyId]));
    return [{ id, users: JSON.parse(users) as string[], columns: storedInputs(properties, ids) }];
  });
}

// --- With the rights of one person ---

/** Those of these views that somebody watches and may still open. */
const theirViews = (db: DbLike, userId: string, databaseId: string, viewIds: string[]) =>
  watchedAmong(db, userId, viewIds).flatMap((id) => {
    const view = viewFor(db, userId, id);
    return view?.watchable && view.database.id === databaseId ? [view] : [];
  });

/** Which of the views show this row to them, whose cells are given as they are stored. */
function showing(db: DbLike, userId: string, databaseId: string, row: DatabaseRow, views: { id: string; config: ViewConfig }[]): Set<string> {
  const properties = listProperties(db, databaseId);
  const filters = views.flatMap(({ config }) => viewFilters(config).map(({ propertyId }) => propertyId));
  // Whether it is blocked depends on the rows it waits for.
  const blockedBy = filters.includes(BLOCKED_FILTER_ID) ? dependencyProps(properties)?.blockedBy.id : undefined;
  const blockers = blockedBy ? ((row.values[blockedBy] as string[] | null) ?? []).filter((id) => id !== row.id) : [];
  const own = structuredClone(row);
  const rows = [own, ...(blockers.length ? listRowPages(db, databaseId, { ids: blockers }).map((page) => toRow(page, properties)) : [])];
  const columns = columnsToCompute(properties, [...filters, ...(blockedBy ? blockedInputs(properties) : [])]);
  const { related, rollupTargets, undecided } = computingOutside(() => enrichRows(db, properties, rows, canReadAs(db, userId), { columns }));
  const context = { properties, rows, people: collectPeople(db, properties, rows, rollupTargets), related, rollupTargets, me: userId, undecided };
  return new Set(views.flatMap(({ id, config: { filters, filterMode, simpleFilters } }) => (applyView(context, { filters, filterMode, simpleFilters }).includes(own) ? [id] : [])));
}

/** The ids of a list before a change that says which were removed and added; anything else as it was. */
function undone(value: CellValue, [was, is]: CellChange): CellValue {
  if (!Array.isArray(was) || !Array.isArray(is)) return was as CellValue;
  const before = [...(Array.isArray(value) ? (value as string[]) : []).filter((id) => !is.includes(id)), ...(was as string[])];
  return before.length ? (before as CellValue) : null;
}

/** Into which of these views this change brought the row, for the person whose event it is. `made`: it wasn't in the database before. */
export function viewsEntered(db: DbLike, { userId, pageId, cells, snapshot }: PersonalEvent, databaseId: string, viewIds: string[], made: boolean): string[] {
  const views = theirViews(db, userId, databaseId, viewIds);
  const page = views.length ? getRowPage(db, databaseId, pageId) : undefined;
  if (!page || (!made && !cells)) return [];
  const properties = listProperties(db, databaseId);
  // As it was right after the change, as far as the filters read it.
  const after = toRow(page, properties);
  const set = (row: DatabaseRow, id: string, value: CellValue) => {
    row.values[id] = value;
    if (properties.find((p) => p.id === id)?.type === "title") row.title = (value as string | null) ?? "";
  };
  for (const [id, value] of Object.entries(snapshot ?? {})) set(after, id, value as CellValue);
  const shown = showing(db, userId, databaseId, after, views);
  if (made || !shown.size) return [...shown];
  const before = structuredClone(after);
  for (const [id, change] of Object.entries(cells!)) set(before, id, undone(before.values[id] ?? null, change));
  const earlier = showing(db, userId, databaseId, before, views.filter(({ id }) => shown.has(id)));
  return [...shown].filter((id) => !earlier.has(id));
}

/** Those of these views that they still watch, may open, and that show them the row now. */
export function viewsShowing(db: DbLike, userId: string, rowId: string, viewIds: string[]): string[] {
  const databaseId = db.select({ id: pages.parentId }).from(pages).where(eq(pages.id, rowId)).get()?.id;
  const views = databaseId ? theirViews(db, userId, databaseId, viewIds) : [];
  const page = views.length ? getRowPage(db, databaseId!, rowId) : undefined;
  return page ? [...showing(db, userId, databaseId!, toRow(page, listProperties(db, databaseId!)), views)] : [];
}
