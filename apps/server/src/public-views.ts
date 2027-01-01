import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  applyView,
  atLeast,
  BLOCKED_FILTER_ID,
  blockedInputs,
  boardGroupProp,
  calendarDateProp,
  canGroupBy,
  cellHasValue,
  dependencyProps,
  FILTER_OPERATORS_BY_KIND,
  filterKind,
  FormulaError,
  GROUP_SETTINGS,
  groupRows,
  groupsByCategory,
  hasOptions,
  isActiveFilter,
  isOffered,
  namedRows,
  needsPage,
  viewFilters,
  localDay,
  offersOfView,
  openBlockers,
  orderedColumns,
  orderedOptions,
  PAGE_TYPE_FILTER_ID,
  parseFormula,
  relatedGroupsOf,
  walkFormula,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type PublicLinkDatabase,
  type SelectOption,
  type ViewConfig,
  type ViewContext,
  type ViewFilter,
  type ViewOffers,
  type ViewOwner,
} from "@nibloft/shared";
import { isLinkColumn, itemMarkOf, type ItemMarks } from "@nibloft/shared/link-kinds";
import { arrangePage } from "@nibloft/shared/page-arrangement";
import { canControl } from "@nibloft/shared/show-when";
import type { ProseMirrorNode } from "./collab.js";
import type { Db, DbLike } from "./db/index.js";
import { databaseViews, pages, publicLinks, users } from "./db/schema.js";
import {
  addImagePreviews,
  canReadAs,
  collectPeople,
  columnsToCompute,
  databaseVersion,
  enrichRows,
  getRowPage,
  listProperties,
  listRowPages,
  listViews,
  namedInFilters,
  orderingColumns,
  toRow,
  wholeOrNothing,
  type CanRead,
  type ProjectRow,
} from "./databases.js";
import { inTurn, turnNow } from "./formula-turns.js";
import { addKeys, onlyKeys } from "./item-keys.js";
import { getPageMeta, listDescendants, type PageMeta } from "./pages.js";
import { getChain, getPageRole, isTrashed, pageRolesForReaders, roleFromChain, type ChainEntry } from "./permissions.js";
import { isExpired } from "./public-access.js";
import { publicPresentation } from "./public-presentation.js";
import { storedPresentation } from "./stored-presentation.js";
import { featureAllowed, featureSetting } from "./sharing-policy.js";
import { inlineSyncedBlocks, shows } from "./synced-blocks.js";

/**
 * What a public link publishes of the databases it reaches. Every public route asks here, so that a row or a column
 * left out of the published views is left out everywhere: the database, the row's page and what is under it, its
 * files and its surfaces.
 *
 * A link publishes views, not databases (unless `wholeDatabases` says otherwise). A row is published when a
 * published view shows it; a column of that row when one of the views showing the row shows the column. Views are
 * read as the person who made the link sees them ("me" is them), on the server, and visitors get the result.
 * Of a database that person has no role on any more, nothing is published (`authorLost`): what its filters were there to
 * leave out could no longer be told. Somebody who has one and saves the link's settings takes it over (`takesOver`), also
 * when the author's account is gone.
 */

export type PublicLink = typeof publicLinks.$inferSelect;
type Reach = Pick<PublicLink, "pageId" | "includeSubpages">;

/**
 * Pages from `pageId` up to the link's own page (left out), or null when the link doesn't reach the page. The routes have
 * asked whether the space of the link's own page allows public links; a page below it can belong to another space in old
 * data, and then that space's owner decides (`allows`).
 */
function pathBelow(
  db: DbLike,
  link: Reach,
  pageId: string,
  allows = (workspaceId: string): boolean => featureAllowed(db, workspaceId, "publicLinks"),
): ChainEntry[] | null {
  const chain = getChain(db, pageId);
  const root = chain.findIndex((c) => c.id === link.pageId);
  if (root < 0 || isTrashed(chain) || chain.some((entry) => entry.template)) return null;
  if (chain[0]!.workspaceId !== chain[root]!.workspaceId && !allows(chain[0]!.workspaceId)) return null;
  const below = chain.slice(0, root);
  if (link.includeSubpages) return below;
  // Without subpages: the rows of a database, and the databases embedded in a page, which are part of its content.
  const ok = below.every((c) => c.kind === "row" || c.kind === "block" || (c.kind === "database" && c.parentId !== null && embeds(db, c.parentId, c.id)));
  return ok ? below : null;
}

/** Whether a page that somebody makes below this one is public at once: it or one above it has a link that works and shows all subpages. */
export function isPublicWithSubpages(db: DbLike, pageId: string): boolean {
  const chain = getChain(db, pageId);
  if (isTrashed(chain) || chain.some((entry) => entry.template)) return false;
  return chain.some(({ id, workspaceId }) => {
    const link = db.select().from(publicLinks).where(eq(publicLinks.pageId, id)).get();
    return !!link?.includeSubpages && !isExpired(link) && featureAllowed(db, workspaceId, "publicLinks");
  });
}

/** Whether the page's content has a block of the database; with `blockId`, that very linked view. */
function embeds(db: DbLike, pageId: string, databaseId: string, blockId?: string): boolean {
  const p = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
  const walk = (n: ProseMirrorNode | null | undefined): boolean =>
    !!n &&
    ((n.type === "databaseBlock" && n.attrs?.pageId === databaseId && (blockId === undefined || n.attrs.linkId === blockId)) || (n.content ?? []).some(walk));
  return walk(p?.content as ProseMirrorNode | null);
}

/** The database's own views the link publishes: those chosen, or all of them when nothing was chosen for it. */
function chosenViews<T extends { id: string }>(link: PublicLink, databaseId: string, views: T[]): T[] {
  const chosen = link.wholeDatabases ? undefined : link.views[databaseId];
  return chosen ? views.filter((v) => chosen.includes(v.id)) : views;
}

/**
 * Columns a view shows: those not hidden, and those it needs to group its rows or place them in time. One that only its
 * condition hides (`auto`) is published where the condition holds: on the page of such a row. The view itself still hides it.
 */
