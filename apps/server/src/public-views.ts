import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  applyView,
  boardGroupProp,
  calendarDateProp,
  canGroupBy,
  localDay,
  orderedColumns,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type PublicLinkDatabase,
  type ViewConfig,
  type ViewOwner,
} from "@nibloft/shared";
import type { ProseMirrorNode } from "./collab.js";
import type { Db, DbLike } from "./db/index.js";
import { databaseViews, pages, publicLinks } from "./db/schema.js";
import {
  addImagePreviews,
  canReadAs,
  collectPeople,
  databaseVersion,
  enrichRows,
  listProperties,
  listRowPages,
  listViews,
  toRow,
  type CanRead,
  type ProjectRow,
} from "./databases.js";
import { listDescendants, type PageMeta } from "./pages.js";
import { getChain, isTrashed, type ChainEntry } from "./permissions.js";
import { featureAllowed } from "./sharing-policy.js";

/**
 * What a public link publishes of the databases it reaches. Every public route asks here, so that a row or a column
 * left out of the published views is left out everywhere: the database, the row's page and what is under it, its
 * files and its surfaces.
 *
 * A link publishes views, not databases (unless `wholeDatabases` says otherwise). A row is published when a
 * published view shows it; a column of that row when one of the views showing the row shows the column. Views are
 * read as the person who made the link sees them ("me" is them), on the server, and visitors get the result.
 */

export type PublicLink = typeof publicLinks.$inferSelect;
type Reach = Pick<PublicLink, "pageId" | "includeSubpages">;

/**
 * Whether the owner of the page's space allows public links. The routes have asked for the link's own page; a page below
 * it can belong to another space in old data, and then that space's owner decides.
 */
export const spaceAllows = (db: DbLike, root: { workspaceId: string }, page: { workspaceId: string }): boolean =>
  page.workspaceId === root.workspaceId || featureAllowed(db, page.workspaceId, "publicLinks");

/** Pages from `pageId` up to the link's own page (left out), or null when the link doesn't reach the page. */
function pathBelow(db: DbLike, link: Reach, pageId: string): ChainEntry[] | null {
  const chain = getChain(db, pageId);
  const root = chain.findIndex((c) => c.id === link.pageId);
  if (root < 0 || isTrashed(chain) || chain.some((entry) => entry.template)) return null;
  if (!spaceAllows(db, chain[root]!, chain[0]!)) return null;
  const below = chain.slice(0, root);
  if (link.includeSubpages) return below;
  // Without subpages: the rows of a database, and the databases embedded in a page, which are part of its content.
  const ok = below.every((c) => c.kind === "row" || c.kind === "block" || (c.kind === "database" && c.parentId !== null && embeds(db, c.parentId, c.id)));
  return ok ? below : null;
}

function embeds(db: DbLike, pageId: string, databaseId: string): boolean {
  const p = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
  const walk = (n: ProseMirrorNode | null | undefined): boolean =>
    !!n && ((n.type === "databaseBlock" && n.attrs?.pageId === databaseId) || (n.content ?? []).some(walk));
  return walk(p?.content as ProseMirrorNode | null);
}

/** The database's own views the link publishes: those chosen, or all of them when nothing was chosen for it. */
function chosenViews<T extends { id: string }>(link: PublicLink, databaseId: string, views: T[]): T[] {
  const chosen = link.wholeDatabases ? undefined : link.views[databaseId];
  return chosen ? views.filter((v) => chosen.includes(v.id)) : views;
}

/** Columns a view shows: those not hidden, and those it needs to group its rows or place them in time. */
export function shownColumns(view: DatabaseViewInfo, properties: DatabaseProperty[]): Set<string> {
  const { config, type } = view;
  const shown = new Set(orderedColumns(properties, config.columns).flatMap(({ prop, col }) => (col.hidden && prop.type !== "title" ? [] : [prop.id])));
  const grouped = (id: string | null | undefined) => properties.find((p) => p.id === id && canGroupBy(p.type))?.id;
  const placed = type === "calendar" || type === "timeline" ? calendarDateProp(properties, config.dateProperty)?.id : undefined;
  const groups =
    type === "board" ? [boardGroupProp({ properties }, view)?.id, grouped(config.subGroupBy)] : type === "calendar" ? [] : [grouped(config.groupBy)];
  for (const id of [placed, ...groups]) if (id) shown.add(id);
  return shown;
}

interface EvaluatedView {
  view: DatabaseViewInfo;
  /** Rows of the view, in its order. */
  rowIds: string[];
  columns: Set<string>;
}

