import {
  applyView,
  BLOCKED_FILTER_ID,
  blockedInputs,
  dependencyProps,
  needsPage,
  viewFilters,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type ViewConfig,
  type WatchedView,
} from "@nibloft/shared";
import type { CellChange } from "@nibloft/shared/row-events";
import { and, eq, isNull, lte } from "drizzle-orm";
import { canReadAs, collectPeople, columnsToCompute, enrichRows, getRowPage, listProperties, listRowPages, needsPageError, storedInputs, toRow } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseViews, pages, viewWatches } from "./db/schema.js";
import type { PersonalEvent } from "./event-readers.js";
import { computingOutside } from "./formula-turns.js";
import { notFound } from "./http.js";
import { getPageMeta } from "./pages.js";
import { databaseAccess, getPageRole, kept } from "./permissions.js";
import { isLongText } from "./row-changes.js";

/**
 * Watching a saved view: whoever does is told when a row comes into its filter. Whether it does is worked out for each of them
 * with their own rights, as the view would show it to them: relations keep only rows they can read, and "me" is them.
 *
 * What comes in because time passes ("due this week"), or because another row changed (a rollup, the title of a linked page),
 * is not told: only changes of the row itself are looked at.
 */

/**
 * A view, the right on its database and the page it lies on, or null: also for one of a linked view on a page they can't
 * read, and for one of a section of a layout, which is on no page alone. `accessTo`: for a caller that asks about several
 * views of one database at the same moment.
 */
export function viewPlace(db: DbLike, userId: string, viewId: string, accessTo = (databaseId: string) => databaseAccess(db, userId, databaseId)) {
  const view = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), isNull(databaseViews.orphanedAt)))
    .get();
  const access = view && accessTo(view.databaseId);
  if (!access) return null;
  const { ownerPageId } = view!;
  // The section of a layout: a view for each page of a row, and on none of them alone.
  const host = ownerPageId === null ? null : getPageRole(db, userId, ownerPageId) && getPageMeta(db, ownerPageId);
  if (ownerPageId !== null && (!host || host.kind === "database")) return null;
  return { view: view!, access, host: host || null };
}

/**
 * A view as this person may open it now, or null: whoever can't open the database can't open its views, and those of a linked
 * view belong to the page they lie on. Somebody with only a part of the database has no views of it. Ask it whenever a view
 * is watched, told of or named.
 */