export function shownColumns(view: DatabaseViewInfo, properties: DatabaseProperty[]): Set<string> {
  const { config, type } = view;
  const shown = new Set(
    orderedColumns(properties, config.columns).flatMap(({ prop, col }) => (col.hidden && !col.auto && prop.type !== "title" ? [] : [prop.id])),
  );
  const grouped = (id: string | null | undefined) => properties.find((p) => p.id === id && canGroupBy(p.type))?.id;
  const placed = type === "calendar" || type === "timeline" ? calendarDateProp(properties, config.dateProperty)?.id : undefined;
  const groups =
    type === "board" ? [boardGroupProp({ properties }, view)?.id, grouped(config.subGroupBy)] : type === "calendar" ? [] : [grouped(config.groupBy)];
  for (const id of [placed, ...groups]) if (id) shown.add(id);
  return shown;
}

/** Whether whoever made the link has no role on the database any more. Without an author, a link shows what it reaches itself. */
const authorLost = (db: DbLike, link: Pick<PublicLink, "createdBy">, databaseId: string): boolean =>
  !!link.createdBy && !atLeast(getPageRole(db, link.createdBy, databaseId), "viewer");

/**
 * Whether a column is worked out from a relation to a database that can't be read: its cells are then empty for every
 * row, and a filter on them no longer tells those it was there to leave out. Follows what the evaluation reads
 * (`database-evaluation.ts`): the columns of the row, and those of the rows it is related to. Columns can share a name,
 * so a formula counts as reading every column of that name.
 */
function readsHidden(db: DbLike, properties: DatabaseProperty[], canRead: CanRead): (prop: DatabaseProperty) => boolean {
  const known = new Map<string, DatabaseProperty[]>();
  const columnsOf = (databaseId: string) => {
    let columns = known.get(databaseId);
    if (!columns) known.set(databaseId, (columns = listProperties(db, databaseId)));
    return columns;
  };
  return (filtered) => {
    const seen = new Set<DatabaseProperty>();
    const visit = (prop: DatabaseProperty, columns: DatabaseProperty[]): boolean => {
      if (seen.has(prop)) return false;
      seen.add(prop);
      const { databaseId, relationPropertyId, targetPropertyId, expression } = prop.config;
      const related = columns !== properties;
      /** Whether a column of the rows that `relation` names is worked out from what can't be read. */
      const throughRelation = (relation: DatabaseProperty, reads: (target: DatabaseProperty) => boolean) => {
        const target = relation.type === "relation" && relation.config.databaseId;
        return !!target && columnsOf(target).some((p) => reads(p) && visit(p, columnsOf(target)));
      };
      // Of a database read in part, some of what a filter asks about is missing too.
      if (prop.type === "relation") return !!databaseId && canRead.grants(databaseId) !== true;
      // Of a related row, neither its rollups nor the rows it names in turn are worked out, and a rollup of a relation is empty.
      if (prop.type === "rollup" && !related)
        return columns.some(
          (p) =>
            p.id === relationPropertyId && (visit(p, columns) || throughRelation(p, (target) => target.id === targetPropertyId && target.type !== "relation")),
        );
      if (prop.type !== "formula" || !expression?.trim()) return false;
      const names = namesIn(expression);
      if (!names) return true;
      const own = columns.filter((p) => names.own.has(p.name));
      return own.some((p) => visit(p, columns)) || (!related && own.some((p) => throughRelation(p, (target) => names.related.has(target.name))));
    };
    return visit(filtered, properties);
  };
}

/** Columns a formula reads, of its own row and of related ones. Null for one that can't be read: it only gives errors. */
function namesIn(expression: string): { own: Set<string>; related: Set<string> } | null {
  const names = { own: new Set<string>(), related: new Set<string>() };
  try {
    walkFormula(parseFormula(expression), (node) => {
      if (node.type === "prop") names[node.of ? "related" : "own"].add(node.name);
    });
  } catch (err) {
    if (err instanceof FormulaError) return null;
    throw err;
  }
  return names;
}

/**
 * Rows of a view, in its order. The app ignores a filter whose column is gone, or has a type its condition doesn't fit
 * any more, and "is not" an option that was deleted, a person in a column that became text, or a row of a database that
 * can't be read any more (`unreadable`), is true of every row. Here that would publish the rows the filter was there to
 * leave out: it lets no row through. (What a limit kept from being computed lets none through either: `undecided`.)
 * A filter on exact rows works while each of them is there and can be read (`named`), "this page" included.
 */
function rowsShown(
  db: Db,
  ctx: ViewContext,
  config: ViewConfig,
  now: Date,
  unreadable: (prop: DatabaseProperty) => boolean,
  named: ViewContext["related"],
): DatabaseRow[] {
  const isPerson = (value: ViewFilter["value"]) =>
    value === "me" ||
    !!db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, String(value)))
      .get();
  const works = (f: ViewFilter) => {
    if (f.propertyId === PAGE_TYPE_FILTER_ID) return true;
    if (f.propertyId === BLOCKED_FILTER_ID) {
      const blockedBy = dependencyProps(ctx.properties)?.blockedBy;
      return !!blockedBy && !unreadable(blockedBy) && isActiveFilter(f, ctx);
    }
    const prop = ctx.properties.find((p) => p.id === f.propertyId);
    if (!prop || unreadable(prop) || !FILTER_OPERATORS_BY_KIND[filterKind(prop, ctx)].includes(f.operator)) return false;
    if (f.rowIds) {
      const inTarget = (id: string) => Object.hasOwn(named, id) && named[id]!.databaseId === prop.config.databaseId;
      return isActiveFilter(f, ctx) && !!namedRows(f, ctx.page)?.every(inTarget);
    }
    // On categories: only while the column is a status.
    if (f.categories) return isActiveFilter(f, ctx);
    if (["text", "url", "email", "phone"].includes(prop.type) && f.operator === "not_contains" && isPerson(f.value)) return false;
    return !hasOptions(prop.type) || !f.value || !!prop.config.options?.some((o) => o.id === f.value);
  };
  if (config.simpleFilters?.some((f) => !works(f)) || config.filters?.some((f) => f.rowIds && !works(f))) return [];
  const filters = config.filters?.filter(works) ?? [];
  // With "or", the other filters still say what the view shows (not beside one on exact rows that are gone).
  if (filters.length < (config.filters?.length ?? 0) && !(config.filterMode === "or" && filters.some((f) => isActiveFilter(f, ctx)))) return [];
  return applyView(ctx, { ...config, filters }, now);
}