interface Evaluated {
  version: string;
  views: Map<string, EvaluatedView>;
}

/**
 * Views worked out lately, by database and author: a gallery asks for each of its images separately, and each asks
 * whether its row is published. Checked against databaseVersion, which changes with anything the result depends on.
 */
const CACHE_SIZE = 50;
const caches = new WeakMap<Db, Map<string, Evaluated>>();

function evaluateViews(db: Db, link: PublicLink, databaseId: string, reachable: CanRead): Map<string, EvaluatedView> {
  const author = link.createdBy;
  // Without an author any more, only what the link itself reaches.
  const canRead: CanRead = author ? canReadAs(db, author) : reachable;
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const key = `${databaseId}:${author ?? link.token}`;
  // The day: filters such as "this week" move with it.
  const version = `${databaseVersion(db, { id: databaseId }, "viewer", canRead)}${localDay(new Date())}`;
  const known = cache.get(key);
  if (known?.version === version) {
    cache.delete(key);
    cache.set(key, known);
    return known.views;
  }

  const properties = listProperties(db, databaseId);
  const rows = listRowPages(db, databaseId).map((r) => toRow(r, properties));
  const { related, rollupTargets } = enrichRows(db, properties, rows, canRead);
  const people = collectPeople(db, properties, rows, rollupTargets);
  const all = db
    .select({ ownerPageId: databaseViews.ownerPageId, ownerBlockId: databaseViews.ownerBlockId })
    .from(databaseViews)
    .where(eq(databaseViews.databaseId, databaseId))
    .all();
  const owners = new Map(all.map((o) => [`${o.ownerPageId}:${o.ownerBlockId}`, o]));
  const views = new Map<string, EvaluatedView>();
  for (const { ownerPageId, ownerBlockId } of owners.values()) {
    const owner = ownerPageId && ownerBlockId ? { pageId: ownerPageId, blockId: ownerBlockId } : null;
    for (const view of listViews(db, databaseId, owner)) {
      const { filters, simpleFilters } = view.config;
      // "Me" is nobody once the author's account is gone: a view that asks for them shows nothing.
      const lost = !author && [...(filters ?? []), ...(simpleFilters ?? [])].some((f) => f.value === "me");
      const shown = lost ? [] : applyView({ properties, rows, people, related, rollupTargets, me: author }, view.config);
      views.set(view.id, { view, rowIds: shown.map((r) => r.id), columns: shownColumns(view, properties) });
    }
  }
  cache.delete(key);
  cache.set(key, { version, views });
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return views;
}

type Published = Map<string, Set<string>>;

/** Rows of the views, each with the columns the views showing it show. */
function rowsOf(views: EvaluatedView[]): Published {
  const rows: Published = new Map();
  for (const { rowIds, columns } of views) {
    for (const id of rowIds) {
      const known = rows.get(id);
      if (known) for (const c of columns) known.add(c);
      else rows.set(id, new Set(columns));
    }
  }
  return rows;
}

/** A column's settings without what they would tell of the others: a formula names the columns it reads. */
function publicProperty(p: DatabaseProperty): DatabaseProperty {
  const { button: _button, expression: _expression, ...config } = p.config;
  return { ...p, config };
}