export function viewFor(db: DbLike, userId: string, viewId: string, accessTo?: Parameters<typeof viewPlace>[3]) {
  const found = viewPlace(db, userId, viewId, accessTo);
  if (found?.access.kind !== "whole") return null;
  const { view, access, host } = found;
  const config = view.config as ViewConfig;
  // Which rows a filter on "this page" lets through is only known there.
  return { id: viewId, name: view.name, type: view.type, config, database: access.page, host, watchable: !needsPage(config) };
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

/**
 * What somebody chose on a device at that time, which arrives now. If they began to watch later than they stopped here, that
 * stays; having stopped leaves no line, so watching always counts. Returns whether they watch it.
 */
export function setWatchingViewFrom(db: DbLike, userId: string, viewId: string, watching: boolean, at: Date): boolean {
  const own = and(eq(viewWatches.viewId, viewId), eq(viewWatches.userId, userId));
  if (watching) setWatchingView(db, userId, viewId, true, at);
  else db.delete(viewWatches).where(and(own, lte(viewWatches.at, at))).run();
  return isWatchingView(db, userId, viewId);
}

/** Whoever can open a view and its database can watch it, unless it needs the page it is shown on. */
export function requireWatchableView(db: DbLike, userId: string, viewId: string, databaseId?: string) {
  const view = viewFor(db, userId, viewId);
  if (!view || (databaseId !== undefined && view.database.id !== databaseId)) throw notFound();
  if (!view.watchable) throw needsPageError();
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
      return [
        {
          id,
          name: view.name,
          type: view.type as WatchedView["type"],
          database: { id: databaseId, title, icon },
          page: view.host ? { id: view.host.id, title: view.host.title } : null,
        },
      ];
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
function theirViews(db: DbLike, userId: string, databaseId: string, viewIds: string[]) {
  const watched = watchedAmong(db, userId, viewIds);
  // Once for all of them: it costs more than the rest together.
  const access = watched.length ? databaseAccess(db, userId, databaseId) : null;
  return watched.flatMap((id) => {
    const view = viewFor(db, userId, id, (its) => (its === databaseId ? access : null));
    return view?.watchable ? [view] : [];
  });
}

type Watched = { id: string; config: ViewConfig };

/** Which of these rows each of the views shows to them, by the id of the view. The cells of the rows are given as they are stored. */
function shownIn(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  given: DatabaseRow[],
  views: Watched[],
): Map<string, Set<string>> {
  if (!given.length || !views.length) return new Map(views.map(({ id }) => [id, new Set()]));
  const filters = views.flatMap(({ config }) => viewFilters(config).map(({ propertyId }) => propertyId));
  const own = new Set(given.map(({ id }) => id));
  // Whether one is blocked depends on the rows it waits for.
  const blockedBy = filters.includes(BLOCKED_FILTER_ID) ? dependencyProps(properties)?.blockedBy.id : undefined;
  const blockers = blockedBy ? [...new Set(given.flatMap(({ values }) => (values[blockedBy] as string[] | null) ?? []))].filter((id) => !own.has(id)) : [];
  const rows = [...structuredClone(given), ...(blockers.length ? listRowPages(db, databaseId, { ids: blockers }).map((page) => toRow(page, properties)) : [])];
  const columns = columnsToCompute(properties, [...filters, ...(blockedBy ? blockedInputs(properties) : [])]);
  const { related, rollupTargets, undecided } = computingOutside(() => enrichRows(db, properties, rows, canReadAs(db, userId), { columns }));
  const context = { properties, rows, people: collectPeople(db, properties, rows, rollupTargets), related, rollupTargets, me: userId, undecided };
  const shown = ({ filters, filterMode, simpleFilters }: ViewConfig) => applyView(context, { filters, filterMode, simpleFilters });
  return new Map(views.map(({ id, config }) => [id, new Set(shown(config).flatMap((row) => (own.has(row.id) ? [row.id] : [])))]));
}

/** Those of the views that show this one row. */
function showing(db: DbLike, userId: string, databaseId: string, properties: DatabaseProperty[], row: DatabaseRow, views: Watched[]): string[] {
  return [...shownIn(db, userId, databaseId, properties, [row], views)].flatMap(([id, rows]) => (rows.size ? [id] : []));
}

const setCell = (row: DatabaseRow, properties: DatabaseProperty[], id: string, value: CellValue) => {
  row.values[id] = value;
  if (properties.find((p) => p.id === id)?.type === "title") row.title = (value as string | null) ?? "";
};
const undo = (row: DatabaseRow, properties: DatabaseProperty[], cells: Record<string, CellChange>) => {
  for (const [id, change] of Object.entries(cells)) setCell(row, properties, id, undone(row.values[id] ?? null, change));
};

/** The ids of a list before a change that says which were removed and added; anything else as it was. */
function undone(value: CellValue, [was, is]: CellChange): CellValue {
  // Of a long text the record has only the length.
  if (!Array.isArray(was) || !Array.isArray(is)) return isLongText(was) ? null : (was as CellValue);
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
  for (const [id, value] of Object.entries(snapshot ?? {})) setCell(after, properties, id, value as CellValue);
  const shown = showing(db, userId, databaseId, properties, after, views);
  if (made || !shown.length) return shown;
  const before = structuredClone(after);
  undo(before, properties, cells!);
  const candidates = views.filter(({ id }) => shown.includes(id));
  const earlier = showing(db, userId, databaseId, properties, before, candidates);
  return shown.filter((id) => !earlier.includes(id));
}

/** Those of these views that they still watch, may open, and that show them the row now. */
export function viewsShowing(db: DbLike, userId: string, rowId: string, viewIds: string[]): string[] {
  const databaseId = db.select({ id: pages.parentId }).from(pages).where(eq(pages.id, rowId)).get()?.id;
  const views = databaseId ? theirViews(db, userId, databaseId, viewIds) : [];
  const page = views.length ? getRowPage(db, databaseId!, rowId) : undefined;
  if (!page) return [];
  const properties = listProperties(db, databaseId!);
  return showing(db, userId, databaseId!, properties, toRow(page, properties), views);
}

/**
 * Those of the rows of an import that it brought into a view they still watch and may open, and that the view shows them now.
 * `lines`: what the import did to each, the last first; `cells` is null where it made the row.
 */
export function broughtInto(db: DbLike, userId: string, databaseId: string, viewId: string, lines: { rowId: string; cells: string | null }[]): string[] {
  const views = theirViews(db, userId, databaseId, [viewId]);
  if (!views.length) return [];
  const properties = listProperties(db, databaseId);
  const rows = listRowPages(db, databaseId, { ids: new Set(lines.map(({ rowId }) => rowId)) }).map((page) => toRow(page, properties));
  const shown = shownIn(db, userId, databaseId, properties, rows, views).get(viewId)!;
  // Those that it only changed may have been in the view all along.
  const made = new Set(lines.flatMap(({ rowId, cells }) => (cells ? [] : [rowId])));
  const before = new Map(structuredClone(rows.filter(({ id }) => shown.has(id) && !made.has(id))).map((row) => [row.id, row]));
  for (const { rowId, cells } of lines) if (cells && before.has(rowId)) undo(before.get(rowId)!, properties, JSON.parse(cells) as Record<string, CellChange>);
  const earlier = shownIn(db, userId, databaseId, properties, [...before.values()], views).get(viewId)!;
  return [...shown].filter((id) => !earlier.has(id));
}