/** The rows a relation cell names, among those the reader may know of. */
const cellIds = (row: Pick<DatabaseRow, "values">, propertyId: string) => (row.values[propertyId] as string[] | null | undefined) ?? [];

/**
 * The related rows a view's relations are grouped by, as whoever made the link sees them. With conditions that no longer
 * work there are none, as with the filters of a view (`rowsShown`).
 */
function relatedGroupsIn(
  db: Db,
  hostId: string,
  view: DatabaseViewInfo,
  { properties, canRead, author, now }: { properties: DatabaseProperty[]; canRead: CanRead; author: string | null; now: Date },
): Record<string, RelatedKeys> {
  const groups: Record<string, RelatedKeys> = {};
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    const prop = properties.find((p) => p.id === view.config[axis] && p.type === "relation");
    const databaseId = prop?.config.databaseId;
    if (!prop || !databaseId || view.type !== "board") continue;
    const chosen = relatedGroupsOf(view, axis);
    const rows = canRead(databaseId) ? listRowPages(db, databaseId).filter((row) => canRead.row(databaseId, row.id)) : [];
    if (typeof chosen !== "object") {
      groups[prop.id] = { ids: new Set(rows.map((row) => row.id)), only: false };
      continue;
    }
    const theirs = listProperties(db, databaseId);
    const all = rows.map((row) => toRow(row, theirs));
    const { related, rollupTargets, undecided } = enrichRows(db, theirs, all, canRead, { pass: "published", columns: columnsToCompute(theirs, orderingColumns(chosen)) });
    const ctx: ViewContext = { properties: theirs, rows: all, people: collectPeople(db, theirs, all, rollupTargets), related, rollupTargets, me: author, undecided };
    const lost = (!author && chosen.filters.some((f) => f.value === "me")) || canRead.grants(databaseId) !== true;
    const shown = lost ? [] : rowsShown(db, ctx, chosen, now, readsHidden(db, theirs, canRead), related);
    groups[prop.id] = { ids: new Set(shown.map((row) => row.id)), only: true };
  }
  return groups;
}

interface EvaluatedView {
  view: DatabaseViewInfo;
  /** Rows of the view, in its order. */
  rowIds: string[];
  columns: Set<string>;
  /** By the relation columns it is grouped by. */
  groups: Record<string, RelatedKeys>;
  /** What its filters say of the options offered in it. */
  offers: ViewOffers;
}