/** What a link publishes, worked out as it is asked for and kept for the time of one request. */
export function publicationOf(db: Db, link: PublicLink, projectRow: ProjectRow) {
  const paths = new Map<string, ChainEntry[] | null>();
  const pathOf = (id: string) => {
    let path = paths.get(id);
    if (path === undefined) paths.set(id, (path = pathBelow(db, link, id)));
    return path;
  };
  /** The page is under the link's page (whether or not the rows on the way are published). */
  const reachable = (id: string) => pathOf(id) !== null;

  const evaluated = new Map<string, Map<string, EvaluatedView>>();
  const viewsOf = (databaseId: string) => {
    let views = evaluated.get(databaseId);
    if (!views) evaluated.set(databaseId, (views = evaluateViews(db, link, databaseId, reachable)));
    return views;
  };
  const pick = (databaseId: string, views: { id: string }[]) => {
    const known = viewsOf(databaseId);
    return views.flatMap((v) => known.get(v.id) ?? []);
  };
  const ownViews = (databaseId: string) => pick(databaseId, chosenViews(link, databaseId, listViews(db, databaseId)));

  const published = new Map<string, Published>();
  /**
   * The published rows of a database: those of its own published views, and of its views placed on published pages.
   * Views placed on a row's page publish nothing more: whether that row is published may depend on this very answer.
   */
  const rowsIn = (databaseId: string): Published => {
    let rows = published.get(databaseId);
    if (!rows) {
      const placed = db
        .select({ id: databaseViews.id, pageId: databaseViews.ownerPageId })
        .from(databaseViews)
        .where(and(eq(databaseViews.databaseId, databaseId), isNotNull(databaseViews.ownerPageId), isNull(databaseViews.orphanedAt)))
        .all()
        .filter((v) => pathOf(v.pageId!)?.every((c) => c.kind !== "row"));
      published.set(databaseId, (rows = rowsOf([...ownViews(databaseId), ...pick(databaseId, placed)])));
    }
    return rows;
  };

  /** True if the link publishes the page: it reaches it, and every row on the way is published. */
  const inScope = (pageId: string): boolean => {
    const path = pathOf(pageId);
    if (!path) return false;
    return link.wholeDatabases || path.every((c) => c.kind !== "row" || !c.parentId || rowsIn(c.parentId).has(c.id));
  };

  /** Columns published of a row, or null for all of them (whole databases, and a row shared by its own link). */
  const columnsOf = (databaseId: string, rowId: string): ReadonlySet<string> | null =>
    link.wholeDatabases || rowId === link.pageId ? null : (rowsIn(databaseId).get(rowId) ?? new Set());

  // Relations, rollups and formulas count published rows only.
  const canRead: CanRead = Object.assign((id: string) => inScope(id), {
    row: (databaseId: string, rowId: string) => link.wholeDatabases || rowsIn(databaseId).has(rowId),
  });

  /** Related rows named by the cells that are sent, and no others. */
  const relatedIn = (rows: { values: Record<string, CellValue> }[], related: DatabaseData["related"]) => {
    const kept: DatabaseData["related"] = {};
    const visit = (value: unknown): void => {
      if (typeof value === "string") {
        if (Object.hasOwn(related, value)) kept[value] = related[value]!;
      } else if (value && typeof value === "object") for (const v of Object.values(value)) visit(v);
    };
    for (const row of rows) visit(row.values);
    return kept;
  };
  const targetsIn = (properties: DatabaseProperty[], targets: DatabaseData["rollupTargets"]) =>
    Object.fromEntries(properties.filter((p) => p.id in targets).map((p) => [p.id, targets[p.id] ? { ...publicProperty(targets[p.id]!), name: "" } : null]));
  const only = (values: DatabaseRow["values"], columns: (id: string) => boolean) => Object.fromEntries(Object.entries(values).filter(([id]) => columns(id)));

  /** The cells of a row's page. */
  const rowCells = (databaseId: string, page: Parameters<typeof toRow>[0]) => {
    const all = listProperties(db, databaseId);
    const columns = columnsOf(databaseId, page.id);
    const properties = columns ? all.filter((p) => columns.has(p.id)) : all;
    const row = toRow(page, all);
    const { related, rollupTargets } = enrichRows(db, all, [row], canRead, projectRow);
    const values = only(row.values, (id) => !columns || columns.has(id));
    return {
      properties: properties.map(publicProperty),
      values,
      related: relatedIn([{ values }], related),
      rollupTargets: targetsIn(properties, rollupTargets),
    };
  };

  /** A database as visitors get it, with its own published views or (`owner`) those of a block on a published page. */
  const database = (meta: PageMeta, owner?: ViewOwner | null): DatabaseData => {
    const all = listProperties(db, meta.id);
    const placed = owner && inScope(owner.pageId) ? listViews(db, meta.id, owner) : [];
    const views = placed.length ? pick(meta.id, placed) : ownViews(meta.id);
    const inViews = rowsOf(views);
    const sent = link.wholeDatabases ? new Set(all.map((p) => p.id)) : new Set(all.filter((p) => p.type === "title").map((p) => p.id));
    if (!link.wholeDatabases) for (const view of views) for (const id of view.columns) sent.add(id);
    const properties = all.filter((p) => sent.has(p.id));

    const allowed = link.wholeDatabases ? null : rowsIn(meta.id);
    const rows = listRowPages(db, meta.id)
      .filter((r) => !allowed || (inViews.has(r.id) && allowed.has(r.id)))
      .map((r) => toRow(r, all));
    if (views.some(({ view }) => view.type === "gallery")) addImagePreviews(db, rows);
    const { related, rollupTargets } = enrichRows(db, all, rows, canRead, projectRow);
    const kept = new Set(rows.map((r) => r.id));
    for (const row of rows) {
      row.createdBy = null;
      if (!allowed) continue;
      // When a row was made and changed are columns too: told only by those.
      row.createdAt = row.updatedAt = "";
      row.values = only(row.values, (id) => inViews.get(row.id)!.has(id) && allowed.get(row.id)!.has(id));
    }
    return {
      id: meta.id,
      title: meta.title,
      icon: meta.icon,
      role: "viewer",
      locked: meta.locked,
      properties: properties.map(publicProperty),
      views: views.map(({ view, rowIds }) => ({ ...view, config: publicConfig(view, all, sent), rowIds: rowIds.filter((id) => kept.has(id)) })),
      rows,
      people: {},
      related: relatedIn(rows, related),
      rollupTargets: targetsIn(properties, rollupTargets),
      templates: [],
      defaultTemplateId: null,
    };
  };

  /** Columns the database's own published views show. */
  const showsColumn = (databaseId: string, id: string) => link.wholeDatabases || ownViews(databaseId).some((v) => v.columns.has(id));

  return { inScope, columnsOf, showsColumn, rowCells, database };
}