/** The related rows that are groups of a view, in order. `only`: a row in none of them isn't shown. */
interface RelatedKeys {
  ids: ReadonlySet<string>;
  only: boolean;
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

/** Which rows a link shows must be worked out first, in a read of its own: files are given out without one. */
export class ViewsNeeded extends Error {
  constructor(readonly databaseId: string) {
    super();
  }
}

function evaluateViews(db: Db, link: PublicLink, databaseId: string, reachable: CanRead): Map<string, EvaluatedView> {
  // Asked at each visit, before what was worked out for an earlier one.
  if (authorLost(db, link, databaseId)) return new Map();
  const author = link.createdBy;
  // Without an author any more, only what the link itself reaches.
  const canRead: CanRead = author ? canReadAs(db, author) : reachable;
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const key = `${databaseId}:${author ?? link.token}`;
  // The day: filters such as "this week" move with it.
  const now = new Date(turnNow());
  const version = `${databaseVersion(db, { id: databaseId }, "viewer", canRead)}${localDay(now)}`;
  const known = cache.get(key);
  if (known?.version === version) {
    cache.delete(key);
    cache.set(key, known);
    return known.views;
  }
  if (!inTurn()) throw new ViewsNeeded(databaseId);

  const properties = listProperties(db, databaseId);
  const rows = listRowPages(db, databaseId).map((r) => toRow(r, properties));
  const all = db
    .select({ ownerPageId: databaseViews.ownerPageId, ownerBlockId: databaseViews.ownerBlockId })
    .from(databaseViews)
    .where(eq(databaseViews.databaseId, databaseId))
    .all();
  const owners = new Map(all.map((o) => [`${o.ownerPageId}:${o.ownerBlockId}`, o]));
  const placed = [...owners.values()].flatMap(({ ownerPageId, ownerBlockId }) =>
    listViews(db, databaseId, ownerPageId && ownerBlockId ? { pageId: ownerPageId, blockId: ownerBlockId } : null).map((view) => ({ view, page: ownerPageId })),
  );
  const saved = placed.map(({ view }) => view);
  // Only what the views are filtered and sorted by: what else the database computes has no say in which rows they show.
  const columns = columnsToCompute(properties, saved.flatMap((view) => orderingColumns(view.config)));
  const { related, rollupTargets, undecided } = enrichRows(db, properties, rows, canRead, { pass: "published", columns });
  const people = collectPeople(db, properties, rows, rollupTargets);
  const ctx: ViewContext = { properties, rows, people, related, rollupTargets, me: author, undecided };
  const views = new Map<string, EvaluatedView>();
  const unreadable = readsHidden(db, properties, canRead);
  for (const { view, page } of placed) {
    // "Me" is nobody once the author's account is gone: a view that asks for them shows nothing.
    const lost = !author && viewFilters(view.config).some((f) => f.value === "me");
    const named = { ...related, ...namedInFilters(db, properties, [view], canRead, related, page && needsPage(view.config) ? page : undefined) };
    const shown = lost ? [] : rowsShown(db, { ...ctx, page }, view.config, now, unreadable, named);
    const groups = relatedGroupsIn(db, databaseId, view, { properties, canRead, author, now });
    // A row in none of the columns a board shows isn't on it.
    const inGroups = (row: DatabaseRow) => Object.entries(groups).every(([id, { ids, only }]) => !only || !cellIds(row, id).length || cellIds(row, id).some((key) => ids.has(key)));
    const columns = shownColumns(view, properties);
    views.set(view.id, { view, rowIds: shown.filter(inGroups).map((r) => r.id), columns, groups, offers: offersOfView({ ...ctx, page }, view.config) });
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

/**
 * A column's settings without what they would tell of the others: a formula names the columns it reads, a meaning what the
 * column is used for, an ID column where its keys come from, and an option what it is offered for. Without its key a row then shows the
 * number alone: the prefix the column had before would make up a key. `tells`: which options visitors get; all of them without it.
 */
function publicProperty(p: DatabaseProperty, tells: (option: SelectOption) => boolean = () => true): DatabaseProperty {
  const { button: _button, expression: _expression, meaning: _meaning, numberBy, ...config } = p.config;
  if (numberBy) delete config.prefix;
  if (config.options) config.options = config.options.filter(tells).map(({ when: _when, ...option }) => option);
  return { ...p, config };
}

/** The values in a column's cells, one by one: options, people, and what a rollup lists. */
function valuesIn(rows: { values: DatabaseRow["values"] }[], id: string): Set<unknown> {
  return new Set(
    rows.flatMap(({ values }) => {
      const value = values[id];
      return (value && typeof value === "object" && "values" in value && "kind" in value ? value.values : [value]).flat();
    }),
  );
}

/** A cell as visitors get it: the error of a formula, or of those a rollup lists, names columns too. */
function publicCell(value: CellValue): CellValue {
  if (!value || typeof value !== "object" || !("kind" in value)) return value;
  if (value.kind === "error") return { kind: "error", value: "" };
  return value.kind === "list" && "values" in value ? { ...value, values: value.values.map(publicCell) } : value;
}

/**
 * What a link publishes, worked out as it is asked for and kept for the time of one request. `managed` is called when
 * the answer depends on another space than that of the link's own page (synced blocks, pages below in old data) whose
 * policy speaks of public links.
 */
export function publicationOf(db: Db, link: PublicLink, projectRow: ProjectRow, managed: () => void) {
  const settings = new Map<string, boolean | undefined>();
  /** What the owner of a space says of public links, looked up once. */
  const settingOf = (workspaceId: string) => {
    if (!settings.has(workspaceId)) settings.set(workspaceId, featureSetting(db, workspaceId, "publicLinks"));
    return settings.get(workspaceId);
  };
  /** Whether another space than that of the link's own page lets its pages be published. */
  const allows = (workspaceId: string): boolean => {
    const setting = settingOf(workspaceId);
    if (setting) managed();
    return setting !== false;
  };

  const paths = new Map<string, ChainEntry[] | null>();
  const pathOf = (id: string) => {
    let path = paths.get(id);
    if (path === undefined) paths.set(id, (path = pathBelow(db, link, id, allows)));
    return path;
  };
  /** The page is under the link's page (whether or not the rows on the way are published). */
  const reachable = (id: string) => pathOf(id) !== null;

  const wholes = new Map<string, boolean>();
  /** Whether every row and column of the database is published, whatever its views show. */
  const whole = (databaseId: string): boolean => {
    let all = wholes.get(databaseId);
    if (all === undefined) wholes.set(databaseId, (all = link.wholeDatabases && !authorLost(db, link, databaseId)));
    return all;
  };

  const evaluated = new Map<string, Map<string, EvaluatedView>>();
  const viewsOf = (databaseId: string) => {
    let views = evaluated.get(databaseId);
    if (!views) evaluated.set(databaseId, (views = evaluateViews(db, link, databaseId, wholeOrNothing(reachable))));
    return views;
  };
  const pick = (databaseId: string, views: { id: string }[]) => {
    const known = viewsOf(databaseId);
    return views.flatMap((v) => known.get(v.id) ?? []);
  };
  const ownViews = (databaseId: string) => pick(databaseId, chosenViews(link, databaseId, listViews(db, databaseId)));

  /**
   * Whether the link publishes what is placed on the page: not on a row's page, nor in a synced block that no such page
   * shows any more (its hidden page stays where the block was made).
   */
  const publishesPlaced = (pageId: string, seen: string[] = []): boolean => {
    const path = pathOf(pageId);
    if (!path || path.some((c) => c.kind === "row") || seen.includes(pageId)) return false;
    if (path[0]?.kind !== "block") return true;
    const showsIt = (id: string, content: unknown) => !!content && shows(content as ProseMirrorNode, pageId) && publishesPlaced(id, [...seen, pageId]);
    const contentOfPage = (id: string) => db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, id)).get()?.content;
    // Most often where it was made; only then is every page looked through.
    const host = path[1]?.id ?? link.pageId;
    if (showsIt(host, contentOfPage(host))) return true;
    return db
      .select({ id: pages.id, content: pages.contentJson })
      .from(pages)
      .where(and(isNull(pages.deletedAt), sql`instr(${pages.contentJson}, ${pageId}) > 0`))
      .all()
      .some((p) => showsIt(p.id, p.content));
  };

  const publishing = new Map<string, EvaluatedView[]>();
  /**
   * The views that publish rows of a database: its own published views, and its views placed on published pages and in
   * the synced blocks these show, while their block is there (asking for the views of any block makes them).
   * Views placed on a row's page publish nothing more: whether that row is published may depend on this very answer.
   */
  const publishingViews = (databaseId: string): EvaluatedView[] => {
    let views = publishing.get(databaseId);
    if (!views) {
      const placed = db
        .select({ id: databaseViews.id, pageId: databaseViews.ownerPageId, blockId: databaseViews.ownerBlockId })
        .from(databaseViews)
        .where(and(eq(databaseViews.databaseId, databaseId), isNotNull(databaseViews.ownerPageId), isNull(databaseViews.orphanedAt)))
        .all()
        .filter((v) => publishesPlaced(v.pageId!) && embeds(db, v.pageId!, databaseId, v.blockId!));
      publishing.set(databaseId, (views = [...ownViews(databaseId), ...pick(databaseId, placed)]));
    }
    return views;
  };
  const published = new Map<string, Published>();
  const rowsIn = (databaseId: string): Published => {
    let rows = published.get(databaseId);
    if (!rows) published.set(databaseId, (rows = rowsOf(publishingViews(databaseId))));
    return rows;
  };

  /** True if the link publishes the page: it reaches it, and every row on the way is published. */
  const inScope = (pageId: string): boolean => {
    const path = pathOf(pageId);
    if (!path) return false;
    return path.every((c) => c.kind !== "row" || !c.parentId || whole(c.parentId) || rowsIn(c.parentId).has(c.id));
  };

  /**
   * Synced blocks are published with the page that shows them when their content is part of what the link publishes,
   * or when whoever made the link can read it: someone who can edit the page can't publish content they can't see.
   * Neither is enough where the owner of the space the content lives in has turned public links off: it is then left out
   * like content that can't be read, with the linked views in it. Each block and each space is looked up once.
   */
  const verdicts = new Map<string, boolean>();
  const syncedPublished = (id: string): boolean => {
    let verdict = verdicts.get(id);
    if (verdict === undefined) verdicts.set(id, (verdict = decideSynced(id)));
    return verdict;
  };
  const decideSynced = (id: string): boolean => {
    const chain = getChain(db, id);
    if (!chain.length || isTrashed(chain)) return false;
    const setting = settingOf(chain[0]!.workspaceId);
    if (setting === false) return false;
    if (!inScope(id) && !(link.createdBy && atLeast(roleFromChain(db, link.createdBy, chain), "viewer"))) return false;
    if (setting !== undefined) managed();
    return true;
  };

  /**
   * A page's content with that of its synced blocks. The views of a linked view in a synced block belong to the synced
   * block's hidden page. Visitors only know the page they are on, which may hold a copy of the block with the same
   * `linkId`: blocks from a synced block get a name of their own, `found` telling what it stands for.
   */
  const contentOf = (content: ProseMirrorNode, found?: (name: string, databaseId: unknown, owner: ViewOwner) => void) =>
    inlineSyncedBlocks(db, content, syncedPublished, [], (block, pageId) => {
      const blockId = block.type === "databaseBlock" && block.attrs?.linkId;
      if (typeof blockId !== "string") return block;
      const name = createHash("sha256").update(`${pageId}:${blockId}`).digest("hex").slice(0, 32);
      found?.(name, block.attrs!.pageId, { pageId, blockId });
      return { ...block, attrs: { ...block.attrs, linkId: name } };
    });

  /** Whose views a block of a published page shows, or null when the page doesn't show the block. */
  const ownerOf = (databaseId: string, { pageId, blockId }: ViewOwner): ViewOwner | null => {
    if (!inScope(pageId)) return null;
    if (embeds(db, pageId, databaseId, blockId)) return { pageId, blockId };
    const page = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
    let owner: ViewOwner | null = null;
    if (page?.content)
      contentOf(page.content as ProseMirrorNode, (name, id, source) => {
        if (name === blockId && id === databaseId) owner = source;
      });
    return owner;
  };

  const documents = new Map<string, ReturnType<typeof storedPresentation>["document"]>();
  const documentOf = (databaseId: string) => {
    let document = documents.get(databaseId);
    if (document === undefined) documents.set(databaseId, (document = storedPresentation(db, databaseId).document));
    return document;
  };
  /**
   * Columns that the presentation document hides on a row: by a condition, of the column, its section or the layout, or always
   * ("never"). Unlike in the app they are not sent, on the row's page and in tables alike, nor read by the formulas and
   * rollups that are. Which rows a view shows and in what order is still worked out with them (`evaluateViews`): its
   * author chose that, and it was so before the page was arranged. Nothing that is sent names their values.
   * `values`: the cells as they are stored, before what visitors can't see is taken out.
   */
  const hiddenOf = (databaseId: string, properties: DatabaseProperty[], values: DatabaseRow["values"]): ReadonlySet<string> => {
    const document = documentOf(databaseId);
    const { hidden } = document ? arrangePage({ document, properties, values, gone: false }) : { hidden: [] };
    return new Set(hidden.flatMap(({ propertyId, reason }) => (reason === "empty" ? [] : [propertyId])));
  };
  /**
   * Whether a hidden column holds when a row was made or last changed: the row then says neither. A row nobody has changed
   * was last edited when it was made, so one of the two would tell the other.
   */
  const hidesTimes = (properties: DatabaseProperty[], hidden: ReadonlySet<string>) =>
    properties.some((p) => (p.type === "created_time" || p.type === "last_edited_time") && hidden.has(p.id));
  /** Whether visitors learn when a row was made and changed. Of a link to views, only the columns say so. */
  const showsTimes = (databaseId: string, page: Parameters<typeof toRow>[0]): boolean => {
    if (!link.wholeDatabases) return false;
    if (!documentOf(databaseId)) return true;
    const all = listProperties(db, databaseId);
    return !hidesTimes(all, hiddenOf(databaseId, all, toRow(page, all).values));
  };
  const concealIn =
    (sourceId: string): ProjectRow =>
    (row, properties, databaseId = sourceId) => {
      for (const id of hiddenOf(databaseId, properties, row.values)) row.values[id] = null;
      projectRow(row, properties, databaseId);
    };

  /** Columns published of a row, or null for all of them (whole databases, and a row shared by its own link that shows them). */
  const columnsOf = (databaseId: string, rowId: string): ReadonlySet<string> | null => {
    // Asked for each file on a row: worked out once.
    const known = columnsAtRows.get(rowId);
    if (known !== undefined) return known;
    const columns = columnsAt(databaseId, rowId);
    columnsAtRows.set(rowId, columns);
    return columns;
  };
  const columnsAtRows = new Map<string, ReadonlySet<string> | null>();
  const columnsAt = (databaseId: string, rowId: string): ReadonlySet<string> | null => {
    const columns = whole(databaseId)
      ? null
      : rowId !== link.pageId
        ? (rowsIn(databaseId).get(rowId) ?? new Set<string>())
        : getPageMeta(db, rowId)?.propertiesView === "hidden"
          ? new Set<string>()
          : null;
    // The row and its columns are read only when there is a document.
    if (columns?.size === 0 || !documentOf(databaseId)) return columns;
    const page = getRowPage(db, databaseId, rowId);
    if (!page) return columns;
    const all = listProperties(db, databaseId);
    const hidden = hiddenOf(databaseId, all, toRow(page, all).values);
    return hidden.size ? new Set([...(columns ?? all.map((p) => p.id))].filter((id) => !hidden.has(id))) : columns;
  };

  // Relations, rollups and formulas count published rows only.
  const canRead: CanRead = Object.assign((id: string) => inScope(id), {
    row: (databaseId: string, rowId: string) => whole(databaseId) || rowsIn(databaseId).has(rowId),
    // What a visitor gets of the columns is cut down here (`publicProperty`), whatever part of the rows is published.
    grants: (databaseId: string) => inScope(databaseId),
    part: () => null,
    page: (id: string) => inScope(id),
    // Nobody tells a visitor what an option is offered for.
    knows: () => false,
    visitor: true as const,
  });

  /** Related rows named by the cells that are sent, and no others. */
  const relatedIn = (rows: { values: Record<string, CellValue> }[], related: DatabaseData["related"]) => {
    const kept: DatabaseData["related"] = {};
    const visit = (value: unknown): void => {
      if (typeof value === "string") {
        if (!Object.hasOwn(related, value)) return;
        const { keys, ...row } = related[value]!;
        const shown = keys && onlyKeys(keys, (id) => columnsOf(row.databaseId!, value)?.has(id) ?? true);
        kept[value] = { ...row, ...(shown && { keys: shown }) };
      } else if (value && typeof value === "object") for (const v of Object.values(value)) visit(v);
    };
    for (const row of rows) visit(row.values);
    return kept;
  };
  type Cells = { values: DatabaseRow["values"] }[];
  /**
   * Whether a visitor may get to know an option that no row has: one for some rows only is told of where they can read a row
   * that it is offered for. Where the column is gone that said so, nobody can tell. `all`: the columns of its database.
   */
  const isTold = ({ when }: SelectOption, all: DatabaseProperty[], rows: Cells): boolean => {
    if (!when) return true;
    const column = all.find((p) => p.id === when.propertyId);
    if (!column || !canControl(column.type)) return false;
    const { databaseId } = column.config;
    if (column.type === "relation") return !!databaseId && canRead(databaseId) && when.isAnyOf.some((id) => canRead.row(databaseId, id));
    const values = valuesIn(rows, column.id);
    return column.type === "checkbox" || when.isAnyOf.some((id) => values.has(id));
  };
  const named = (rows: Cells, id: string, all: DatabaseProperty[]) => {
    const used = valuesIn(rows, id);
    return (option: SelectOption) => used.has(option.id) || (link.wholeDatabases && isTold(option, all, rows));
  };
  /** Columns as visitors get them: their place says nothing of those left out. */
  const columnsIn = (properties: DatabaseProperty[], rows: Cells, all: DatabaseProperty[]) =>
    properties.map((p, position) => ({ ...publicProperty(p, named(rows, p.id, all)), position }));
  const targetsIn = (properties: DatabaseProperty[], targets: DatabaseData["rollupTargets"], rows: Cells) =>
    Object.fromEntries(
      properties
        .filter((p) => p.id in targets)
        .map((p) => [p.id, targets[p.id] ? { ...publicProperty(targets[p.id]!, named(rows, p.id, [])), name: "", position: 0 } : null]),
    );
  const only = (values: DatabaseRow["values"], columns: (id: string) => boolean) =>
    Object.fromEntries(Object.entries(values).flatMap(([id, value]) => (columns(id) ? [[id, publicCell(value)]] : [])));

  /**
   * A row's page: how it is arranged, and the cells to show there, only those with a value when the page shows no others. Without
   * the links to other rows of the database, which have a section of their own that isn't public; tables show them. `text`: whether
   * there is one to show.
   */
  const rowPage = (databaseId: string, page: Parameters<typeof toRow>[0] & Pick<PageMeta, "propertiesView">, body: { typed: boolean; text: boolean }) => {
    const all = listProperties(db, databaseId);
    const columns = columnsOf(databaseId, page.id);
    const row = toRow(page, all);
    const input = { document: documentOf(databaseId), properties: all, values: { ...row.values }, typed: body.typed, hasText: body.text };
    // Properties the page doesn't show are not sent.
    if (page.propertiesView === "hidden") return { ...publicPresentation({ ...input, published: () => false, hasValue: undefined }), row: null };
    const { related, rollupTargets } = enrichRows(db, all, [row], canRead, { project: concealIn(databaseId) });
    const open = new Set(
      all
        .filter((p) => (!columns || columns.has(p.id)) && !isLinkColumn(p) && (page.propertiesView !== "filled" || cellHasValue(p, row.values[p.id])))
        .map((p) => p.id),
    );
    // A value visitors don't get (a link to a row that isn't published) counts as none.
    const presentation = publicPresentation({ ...input, published: (id) => open.has(id), hasValue: (p) => cellHasValue(p, row.values[p.id]) });
    // Only what the page shows is sent: not the name of one that is there "when filled", and empty.
    const placed = new Set(
      presentation.layout.tabs.flatMap(({ main, side }) => [...main, ...side].flatMap((one) => (one.kind === "text" ? [] : one.propertyIds))),
    );
    const properties = all.filter((p) => placed.has(p.id) || p.type === "title");
    const shown = new Set(properties.map((p) => p.id));
    const cells = [{ values: only(row.values, (id) => shown.has(id)) }];
    return {
      ...presentation,
      row: {
        properties: columnsIn(properties, cells, all),
        values: cells[0]!.values,
        keys: onlyKeys(row.keys, (id) => shown.has(id)),
        related: relatedIn(cells, related),
        rollupTargets: targetsIn(properties, rollupTargets, cells),
      },
    };
  };

  /**
   * What links in a text show of these pages beside their titles: the key and the status of the items among them, as the
   * tables and pages of the link show them. Of a page it doesn't publish, nothing.
   */
  const itemMarks = (ids: Iterable<string>): ItemMarks => {
    const marks: ItemMarks = {};
    for (const id of new Set(ids)) {
      const databaseId = inScope(id) ? getPageMeta(db, id)?.parentId : undefined;
      // Nothing for a page that is no row.
      const page = databaseId ? getRowPage(db, databaseId, id) : undefined;
      if (!databaseId || !page) continue;
      const all = listProperties(db, databaseId);
      const row = toRow(page, all);
      addKeys(db, all, [row], canRead);
      const columns = columnsOf(databaseId, id);
      const mark = itemMarkOf(
        all.flatMap((p) => (!columns || columns.has(p.id) ? [publicProperty(p)] : [])),
        row,
      );
      if (mark) marks[id] = mark;
    }
    return marks;
  };

  /**
   * What the rows wait for, as far as the cells sent say so: that a row is blocked by another one, and that this one isn't
   * done. Whoever makes the page can't tell from the columns there: which one says "done" may not be among them.
   */
  const blockersIn = (all: DatabaseProperty[], rows: DatabaseRow[]): DatabaseData["blockers"] => {
    const [, done] = blockedInputs(all);
    if (!done) return undefined;
    const blocked = [...openBlockers(all, rows)].flatMap(([id, open]) => {
      const told = open.filter((row) => done in row.values).map((row) => row.id);
      return told.length ? [[id, told] as const] : [];
    });
    // Nothing is said when there is none: that would tell of a column that isn't published.
    return blocked.length ? Object.fromEntries(blocked) : undefined;
  };

  /** A database as visitors get it, with its own published views or those of a block (`shown`) on a published page. */
  const database = (meta: PageMeta, shown?: ViewOwner | null): DatabaseData => {
    const all = listProperties(db, meta.id);
    const owner = shown && ownerOf(meta.id, shown);
    const placed = owner ? listViews(db, meta.id, owner) : [];
    const views = placed.length ? pick(meta.id, placed) : ownViews(meta.id);
    const inViews = rowsOf(views);
    const everything = whole(meta.id);
    const sent = everything ? new Set(all.map((p) => p.id)) : new Set(all.filter((p) => p.type === "title").map((p) => p.id));
    // A view placed on a row's page may show columns that no published view does.
    const publishedColumns = new Set(publishingViews(meta.id).flatMap((view) => [...view.columns]));
    if (!everything) for (const view of views) for (const id of view.columns) if (publishedColumns.has(id)) sent.add(id);
    const properties = all.filter((p) => sent.has(p.id));

    const allowed = everything ? null : rowsIn(meta.id);
    const rows = listRowPages(db, meta.id)
      .filter((r) => !allowed || (inViews.has(r.id) && allowed.has(r.id)))
      .map((r) => toRow(r, all));
    if (views.some(({ view }) => view.type === "gallery")) addImagePreviews(db, rows);
    const hidden = new Map(rows.map((row) => [row.id, hiddenOf(meta.id, all, row.values)]));
    const { related, rollupTargets } = enrichRows(db, all, rows, canRead, { project: concealIn(meta.id) });
    for (const row of rows) {
      row.createdBy = null;
      if (!allowed) {
        const shown = (id: string) => !hidden.get(row.id)!.has(id);
        row.values = only(row.values, shown);
        row.keys = onlyKeys(row.keys, shown);
        if (hidesTimes(all, hidden.get(row.id)!)) row.createdAt = row.updatedAt = "";
        continue;
      }
      // When a row was made and changed are columns too: told only by those.
      row.createdAt = row.updatedAt = "";
      const shown = (id: string) => inViews.get(row.id)!.has(id) && allowed.get(row.id)!.has(id) && !hidden.get(row.id)!.has(id);
      row.values = only(row.values, shown);
      row.keys = onlyKeys(row.keys, shown);
    }
    // From the cells that are sent: also what the arrangement of a row hides says nothing here.
    const blockers = blockersIn(all, rows);
    // Hidden on every row, a column would only tell that it is there.
    const nowhere = (id: string) => rows.length > 0 && rows.every((row) => hidden.get(row.id)!.has(id));
    const columns = columnsIn(
      properties.filter((p) => !nowhere(p.id)),
      rows,
      all,
    );
    // A board has a column for each option, those without a row too: not where some row has one that isn't shown. Of a board of
    // one project, those that this project offers.
    const offered = new Map<string, { column: DatabaseProperty; ids: string[] }>();
    for (const { view, offers } of views) {
      const group = view.type === "board" ? boardGroupProp({ properties: all }, view) : undefined;
      const column = columns.find((p) => p.id === group?.id);
      if (!column || !hasOptions(column.type) || rows.some((row) => hidden.get(row.id)!.has(column.id))) continue;
      const options = orderedOptions(group!).filter((o) => isOffered(o, offers) && (!o.when || offers.only(o.when.propertyId) || isTold(o, all, rows)));
      offered.set(view.id, { column, ids: options.map(({ id }) => id) });
      const sent = new Set([...column.config.options!, ...options].map(({ id }) => id));
      column.config = publicProperty(group!, ({ id }) => sent.has(id)).config;
    }
    /** Only where the options that are sent aren't those of the board. */
    const optionGroups = (viewId: string): Pick<DatabaseViewInfo, "optionGroups"> => {
      const { column, ids } = offered.get(viewId) ?? {};
      return column && ids!.length < column.config.options!.length ? { optionGroups: ids } : {};
    };
    const ctx: ViewContext = { properties: columns, rows, people: {}, related, rollupTargets };
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      id: meta.id,
      title: meta.title,
      icon: meta.icon,
      role: "viewer",
      locked: meta.locked,
      properties: columns,
      views: views.map(({ view, rowIds, groups }, position) => {
        const shown = rowIds.flatMap((id) => byId.get(id) ?? []);
        const config = publicConfig(view, all, { ...ctx, rows: shown }, inScope);
        return { ...view, position, config, rowIds: shown.map((r) => r.id), ...publicGroups(config, groups, shown), ...optionGroups(view.id) };
      }),
      rows,
      people: {},
      related: relatedIn(rows, related),
      rollupTargets: targetsIn(columns, rollupTargets, rows),
      templates: [],
      defaultTemplateId: null,
      ...(blockers && { blockers }),
    };
  };

  /** Columns the database's own published views show. */
  const showsColumn = (databaseId: string, id: string) => whole(databaseId) || ownViews(databaseId).some((v) => v.columns.has(id));

  /** Rows shown by the views of a database that were worked out before (ViewsNeeded), unless its author lost it since. */
  const know = (databaseId: string, views: Map<string, EvaluatedView>) => {
    if (!authorLost(db, link, databaseId)) evaluated.set(databaseId, views);
  };
  return {
    know,
    viewsOf,
    inScope,
    allows,
    contentOf: (content: ProseMirrorNode) => contentOf(content),
    columnsOf,
    showsColumn,
    showsTimes,
    rowPage,
    itemMarks,
    database,
  };
}

/**
 * A view's settings for visitors, `ctx` holding what they get of it. Its filters and sorts are already applied
 * (`rowIds`), and may name hidden columns.
 */
function publicConfig(view: DatabaseViewInfo, all: DatabaseProperty[], ctx: ViewContext, published: (databaseId: string) => boolean): ViewConfig {
  const sent = new Set(ctx.properties.map((p) => p.id));
  const { filters: _filters, simpleFilters: _simple, filterMode: _mode, sorts: _sorts, relatedGroups: _groups, relatedSubGroups: _subGroups, columns, calculations, ...config } = view.config;
  // Chosen among all the columns, not only those sent, for the view to look as it does in the app.
  if (view.type === "board") config.groupBy = boardGroupProp({ properties: all }, view)?.id ?? null;
  if (view.type === "calendar" || view.type === "timeline") config.dateProperty = calendarDateProp(all, config.dateProperty)?.id ?? null;
  for (const key of ["groupBy", "subGroupBy", "dateProperty"] as const) if (config[key] && !sent.has(config[key])) config[key] = null;
  // Groups are named by their values: only those visitors see, not those of rows left out or of a column grouped by before.
  for (const by of ["groupBy", "subGroupBy"] as const) {
    const { order, collapsed: folded, categories } = GROUP_SETTINGS[by];
    const prop = ctx.properties.find((p) => p.id === config[by]);
    // Grouped by rows the link says nothing of, all are in the same group: not grouped then. A board keeps that one column.
    if (prop?.type === "relation" && !published(prop.config.databaseId ?? "") && (by === "subGroupBy" || view.type !== "board")) config[by] = null;
    const byCategory = groupsByCategory(prop, view.config, by);
    if (!byCategory) delete config[categories];
    const keys = new Set(prop && groupRows(prop, ctx.rows, ctx, null, undefined, null, byCategory).map((g) => g.key));
    for (const key of [order, folded]) if (config[key]) config[key] = config[key].filter((k) => keys.has(k));
  }
  return {
    ...config,
    ...(columns && { columns: columns.flatMap(({ auto: _auto, placed: _placed, ...c }) => (sent.has(c.propertyId) ? [c] : [])) }),
    ...(calculations && {
      calculations: Object.fromEntries(Object.entries(calculations).filter(([id]) => sent.has(id) && !columns?.some((c) => c.propertyId === id && c.hidden))),
    }),
  };
}