/** A view's settings for visitors. Its filters and sorts are already applied (`rowIds`), and may name hidden columns. */
function publicConfig(view: DatabaseViewInfo, all: DatabaseProperty[], sent: ReadonlySet<string>): ViewConfig {
  const { filters: _filters, simpleFilters: _simple, filterMode: _mode, sorts: _sorts, columns, calculations, ...config } = view.config;
  // Chosen among all the columns, not only those sent, for the view to look as it does in the app.
  if (view.type === "board") config.groupBy = boardGroupProp({ properties: all }, view)?.id ?? null;
  if (view.type === "calendar" || view.type === "timeline") config.dateProperty = calendarDateProp(all, config.dateProperty)?.id ?? null;
  for (const key of ["groupBy", "subGroupBy", "dateProperty"] as const) if (config[key] && !sent.has(config[key])) config[key] = null;
  return {
    ...config,
    ...(columns && { columns: columns.filter((c) => sent.has(c.propertyId)) }),
    ...(calculations && {
      calculations: Object.fromEntries(Object.entries(calculations).filter(([id]) => sent.has(id) && !columns?.some((c) => c.propertyId === id && c.hidden))),
    }),
  };
}

/** The databases a link reaches, with their own views and which are published: what the share window offers. */
export function linkDatabases(db: Db, link: PublicLink): PublicLinkDatabase[] {
  const root = db.select({ id: pages.id, kind: pages.kind, title: pages.title, icon: pages.icon }).from(pages).where(eq(pages.id, link.pageId)).get();
  const below = listDescendants(db, link.pageId).filter((p) => p.kind === "database" && pathBelow(db, link, p.id));
  return [...(root?.kind === "database" ? [root] : []), ...below].map((d) => {
    const views = listViews(db, d.id);
    const published = new Set(chosenViews(link, d.id, views).map((v) => v.id));
    return { id: d.id, title: d.title, icon: d.icon, views: views.map((v) => ({ id: v.id, name: v.name, type: v.type, published: published.has(v.id) })) };
  });
}

/** Whether every view named is one of the database's own, and the link reaches the database. */
export function validViewChoice(db: DbLike, link: Reach, choice: Record<string, string[]>): boolean {
  return Object.entries(choice).every(([databaseId, ids]) => {
    const path = pathBelow(db, link, databaseId);
    if (!path) return false;
    const own = new Set(listViews(db, databaseId).map((v) => v.id));
    return ids.every((id) => own.has(id));
  });
}

/**
 * The views of a database (its own, or a block's) that some open public link shows, for the people editing them. A link
 * that the policy of its page's space has turned off shows nothing.
 */
export function publishedViewIds(db: Db, databaseId: string, owner?: ViewOwner | null): string[] {
  const chain = getChain(db, databaseId);
  if (!chain.length) return [];
  const links = db
    .select()
    .from(publicLinks)
    .where(
      inArray(
        publicLinks.pageId,
        chain.map((c) => c.id),
      ),
    )
    .all()
    .filter((l) => (!l.expiresAt || l.expiresAt.getTime() > Date.now()) && pathBelow(db, l, databaseId))
    .filter((l) => featureAllowed(db, chain.find((c) => c.id === l.pageId)!.workspaceId, "publicLinks"));
  if (!links.length) return [];
  const views = listViews(db, databaseId, owner);
  const ids = new Set<string>();
  for (const link of links) {
    if (owner && !pathBelow(db, link, owner.pageId)) continue;
    for (const v of owner ? views : chosenViews(link, databaseId, views)) ids.add(v.id);
  }
  return [...ids];
}