/** The columns of a board of related rows, for visitors: those with a card, in the order the app shows them in. */
function publicGroups(config: ViewConfig, groups: EvaluatedView["groups"], rows: DatabaseRow[]): Pick<DatabaseViewInfo, "relatedGroups"> {
  const shown: NonNullable<DatabaseViewInfo["relatedGroups"]> = {};
  for (const by of ["groupBy", "subGroupBy"] as const) {
    const id = config[by];
    if (!id || !groups[id]) continue;
    const used = new Set(rows.flatMap((row) => cellIds(row, id)));
    shown[by] = [...groups[id].ids].filter((key) => used.has(key));
  }
  return Object.keys(shown).length ? { relatedGroups: shown } : {};
}

function reachedDatabases(db: DbLike, link: Reach) {
  const root = db.select({ id: pages.id, kind: pages.kind, title: pages.title, icon: pages.icon }).from(pages).where(eq(pages.id, link.pageId)).get();
  const below = listDescendants(db, link.pageId).filter((p) => p.kind === "database" && pathBelow(db, link, p.id));
  return [...(root?.kind === "database" ? [root] : []), ...below];
}

/** The databases a link reaches, with their own views and which are published: what the share window offers. */
export function linkDatabases(db: Db, link: PublicLink): PublicLinkDatabase[] {
  return reachedDatabases(db, link).map((d) => {
    const views = listViews(db, d.id);
    const published = new Set(chosenViews(link, d.id, views).map((v) => v.id));
    return { id: d.id, title: d.title, icon: d.icon, views: views.map((v) => ({ id: v.id, name: v.name, type: v.type, published: published.has(v.id) })) };
  });
}

/**
 * Whether saving the settings makes `userId` the link's author: on a database it reaches they have a role, and its author
 * has none any more, or is gone with their account. Otherwise the link goes on as its author sees it.
 */
export function takesOver(db: DbLike, link: Reach & Pick<PublicLink, "createdBy">, userId: string): boolean {
  const author = link.createdBy;
  if (author === userId) return false;
  const ids = reachedDatabases(db, link).map((d) => d.id);
  const role = pageRolesForReaders(db, author ? [author, userId] : [userId], ids);
  return ids.some((id) => !(author && atLeast(role(author, id), "viewer")) && atLeast(role(userId, id), "viewer"));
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

/** The public links that show something of a database at this moment. */
function linksShowing(db: Db, databaseId: string) {
  const chain = getChain(db, databaseId);
  if (!chain.length) return [];
  return db
    .select()
    .from(publicLinks)
    .where(
      inArray(
        publicLinks.pageId,
        chain.map((c) => c.id),
      ),
    )
    .all()
    .filter((l) => (!l.expiresAt || l.expiresAt.getTime() > Date.now()) && pathBelow(db, l, databaseId) && !authorLost(db, l, databaseId))
    .filter((l) => featureAllowed(db, chain.find((c) => c.id === l.pageId)!.workspaceId, "publicLinks"));
}

/** Whether visitors see the views of a database that lie on this page. */
export const publishesViewsOn = (db: Db, databaseId: string, pageId: string) => linksShowing(db, databaseId).some((link) => pathBelow(db, link, pageId));

/**
 * The views of a database (its own, or a block's) that some open public link shows, for the people editing them. A link
 * that the policy of its page's space has turned off shows nothing, nor does one whose author lost the database.
 */
export function publishedViewIds(db: Db, databaseId: string, owner?: ViewOwner | null): string[] {
  const links = linksShowing(db, databaseId);
  if (!links.length) return [];
  const views = listViews(db, databaseId, owner);
  const ids = new Set<string>();
  for (const link of links) {
    if (owner && !pathBelow(db, link, owner.pageId)) continue;
    for (const v of owner ? views : chosenViews(link, databaseId, views)) ids.add(v.id);
  }
  return [...ids];
}
