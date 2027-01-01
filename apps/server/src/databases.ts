import { isDeepStrictEqual } from "node:util";
import { assertMayHaveChildren } from "./page-types.js";
import { getPageMeta } from "./pages.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  atLeast,
  VIEW_TYPES,
  type ViewType,
  COMPUTED_TYPES,
  FormulaError,
  isLimitError,
  computeFormula,
  type EvaluationInput,
  type EvaluationRelatedDatabase,
  type EvaluationRelatedRow,
  formulaReferences as formulaReferencesOf,
  parseFormula,
  type FormulaNode,
  type FormulaResult,
  valueSchema,
  defaultStatusOptions,
  hasOptions,
  isSingleOption,
  normalizeOptions,
  PEOPLE_TYPES,
  THIS_PAGE,
  filterText,
  FOUND_ROWS,
  GROUP_SETTINGS,
  viewFilters,
  searchableRow,
  searchRows,
  type FoundRow,
  type RelatedRow,
  type RollupValue,
  type ButtonConfig,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type RowTemplate,
  type DatabaseViewInfo,
  type PageRole,
  type PropertyConfig,
  type PropertyType,
  type SelectOption,
  type SentButton,
  namedOption,
  type OfferContext,
  type ViewConfig,
  type ViewOwner,
} from "@nibloft/shared";
import {
  computedColumns,
  evaluateServerDatabaseRows,
  evaluateServerRelatedFormulas,
  formulaFunctionsRevision,
  relatedFormulas,
  registeredFormulaFunction,
  UnknownFormulaFunction,
  type EvaluationRow,
  type ServerEvaluationEnvironment,
  type TakenWork,
} from "@nibloft/shared/server/database-evaluation";
import type { Db, DbLike } from "./db/index.js";
import { attachments, databaseProperties, databaseViews, pages, users } from "./db/schema.js";
import { columnName, computedCells, computingOutside, stampOf, turnNow, type Pass, type Spend } from "./formula-turns.js";
import { HttpError } from "./http.js";
import { addKeys, onlyKeys, settleKeys } from "./item-keys.js";
import { findByKey } from "./key-lookup.js";
import { databaseAccess, getChain, getPageRole, getWorkspaceRole, isTrashed, requirePageRole, type DatabaseAccess } from "./permissions.js";
import { linkRules } from "./row-rights.js";
import { pluginFormulaPolicy, requirePluginRequestPage, withPluginFormulaScope } from "./plugin-policy.js";
import { effectivePolicy, workspaceScope } from "./policy.js";
import { tidying } from "./row-changes.js";
import { knownUserIds } from "./users.js";
import type { PageMeta } from "./pages.js";
import { currentLocale, t } from "@nibloft/shared";
import { linkedRowOf, type LinkedRow } from "@nibloft/shared/link-kinds";
import { conditionsOf, narrowDatabase, readableOptions } from "@nibloft/shared/narrow-database";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { rowKeyText, type RowKeys } from "@nibloft/shared/row-keys";
import { storedPresentation } from "./stored-presentation.js";

export { DATABASE_EVALUATOR_REVISION } from "@nibloft/shared";

export type PropertyRow = typeof databaseProperties.$inferSelect;

export function toProperty(p: PropertyRow): DatabaseProperty {
  return { id: p.id, name: p.name, type: p.type as PropertyType, config: p.config as PropertyConfig, position: p.position };
}

export function listProperties(db: DbLike, databaseId: string, limit = -1): DatabaseProperty[] {
  return db
    .select()
    .from(databaseProperties)
    .where(eq(databaseProperties.databaseId, databaseId))
    .limit(limit)
    .all()
    .map(toProperty)
    .sort((a, b) => a.position - b.position);
}

/**
 * An option name in a value from the API or a preset, turned into its id for validation. Of several with that name, the one
 * that is offered there (`namedOption`).
 */
export function optionValueById(prop: DatabaseProperty, value: unknown, context: OfferContext | null = null): unknown {
  const option = (v: unknown) =>
    typeof v === "string" ? ((prop.config.options?.find((o) => o.id === v) ?? namedOption(prop, v, context))?.id ?? v) : v;
  return isSingleOption(prop.type) ? option(value) : prop.type === "multi_select" && Array.isArray(value) ? value.map(option) : value;
}

export const toViewInfo = (v: typeof databaseViews.$inferSelect): DatabaseViewInfo => ({
  id: v.id,
  name: v.name,
  type: (VIEW_TYPES as readonly string[]).includes(v.type) ? (v.type as ViewType) : "table",
  config: v.config,
  position: v.position,
});

/** A filter asks for "this page", where there is none. */
export const needsPageError = () => new HttpError(400, "view_needs_page", t("error.viewNeedsPage"));

/** Which views: those of the database itself (no owner), or those of a linked view. */
export const viewScope = (databaseId: string, owner?: ViewOwner | null) =>
  and(
    eq(databaseViews.databaseId, databaseId),
    owner ? and(eq(databaseViews.ownerPageId, owner.pageId), eq(databaseViews.ownerBlockId, owner.blockId)) : isNull(databaseViews.ownerBlockId),
  );

/** The views of a database, or with `owner` those of one of its linked views, in their order. */
export function listViews(db: DbLike, databaseId: string, owner?: ViewOwner | null, limit = -1): DatabaseViewInfo[] {
  return db
    .select()
    .from(databaseViews)
    .where(viewScope(databaseId, owner))
    .orderBy(...(limit < 0 ? [] : [databaseViews.position]))
    .limit(limit)
    .all()
    .map(toViewInfo)
    .sort((a, b) => a.position - b.position);
}

/**
 * Any view of a database, its own or a linked view's (the API and exports name views by id). A linked view belongs to
 * the page showing it: someone who cannot read that page gets a 404, as if it did not exist. `page` is that page, for
 * "this page" in its filters. `own`: it is one of the database itself.
 */
export function findView(db: DbLike, userId: string, databaseId: string, viewId: string): { view: DatabaseViewInfo; page: string | null; own: boolean } | undefined {
  const v = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  const host = v?.ownerPageId ? requirePageRole(db, userId, v.ownerPageId, "viewer").page : null;
  // Made for a section of the pages of a database's rows: which of them is "this page" is only known there (`shownInSection`).
  return v && { view: toViewInfo(v), page: host?.kind === "database" ? null : v.ownerPageId, own: !v.ownerPageId };
}

/**
 * The views of a linked view, made on first sight from the database's first view (its filters and sorts included):
 * a linked view starts out showing what the database shows.
 */
export function ensureLinkedViews(db: Db, databaseId: string, owner: ViewOwner): DatabaseViewInfo[] {
  const own = listViews(db, databaseId, owner);
  if (own.length) return own;
  const first = listViews(db, databaseId)[0];
  db.insert(databaseViews)
    .values({
      id: randomUUID(),
      databaseId,
      name: first?.name ?? t("view.defaultTable"),
      type: first?.type ?? "table",
      config: (first?.config ?? {}) as Record<string, unknown>,
      position: 0,
      ownerPageId: owner.pageId,
      ownerBlockId: owner.blockId,
    })
    .run();
  return listViews(db, databaseId, owner);
}

/** How long the views of a linked view stay after its block left its page (undo, the page's history). */
export const ORPHAN_VIEW_DAYS = 30;

/** Removes the views of linked views whose block left its page long ago. Returns how many. */
export function purgeOrphanViews(db: Db, now = Date.now()): number {
  return db.$client.prepare(`DELETE FROM database_views WHERE orphaned_at IS NOT NULL AND orphaned_at < ?`).run(now - ORPHAN_VIEW_DAYS * 86_400_000).changes;
}

/**
 * Creates the page holding the database, its title column and a first table view. `bare`, for what makes its own columns and
 * views: under this id, and with the title column alone, under this name.
 */
export function createDatabase(
  db: DbLike,
  input: { workspaceId: string; parentId: string | null; title: string; position: number; userId: string; bare?: { id: string; icon: string; titleId: string; titleName: string } },
) {
  const parent = input.parentId ? getPageMeta(db, input.parentId) : undefined;
  if (parent) assertMayHaveChildren(parent);
  return db.transaction((tx) => {
    const { bare } = input;
    const id = bare?.id ?? randomUUID();
    tx.insert(pages)
      .values({ id, kind: "database", workspaceId: input.workspaceId, parentId: input.parentId, title: input.title, icon: bare?.icon, position: input.position, createdBy: input.userId })
      .run();
    tx.insert(databaseProperties)
      .values({ id: bare?.titleId ?? randomUUID(), databaseId: id, name: bare?.titleName ?? t("database.defaultTitle"), type: "title", position: 0 })
      .run();
    if (bare) return id;
    tx.insert(databaseProperties).values({ id: randomUUID(), databaseId: id, name: t("database.defaultTags"), type: "multi_select", config: { options: [] }, position: 1 }).run();
    tx.insert(databaseViews).values({ id: randomUUID(), databaseId: id, name: t("view.defaultTable"), type: "table", position: 0 }).run();
    return id;
  });
}

type RowPage = Pick<
  typeof pages.$inferSelect,
  "id" | "pageType" | "title" | "icon" | "props" | "cover" | "coverPosition" | "createdAt" | "updatedAt" | "createdBy" | "updatedBy" | "position"
>;

const rowPageColumns = {
  id: pages.id,
  pageType: pages.pageType,
  title: pages.title,
  icon: pages.icon,
  props: pages.props,
  cover: pages.cover,
  coverPosition: pages.coverPosition,
  createdAt: pages.createdAt,
  updatedAt: pages.updatedAt,
  createdBy: pages.createdBy,
  updatedBy: pages.updatedBy,
  position: pages.position,
};
export const liveRowOf = (databaseId: string, includeTemplates = false) =>
  and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), includeTemplates ? undefined : eq(pages.template, false), isNull(pages.deletedAt));

/**
 * The live rows among these ids. Found by their ids: beside a list of ids, SQLite would rather go through all rows of
 * the database, so the `+` keeps it from its index.
 */
export const liveRowsNamed = (databaseId: string, ids: Iterable<string>, includeTemplates = false) =>
  and(
    sql`+${pages.parentId} = ${databaseId}`,
    eq(pages.kind, "row"),
    includeTemplates ? undefined : eq(pages.template, false),
    isNull(pages.deletedAt),
    sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify([...ids])}))`,
  );

/** One row of a database (not a template, not in the trash), without reading the others. */
export function getRowPage(db: DbLike, databaseId: string, rowId: string): RowPage | undefined {
  return db.select(rowPageColumns).from(pages).where(and(eq(pages.id, rowId), liveRowOf(databaseId))).get();
}

export function listRowPages(
  db: DbLike,
  databaseId: string,
  { limit = -1, ids, includeTemplates }: { limit?: number; ids?: Iterable<string>; includeTemplates?: boolean } = {},
): RowPage[] {
  return db
    .select(rowPageColumns)
    .from(pages)
    .where(ids ? liveRowsNamed(databaseId, ids, includeTemplates) : liveRowOf(databaseId, includeTemplates))
    .limit(limit)
    .all()
    .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
}

export function toRow(r: RowPage, properties: DatabaseProperty[]): DatabaseRow {
  const stored = (r.props ?? {}) as Record<string, CellValue>;
  const values: Record<string, CellValue> = {};
  for (const p of properties) {
    switch (p.type) {
      case "title":
        values[p.id] = r.title;
        break;
      case "created_time":
        values[p.id] = r.createdAt.toISOString();
        break;
      case "last_edited_time":
        values[p.id] = r.updatedAt.toISOString();
        break;
      case "created_by":
        values[p.id] = r.createdBy ? [r.createdBy] : [];
        break;
      case "last_edited_by": {
        // Rows nobody changed since they were created were last edited by their author.
        const by = r.updatedBy ?? r.createdBy;
        values[p.id] = by ? [by] : [];
        break;
      }
      default:
        values[p.id] = stored[p.id] ?? null;
    }
  }
  return {
    id: r.id,
    pageType: r.pageType ?? "document",
    title: r.title,
    icon: r.icon,
    values,
    cover: r.cover,
    coverPosition: r.coverPosition,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    createdBy: r.createdBy,
  };
}

/** The users referenced in the person and "created by" cells of a row, and in rollups of such cells. */
export function personIdsIn(
  properties: DatabaseProperty[],
  rollupTargets: Record<string, DatabaseProperty | null> = {},
): (row: Pick<DatabaseRow, "values">) => Set<string> {
  const isPeople = (t: PropertyType | undefined) => !!t && PEOPLE_TYPES.includes(t);
  const cells = properties.filter((p) => isPeople(p.type));
  const rollups = properties.filter((p) => p.type === "rollup" && isPeople(rollupTargets[p.id]?.type));
  return ({ values }) => {
    const personIds = new Set<string>();
    for (const p of cells) for (const id of (values[p.id] as string[] | null | undefined) ?? []) personIds.add(id);
    for (const p of rollups) {
      const v = values[p.id] as RollupValue | null;
      if (v?.kind === "list") for (const ids of v.values as string[][]) for (const id of ids) personIds.add(id);
    }
    return personIds;
  };
}

/** Names of the users referenced in person and "created by" cells. */
export function collectPeople(
  db: DbLike,
  properties: DatabaseProperty[],
  rows: DatabaseRow[],
  rollupTargets: Record<string, DatabaseProperty | null> = {},
): Record<string, string> {
  const idsOf = personIdsIn(properties, rollupTargets);
  const personIds = new Set<string>();
  for (const row of rows) for (const id of idsOf(row)) personIds.add(id);
  return namesOf(db, [...personIds]);
}

export function namesOf(db: DbLike, userIds: string[]): Record<string, string> {
  if (!userIds.length) return {};
  const found = db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)).all();
  return Object.fromEntries(found.map(({ id, name }) => [id, name]));
}

/**
 * Whether the reader may see rows of a database (used for relations and rollups). Which of them says `row`: somebody may
 * have a part of a database, and a public link may publish one.
 */
export type CanRead = ((databaseId: string) => boolean) & {
  row: (databaseId: string, rowId: string) => boolean;
  /**
   * What the answer rests on: false when they may read none of it, true when all, and for a part a text that changes with
   * what gives them that part. Whoever has a part gets the columns narrowed to it (`narrowRelated`).
   */
  grants: (databaseId: string) => boolean | string;
  /** With a part of a database: the rows that `row` is true for, row templates too. Null when they may read all of it, or nothing. */
  part: (databaseId: string) => ReadonlySet<string> | null;
  /**
   * Whether they may be told of what a condition on a column names: a row of the related database, or a person. `column`: null
   * when it is gone or can't control anything any more. `databaseId`: the one whose options have the condition.
   */
  knows: (column: Pick<DatabaseProperty, "type" | "config"> | null, id: string, databaseId: string) => boolean;
  /** Whether they may read this one page: the project that a key left behind names (`mayKnowFormerKey`). */
  page: (pageId: string) => boolean;
  /** Somebody with a public link, whatever `grants` says: a key left behind by a former project isn't for them (`addKeys`). */
  visitor?: true;
};
/** For a reader who may read all rows of a database or none of them. */
export const wholeOrNothing = (reads: (databaseId: string) => boolean): CanRead =>
  Object.assign((databaseId: string) => reads(databaseId), { row: (databaseId: string) => reads(databaseId), grants: reads, part: () => null, page: reads, knows: (column: Pick<DatabaseProperty, "config"> | null) => reads(column?.config.databaseId ?? "") });
/** `databaseId`: of a related row; the asker knows that of the others. */
export type ProjectRow = (row: DatabaseRow, properties: DatabaseProperty[], databaseId?: string) => void;

export const loadDatabase = (...input: Parameters<typeof loadDecided>): DatabaseData => loadDecided(...input).data;

/** What the options of these columns are offered for. */
export const optionConditions = (properties: DatabaseProperty[]): ShowWhen[] => properties.flatMap((p) => (p.config.options ?? []).flatMap(({ when }) => when ?? []));

/** With what decides on the rows of a view (ViewContext). `shown`: the views of a section. */
export function loadDecided(db: Db, page: PageMeta, role: PageRole, canRead: CanRead, linked?: DatabaseData["linked"], project?: ProjectRow, shown?: DatabaseViewInfo[]) {
  const all = listProperties(db, page.id);
  const properties = readableColumns(db, page.id, all, canRead);
  const rows = listRowPages(db, page.id).map((r) => toRow(r, all));
  const views = readableGroups(db, page.id, all, shown ?? (linked ? ensureLinkedViews(db, page.id, linked) : listViews(db, page.id)), canRead);
  if (views.some((v) => v.type === "gallery")) addImagePreviews(db, rows);
  const { related, rollupTargets, undecided } = enrichRows(db, all, rows, canRead, { project });
  const conditions = [...conditionsOf(storedPresentation(db, page.id).document), ...optionConditions(properties)];
  Object.assign(related, namedInFilters(db, properties, views, canRead, related, linked?.pageId, conditions));
  const people = collectPeople(db, properties, rows, rollupTargets);
  const templates = listRowTemplates(db, page.id);
  const defaultTemplateId = templates.some((t) => t.id === page.defaultTemplateId) ? page.defaultTemplateId : null;
  const data: DatabaseData = { id: page.id, title: page.title, icon: page.icon, role, locked: page.locked, properties, views, rows, people, related, rollupTargets, templates, defaultTemplateId, ...(linked ? { linked } : {}) };
  return { data, undecided };
}

/**
 * The rows that filters of views name by their ids, with their titles, and the page the views lie on if a relation can
 * name it: those of them this reader can read, without those in `known`. A filter that names another one doesn't say
 * whether it is hidden, in the trash or gone. `conditions`: of the arrangement of the rows' pages and of options, for their editors.
 * `numbered` hears of the number of each, and of its column as this reader gets it.
 */
export function namedInFilters(
  db: DbLike,
  properties: DatabaseProperty[],
  views: DatabaseViewInfo[],
  canRead: CanRead,
  known: Record<string, RelatedRow>,
  page?: string,
  conditions: readonly ShowWhen[] = [],
  numbered?: (rowId: string, column: DatabaseProperty, number: CellValue) => void,
): Record<string, RelatedRow> {
  const wanted = new Map<string, Set<string>>();
  const relations = new Map(properties.flatMap((p) => (p.type === "relation" && p.config.databaseId ? [[p.id, p.config.databaseId] as const] : [])));
  const want = (databaseId: string, id: string) => {
    if (id === THIS_PAGE || Object.hasOwn(known, id)) return;
    wanted.set(databaseId, (wanted.get(databaseId) ?? new Set()).add(id));
  };
  for (const f of views.flatMap((view) => viewFilters(view.config))) {
    const databaseId = relations.get(f.propertyId);
    if (databaseId) for (const id of f.rowIds ?? []) want(databaseId, id);
  }
  for (const { propertyId, isAnyOf } of conditions) {
    const databaseId = relations.get(propertyId);
    if (databaseId) for (const id of isAnyOf) want(databaseId, id);
  }
  if (page) for (const databaseId of relations.values()) want(databaseId, page);
  const named: Record<string, RelatedRow> = {};
  for (const [databaseId, ids] of wanted) {
    const readable = [...ids].filter((id) => canRead.row(databaseId, id));
    if (!readable.length) continue;
    const rows = db
      .select({ id: pages.id, title: pages.title, icon: pages.icon, pageType: pages.pageType })
      .from(pages)
      .where(liveRowsNamed(databaseId, readable))
      .all();
    const keysOf = rowKeysFor(
      db,
      databaseId,
      canRead,
      rows.map(({ id }) => id),
    );
    for (const { id, title, icon, pageType } of rows) {
      const { keys, column, number } = keysOf(id);
      if (column && number != null) numbered?.(id, column, number);
      named[id] = { title, icon, pageType: pageType ?? "document", databaseId, ...(keys && { keys }) };
    }
  }
  return named;
}

/**
 * Views with what their settings say of groups, as this reader may know it. Grouped by a relation, the groups put in order
 * or folded are rows of another database: of those the reader can't read, and those that are gone, nothing is said. Which
 * rows are groups is told by conditions on the columns of that database, for those who read all of it. Grouped by options,
 * nothing is said of those they aren't sent (`readableColumns`).
 */
export function readableGroups(db: DbLike, databaseId: string, properties: DatabaseProperty[], views: DatabaseViewInfo[], canRead: CanRead): DatabaseViewInfo[] {
  const sent = readableColumns(db, databaseId, properties, canRead);
  return views.map((view) => {
    const config = { ...view.config };
    for (const axis of ["groupBy", "subGroupBy"] as const) {
      const at = properties.findIndex((p) => p.id === config[axis]);
      const prop = properties[at];
      const { order, collapsed, related } = GROUP_SETTINGS[axis];
      if (prop && sent[at] !== prop) {
        const got = new Set(sent[at]!.config.options!.map(({ id }) => id));
        const hidden = new Set(prop.config.options!.flatMap(({ id }) => (got.has(id) ? [] : [id])));
        for (const list of [order, collapsed] as const) if (config[list]?.length) config[list] = config[list].filter((id) => !hidden.has(id));
      }
      if (prop?.type !== "relation") continue;
      const databaseId = prop.config.databaseId;
      if (typeof config[related] === "object" && !(databaseId && canRead.grants(databaseId) === true)) delete config[related];
      const named = [...new Set([...(config[order] ?? []), ...(config[collapsed] ?? [])])].filter((id) => id && databaseId && canRead.row(databaseId, id));
      const live = new Set(named.length ? db.select({ id: pages.id }).from(pages).where(liveRowsNamed(databaseId!, named)).all().map(({ id }) => id) : []);
      for (const list of [order, collapsed] as const) if (config[list]?.length) config[list] = config[list].filter((id) => !id || live.has(id));
    }
    return { ...view, config };
  });
}

/**
 * A list as somebody saved it, with the groups they don't know of: each comes after the nearest one that stood before it and
 * is still there, or first. So a list they didn't change is what it was.
 */
function withKept(before: string[], saved: string[], known: ReadonlySet<string>): string[] {
  const list = [...saved];
  let next = 0;
  for (const id of before) {
    const at = list.indexOf(id);
    if (at >= 0) next = at + 1;
    else if (!known.has(id)) list.splice(next++, 0, id);
  }
  return list;
}

/**
 * Settings saved by somebody, with what `readableGroups` kept from them: they didn't take it out. Conditions on the rows of
 * one database go when the view is grouped by another: a device sends the grouping alone, and doesn't know of them. `sent`: the
 * stored settings as they got them.
 */
export function keepUnreadGroups(db: DbLike, databaseId: string, properties: DatabaseProperty[], stored: DatabaseViewInfo, saved: ViewConfig, canRead: CanRead, sent = readableGroups(db, databaseId, properties, [stored], canRead)[0]!.config): ViewConfig {
  const config = { ...saved };
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    const { order, collapsed, related } = GROUP_SETTINGS[axis];
    if (config[axis] !== stored.config[axis]) {
      const [now, before] = [config, stored.config].map((c) => properties.find((p) => p.id === c[axis])?.config.databaseId);
      if (typeof config[related] === "object" && now !== before && isDeepStrictEqual(config[related], stored.config[related])) delete config[related];
      continue;
    }
    if (stored.config[related] && !sent[related] && !config[related]) Object.assign(config, { [related]: stored.config[related] });
    for (const list of [order, collapsed] as const) {
      const shown = new Set([...(sent[list] ?? []), ...(config[list] ?? [])]);
      const before = stored.config[list] ?? [];
      if (before.some((id) => !shown.has(id))) config[list] = withKept(before, config[list] ?? [], shown).slice(0, 500);
    }
  }
  return config;
}

/** The settings of which `readableGroups` kept something from this reader. What is only in the trash isn't kept from them. */
export function narrowedGroups(properties: DatabaseProperty[], stored: ViewConfig, sent: ViewConfig, canRead: CanRead): Set<string> {
  const narrowed = new Set<string>();
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    const { order, collapsed, related } = GROUP_SETTINGS[axis];
    const prop = properties.find(({ id }) => id === stored[axis]);
    const rowsOf = prop?.type === "relation" ? prop.config.databaseId : undefined;
    if (stored[related] && !sent[related]) narrowed.add(related);
    for (const list of [order, collapsed] as const) {
      const shown = new Set(sent[list]);
      if (stored[list]?.some((id) => !shown.has(id) && !(rowsOf && canRead.row(rowsOf, id)))) narrowed.add(list);
    }
  }
  return narrowed;
}

/**
 * The present keys of rows for this reader, who may read them, and `key`: the text of the first ID column they get
 * (WEB-12, TASK-12). `ids`: only these rows; all of them is for somebody who reads the whole database.
 */
export function rowKeysFor(
  db: DbLike,
  databaseId: string,
  canRead: CanRead,
  ids?: string[],
): (rowId: string) => { keys?: RowKeys; key?: string; column?: DatabaseProperty; number?: CellValue } {
  const all = listProperties(db, databaseId);
  const idColumns = all.filter((p) => p.type === "unique_id");
  if (!idColumns.length || (ids && !ids.length)) return () => ({});
  let columns = idColumns;
  let rows: Pick<DatabaseRow, "id" | "values" | "keys">[];
  if (canRead.grants(databaseId) === true && !canRead.visitor) {
    // Only the numbers: the cells of a large database take much longer to read.
    const numbers = sql.join(
      idColumns.map(({ id }) => sql`json_extract(${pages.props}, ${`$."${id}"`})`),
      sql`, `,
    );
    rows = db
      .select({ id: pages.id, numbers: sql<string>`json_array(${numbers})` })
      .from(pages)
      .where(ids ? liveRowsNamed(databaseId, ids) : liveRowOf(databaseId))
      .all()
      .map((row) => {
        const cells = JSON.parse(row.numbers) as CellValue[];
        return { id: row.id, values: Object.fromEntries(idColumns.map(({ id }, i) => [id, cells[i] ?? null])) };
      });
    addKeys(db, idColumns, rows, canRead);
  } else {
    const read = listRowPages(db, databaseId, { ids }).map((row) => toRow(row, all));
    addKeys(db, all, read, canRead);
    keepReadableRelations(db, all, read, canRead);
    if (canRead.grants(databaseId) !== true) columns = narrowRelated(db, databaseId, all, read, canRead).filter((p) => p.type === "unique_id");
    rows = read;
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const first = columns[0];
  return (rowId) => {
    const row = byId.get(rowId);
    if (!row || !first) return {};
    const keys = onlyKeys(row.keys, (id) => columns.some((p) => p.id === id));
    const number = row.values[first.id];
    const key = number == null ? "" : rowKeyText(first.config, number, keys?.[first.id]);
    return { ...(keys && { keys }), ...(key && { key }), column: first, number };
  };
}

/**
 * The rows of a database whose title or present key (WEB-12) contains a text, as text filters compare it: the one with that
 * very title or key first, then those that begin with it, then in the order of the database. Null: this person can read none of it.
 * A row that the text is a key of comes first too, also a former key, as far as this person may know it (`findByKey`).
 * `cell`: for a relation cell, without the rows it has, and each as links show it (`LinkedRow`).
 */
export function findRows(db: DbLike, userId: string, databaseId: string, text: string, cell?: LinkedCell): { rows: FoundRow[]; more: boolean } | null {
  const access = databaseAccess(db, userId, databaseId);
  if (!access) return null;
  const taken = new Set(cell && rowsNotToLink(db, userId, cell));
  const rule = cell && linkableIn(db, userId, cell);
  const offers = (id: string) => !taken.has(id) && (!rule || rule.links(id));
  const wanted = filterText(text);
  const canRead = canReadAs(db, userId);
  const readable = access.kind === "whole" ? undefined : [...access.rows.keys()];
  const where = readable ? liveRowsNamed(databaseId, readable) : liveRowOf(databaseId);
  const rows = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, pageType: pages.pageType })
    .from(pages)
    .where(where)
    .orderBy(pages.position, pages.createdAt)
    // Without a text the first ones do.
    .limit(wanted || rule ? -1 : FOUND_ROWS + 1 + taken.size)
    .all()
    .filter(({ id }) => offers(id));
  const keysOf = rowKeysFor(db, databaseId, canRead, wanted ? readable : rows.map(({ id }) => id));
  const named = new Set(findByKey(db, userId, text, { databaseId }).map(({ id }) => id));
  const { rows: found, more } = searchRows(
    rows.map((row) => {
      const { key } = keysOf(row.id);
      const searchable = searchableRow({ ...row, pageType: row.pageType ?? "document", ...(key && { key }) });
      return named.has(row.id) ? { ...searchable, keyText: wanted } : searchable;
    }),
    wanted,
  );
  if (!cell) return { rows: found.map(({ titleText: _title, keyText: _key, ...row }) => row), more };
  const states = linkedRows(
    db,
    databaseId,
    canRead,
    found.map(({ id }) => id),
  );
  return { rows: found.flatMap(({ id }) => states.find((row) => row.id === id) ?? []), more };
}

/** The relation cell that rows are looked for: of this row, in this column. */
export interface LinkedCell {
  rowId: string;
  propertyId: string;
}

/**
 * What isn't offered for a cell: the rows it has, and the row itself where the column holds a kind of link. Nothing for a
 * row that this person can't read, as for one that doesn't exist.
 */
function rowsNotToLink(db: DbLike, userId: string, { rowId, propertyId }: LinkedCell): string[] {
  if (getPageRole(db, userId, rowId) === null) return [];
  const cell = db
    .select({ props: pages.props, config: databaseProperties.config })
    .from(pages)
    .innerJoin(databaseProperties, eq(databaseProperties.databaseId, pages.parentId))
    .where(and(eq(pages.id, rowId), eq(databaseProperties.id, propertyId), eq(databaseProperties.type, "relation")))
    .get();
  if (!cell) return [];
  const linked = ((cell.props ?? {}) as Record<string, CellValue>)[propertyId];
  return [...(Array.isArray(linked) ? (linked as string[]) : []), ...(cell.config.role ? [rowId] : [])];
}

/** Which rows may be linked in a cell, where its writer may not link all of them. Undefined: all, or none is theirs to choose. */
function linkableIn(db: DbLike, userId: string, { rowId, propertyId }: LinkedCell) {
  if (!atLeast(getPageRole(db, userId, rowId), "editor")) return undefined;
  const cell = db
    .select({ column: databaseProperties })
    .from(databaseProperties)
    .innerJoin(pages, eq(pages.parentId, databaseProperties.databaseId))
    .where(and(eq(pages.id, rowId), eq(databaseProperties.id, propertyId), eq(databaseProperties.type, "relation")))
    .get();
  const rule = cell && linkRules(db, userId, cell.column.databaseId, rowId)(toProperty(cell.column));
  return rule?.all || rule?.closed ? undefined : rule;
}

/**
 * Rows of one database as links show them (`LinkedRow`), in its order: those of `ids` that this person may read. Key and
 * status only from columns they are sent.
 */
export function linkedRows(db: DbLike, databaseId: string, canRead: CanRead, ids: string[]): LinkedRow[] {
  if (!ids.length || !canRead(databaseId)) return [];
  const all = listProperties(db, databaseId);
  const rows = listRowPages(db, databaseId, { ids: ids.filter((id) => canRead.row(databaseId, id)) }).map((row) => toRow(row, all));
  addKeys(db, all, rows, canRead);
  let columns = all;
  if (canRead.grants(databaseId) !== true) {
    keepReadableRelations(db, all, rows, canRead);
    columns = narrowRelated(db, databaseId, all, rows, canRead);
  }
  return rows.map((row) => linkedRowOf(columns, row));
}

/** Formulas that read the clock give another result as time passes. */
const READS_CLOCK = /\b(now|today)\s*\(/i;

/**
 * A short tag that changes whenever what loadDatabase answers may change: the database, its columns, views, rows and
 * row templates, the databases its relations read, the names of people, the reader's access and language. Computed
 * with a few aggregate queries (no row is loaded), so that asking again now and then costs almost nothing
 * when nothing changed, whatever the number of rows. `own`: for somebody with a part of the database, what stands for all
 * they get of it itself (`partVersion`). Of a database it reads and that they have a part of, only that part counts.
 */
export function databaseVersion(db: DbLike, page: Pick<PageMeta, "id">, role: PageRole, canRead: CanRead, own?: unknown[]): string {
  const parts: unknown[] = [role, currentLocale()];
  const seen = new Set<string>();
  let clock = false;
  let formulas = false;
  let everyone = false;
  const visit = (databaseId: string, depth: number) => {
    if (seen.has(databaseId)) return;
    seen.add(databaseId);
    const props = listProperties(db, databaseId);
    const some = canRead.part(databaseId);
    if (own && depth === 0) parts.push(databaseId, own);
    else if (some) parts.push(databaseId, partStamp(db, databaseId, props, some, canRead));
    else {
      everyone = true;
      parts.push(
        databaseId,
        db.get(sql`select sync_clock, updated_at, default_template_id, deleted_at, locked from pages where id = ${databaseId}`),
        // Rows (with row templates and rows in the trash): any change of a row moves its sync clock (SQLite trigger).
        db.get(sql`select count(*), total(sync_clock), max(sync_clock), max(updated_at) from pages where parent_id = ${databaseId}`),
        db.get(sql`select count(*), total(sync_clock), max(sync_clock) from database_views where database_id = ${databaseId}`),
        props,
      );
      // Which options they get also depends on what they may read of the databases these are offered by.
      const sent = readableColumns(db, databaseId, props, canRead);
      if (sent !== props) parts.push(sent);
    }
    if (props.some((p) => p.type === "formula")) {
      formulas = true;
      const owner = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, databaseId)).get();
      if (owner) {
        const { features, pluginAllowlist } = effectivePolicy(db, workspaceScope(db, owner.workspaceId));
        parts.push(features.plugins, pluginAllowlist, formulaFunctionsRevision());
      }
    }
    for (const p of props) {
      if (p.type === "formula" && READS_CLOCK.test(p.config.expression ?? "")) clock = true;
      // Relations read the rows (and formulas) of another database, one level deep.
      if (p.type === "relation" && p.config.databaseId && depth === 0) {
        const readable = canRead.grants(p.config.databaseId);
        parts.push(p.config.databaseId, readable);
        if (readable) visit(p.config.databaseId, depth + 1);
      }
      // Formulas read the relations of related rows too, cut down to the rows the reader can read: which, and whether they can.
      if (p.type === "relation" && p.config.databaseId && depth === 1 && formulas) {
        const readable = canRead.grants(p.config.databaseId);
        const some = canRead.part(p.config.databaseId);
        parts.push(
          p.config.databaseId,
          readable,
          some
            ? listRowPages(db, p.config.databaseId, { ids: some }).map(({ id, title }) => [id, title])
            : readable &&
              db.get(
                sql`select (select deleted_at from pages where id = ${p.config.databaseId}), count(*), total(sync_clock), max(sync_clock) from pages where parent_id = ${p.config.databaseId}`,
              ),
        );
      }
    }
  };
  visit(page.id, 0);
  if (everyone) parts.push(db.get(sql`select count(*), group_concat(id || ':' || name) from users`));
  // Formulas reading now() or today(): a new answer every minute.
  if (clock) parts.push(Math.floor(turnNow() / 60_000));
  return `W/"${createHash("sha1").update(JSON.stringify(parts)).digest("base64url").slice(0, 22)}"`;
}

/**
 * For a tag: what somebody is sent of their rows before formulas and rollups are worked out, in their order. Their places and
 * clocks aren't part of it: these also move with changes of rows that are hidden from them.
 */
export function rowsAsRead(db: DbLike, properties: DatabaseProperty[], rows: DatabaseRow[], canRead: CanRead): DatabaseRow[] {
  const copies = rows.map((row) => ({ ...row, values: { ...row.values } }));
  addKeys(db, properties, copies, canRead);
  keepReadableRelations(db, properties, copies, canRead);
  return copies;
}

/** For `databaseVersion`: what somebody can be sent of a related database that they have a part of. */
function partStamp(db: DbLike, databaseId: string, properties: DatabaseProperty[], ids: ReadonlySet<string>, canRead: CanRead) {
  const rows = rowsAsRead(db, properties, listRowPages(db, databaseId, { ids }).map((row) => toRow(row, properties)), canRead);
  // When they were last edited is sent, or read by a formula, only through a column that says it: among their values then.
  const read = rows.map(({ updatedAt: _, ...row }) => row);
  return [read, narrowRelated(db, databaseId, properties, rows, canRead), collectPeople(db, properties, rows)];
}

function readableCells(db: DbLike, databaseId: string, properties: DatabaseProperty[], ids: ReadonlySet<string>, canRead: CanRead) {
  const rows = listRowPages(db, databaseId, { ids }).map((row) => toRow(row, properties));
  keepReadableRelations(db, properties, rows, canRead);
  return rows;
}

/** The columns of a related database that they have a part of. */
const columnsOfPart = (db: DbLike, databaseId: string, properties: DatabaseProperty[], ids: ReadonlySet<string>, canRead: CanRead) =>
  narrowRelated(db, databaseId, properties, readableCells(db, databaseId, properties, ids, canRead), canRead);

/** Row templates of a database, in the order they were made. */
function rowTemplates(db: DbLike, databaseId: string, id?: string) {
  return db.select({ id: pages.id, title: pages.title, icon: pages.icon }).from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), eq(pages.template, true), isNull(pages.deletedAt), id ? eq(pages.id, id) : undefined));
}

export function listRowTemplates(db: DbLike, databaseId: string, paging?: { offset: number; limit: number }): RowTemplate[] {
  const query = rowTemplates(db, databaseId).orderBy(pages.createdAt);
  return paging ? query.limit(paging.limit).offset(paging.offset).all() : query.all();
}

/** Each with the project whose rows it is for, for somebody who may make rows in some projects only. */
export function withProjects(db: DbLike, templates: RowTemplate[], columnId: string): RowTemplate[] {
  if (!templates.length) return templates;
  const ids = templates.map(({ id }) => id);
  const cells = new Map(db.select({ id: pages.id, props: pages.props }).from(pages).where(inArray(pages.id, ids)).all().map(({ id, props }) => [id, (props as Record<string, CellValue> | null)?.[columnId]]));
  return templates.map((template) => {
    const cell = cells.get(template.id);
    return Array.isArray(cell) && cell.length === 1 ? { ...template, project: cell[0] as string } : template;
  });
}

export function findRowTemplate(db: DbLike, databaseId: string, id: string): RowTemplate | undefined {
  return rowTemplates(db, databaseId, id).get();
}

/** Rows without a cover show the first image of their content on gallery cards. */
export function addImagePreviews(db: DbLike, rows: DatabaseRow[]) {
  const missing = rows.filter((r) => !r.cover && (r.pageType ?? "document") === "document");
  if (!missing.length) return;
  const found = db
    .select({
      id: pages.id,
      src: sql<string | null>`(select j.value from json_tree(${pages.contentJson}) j where j.key = 'src' and j.type = 'text' and j.path like '%.attrs' limit 1)`,
    })
    .from(pages)
    .where(inArray(pages.id, missing.map((r) => r.id)))
    .all();
  const byId = new Map(found.map((f) => [f.id, f.src]));
  for (const r of missing) r.cover = byId.get(r.id) ?? null;
}

interface RelatedEvaluation {
  load: (databaseId: string, ids: string[]) => { properties: DatabaseProperty[]; rows: DatabaseRow[] };
  personName?: ServerEvaluationEnvironment["personName"];
  readProperty?: (databaseId: string, rowId: string, property: DatabaseProperty, from: string) => void;
  captureClock?: (recompute: RecomputeDatabaseClock) => void;
}

interface EnrichOptions {
  project?: ProjectRow;
  now?: () => number;
  relatedEvaluation?: RelatedEvaluation;
  /** What the cells are for (formula-turns.ts). */
  pass?: Pass;
  /** The formula and rollup columns to compute. Those they read must be among them. */
  columns?: ReadonlySet<string>;
  /** The rows have their keys: they were added while the cells still named every project (`addKeys`). */
  keyed?: boolean;
}

/** Stands for the values of a row, to tell whether what was computed from them still holds. */
const ownStamp = (row: EvaluationRow) => stampOf([row.title, row.values, row.keys]);

export type RecomputeDatabaseClock = (
  at: number,
  columns: ReadonlySet<string>,
  relatedColumns: ReadonlyMap<string, ReadonlySet<string>>,
) => DatabaseRow[];

/**
 * Fills relation, rollup and formula cells. Relations keep only live rows of databases the reader can see; rollups follow
 * a relation and compute a property of the related rows. `undecided` tells whether a limit kept a cell from having its
 * value (ViewContext).
 */
export function enrichRows(
  db: DbLike,
  properties: DatabaseProperty[],
  rows: DatabaseRow[],
  canRead: CanRead,
  { project, now, relatedEvaluation, pass = "answer", columns: only, keyed }: EnrichOptions = {},
) {
  if (project) for (const row of rows) project(row, properties);
  if (!keyed) addKeys(db, properties, rows, canRead);
  const related: Record<string, RelatedRow> = {};
  const rollupTargets: Record<string, DatabaseProperty | null> = {};
  const nothingComputed = { related, rollupTargets, undecided: () => false, columnsFor: undefined, relatedColumns: undefined };
  if (!properties.some((p) => p.type === "relation" || p.type === "rollup" || p.type === "formula")) return nothingComputed;

  // Names this database among those one read may compute, with the databases it links to.
  const table = properties[0]!.id;
  const linkedTable = (databaseId: string) => `${table} linked ${databaseId}`;
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  type TargetRow = { row: DatabaseRow; evaluation?: EvaluationInput<EvaluationRelatedRow> };
  type Target = { rows: Map<string, TargetRow>; input: EvaluationRelatedDatabase; columns: DatabaseProperty[] };
  const targetCache = new Map<string, EvaluationInput<Target>>();
  // The pages named by relation cells: no other row of their databases is read or computed.
  const referenced = new Map<string, Set<string>>();
  for (const prop of properties) {
    const id = prop.config.databaseId;
    if (prop.type !== "relation" || !id) continue;
    const ids = referenced.get(id) ?? new Set<string>();
    for (const row of rows) for (const rowId of (row.values[prop.id] as string[] | null) ?? []) ids.add(rowId);
    referenced.set(id, ids);
  }
  const derived = only ? properties.filter((p) => (p.type !== "formula" && p.type !== "rollup") || only.has(p.id)) : properties;
  let names: string | undefined;
  // What the formulas of a page's database depend on besides its columns and rows.
  const surroundings = (at: ServerEvaluationEnvironment, pageId: string | undefined) => {
    names ??= stampOf(db.select({ id: users.id, name: users.name }).from(users).all());
    return [at.locale, at.timeZone, at.now(), names, formulaFunctionsRevision(), pluginFormulaPolicy(db, pageId)];
  };
  const target = (databaseId: string) => {
    const cached = targetCache.get(databaseId);
    if (cached) return cached;
    const isDatabase = db.select({ id: pages.id }).from(pages).where(and(eq(pages.id, databaseId), eq(pages.kind, "database"), isNull(pages.deletedAt))).get();
    let result: EvaluationInput<Target>;
    if (!isDatabase) result = { kind: "empty" };
    else if (!canRead(databaseId)) result = { kind: "redacted" };
    else {
      // Only the rows that are named and may be read: a reader of a part of a large database gets no other near.
      const ids = [...(referenced.get(databaseId) ?? [])].filter((id) => canRead.row(databaseId, id));
      const { properties: props, rows: targetRows } = relatedEvaluation ? relatedEvaluation.load(databaseId, ids) : (() => {
        const properties = listProperties(db, databaseId);
        return { properties, rows: ids.length ? listRowPages(db, databaseId, { ids }).map((r) => toRow(r, properties)) : [] };
      })();
      if (project) for (const row of targetRows) project(row, props, databaseId);
      addKeys(db, props, targetRows, canRead);
      const whole = canRead.grants(databaseId) === true;
      // Formulas of either database may read these rows' relations.
      if (!whole || properties.some((p) => p.type === "formula") || props.some((p) => p.type === "formula")) keepReadableRelations(db, props, targetRows, canRead);
      const published = whole ? readableColumns(db, databaseId, props, canRead) : narrowRelated(db, databaseId, props, targetRows, canRead);
      const columns = relatedFormulas(derived, databaseId, props, parseCached);
      if (columns.size) {
        const environment = evaluationEnvironment(db, timeZone, now, relatedEvaluation?.personName);
        const { cells } = computedCells(pass, linkedTable(databaseId), () => stampOf([surroundings(environment, databaseId), props, [...columns]]), ownStamp);
        withPluginFormulaScope(db, databaseId, () => evaluateServerRelatedFormulas({ ...environment, properties: props, rows: targetRows, columns, cells }));
      }
      const byId = new Map<string, TargetRow>(targetRows.map((row) => [row.id, { row }]));
      result = {
        kind: "available",
        value: {
          rows: byId,
          columns: published,
          input: {
            properties: props,
            row: (id) => {
              const found = byId.get(id);
              if (!found) return { kind: "empty" };
              return (found.evaluation ??= {
                kind: "available",
                value: { label: found.row.title, raw: { kind: "available", value: found.row } },
              });
            },
          },
        },
      };
    }
    targetCache.set(databaseId, result);
    return result;
  };

  for (const prop of properties) {
    if (prop.type !== "relation") continue;
    const databaseId = prop.config.databaseId;
    const found = databaseId ? target(databaseId) : null;
    const sent = new Set(found?.kind === "available" ? found.value.columns.map((column) => column.id) : []);
    for (const row of rows) {
      const ids = (row.values[prop.id] as string[] | null) ?? [];
      // Access to the database covers its live rows, including those reached by a public link.
      const live = found?.kind === "available" ? ids.filter((id) => {
        const target = found.value.rows.get(id)?.row;
        if (!target) return false;
        if (!Object.hasOwn(related, id)) {
          const keys = onlyKeys(target.keys, (column) => sent.has(column));
          related[id] = { title: target.title, icon: target.icon, pageType: target.pageType, databaseId: databaseId!, ...(keys && { keys }) };
        }
        return true;
      }) : [];
      row.values[prop.id] = live.length ? live : null;
    }
  }
  /** The columns of a related database as the reader gets them. */
  const relatedColumns = (databaseId: string) => {
    const found = targetCache.get(databaseId);
    return found?.kind === "available" ? found.value.columns : [];
  };
  if (!derived.some((p) => p.type === "formula" || p.type === "rollup")) return { ...nothingComputed, relatedColumns };

  const relatedDatabase = (id: string): EvaluationInput<EvaluationRelatedDatabase> => {
    const found = target(id);
    return found.kind === "available" ? { kind: "available", value: found.value.input } : found;
  };

  // What a row's formulas read of its linked pages: their cells, and the names of the pages those link to.
  const linkedPages = properties.flatMap((p) => (p.type === "relation" && p.config.databaseId ? { id: p.id, databaseId: p.config.databaseId } : []));
  const linkedStamps = new Map<DatabaseRow, string>();
  const withLinked = (row: EvaluationRow) => {
    const stamps = linkedPages.flatMap(({ id, databaseId }) => {
      const found = targetCache.get(databaseId);
      if (found?.kind !== "available") return [];
      return ((row.values[id] as string[] | null) ?? []).map((pageId) => {
        const linked = found.value.rows.get(pageId)?.row;
        if (!linked) return "";
        let stamp = linkedStamps.get(linked);
        if (!stamp) {
          const further = found.value.input.properties.flatMap((p) => (p.type === "relation" ? ((linked.values[p.id] as string[] | null) ?? []) : []));
          stamp = further.length ? stampOf([ownStamp(linked), further.map((id) => related[id]?.title)]) : ownStamp(linked);
          linkedStamps.set(linked, stamp);
        }
        return stamp;
      });
    });
    return stamps.length ? stampOf([ownStamp(row), stamps]) : ownStamp(row);
  };
  const databaseStamp = (at: ServerEvaluationEnvironment) =>
    stampOf([
      surroundings(at, rows[0]?.id),
      properties,
      only && [...only],
      [...targetCache].map(([id, found]) => [id, found.kind, found.kind === "available" && found.value.input.properties]),
    ]);

  const environment = evaluationEnvironment(db, timeZone, now, relatedEvaluation?.personName);
  const { cells, readRelated } = computedCells(pass, table, () => databaseStamp(environment), withLinked, relatedEvaluation?.readProperty);
  const targets = withPluginFormulaScope(db, rows[0]?.id, () =>
    evaluateServerDatabaseRows(
      { ...environment, databaseId: "", properties, rows, relatedDatabase, readRelatedProperty: readRelated, cells, columns: only },
      (id) => related[id]?.title,
    ),
  );
  relatedEvaluation?.captureClock?.((at, columns, relatedColumns) => {
    const environment = evaluationEnvironment(db, timeZone, () => at, relatedEvaluation.personName);
    const copied = rows.map((row) => ({ ...row, values: { ...row.values } }));
    const anchored = new Map<string, EvaluationRelatedDatabase>();
    for (const [id, selected] of relatedColumns) {
      if (!selected.size) continue;
      const found = targetCache.get(id);
      if (found?.kind !== "available") continue;
      const { rows, input } = found.value;
      const clones = new Map([...rows].map(([key, { row }]) => [key, { ...row, values: { ...row.values } }]));
      const { cells } = computedCells("clock", linkedTable(id), () => stampOf([surroundings(environment, id), input.properties, [...selected]]), ownStamp);
      withPluginFormulaScope(db, id, () =>
        evaluateServerRelatedFormulas({ ...environment, properties: input.properties, rows: [...clones.values()], columns: selected, cells }),
      );
      anchored.set(id, {
        properties: input.properties,
        row: (key) => {
          const row = clones.get(key);
          return row ? { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } } : { kind: "empty" };
        },
      });
    }
    // The stamps of linked pages hold their formulas as computed for now. Those for `at` follow from the same values.
    const { cells } = computedCells("clock", table, () => stampOf([databaseStamp(environment), [...columns]]), withLinked);
    withPluginFormulaScope(db, copied[0]?.id, () =>
      evaluateServerDatabaseRows(
        {
          ...environment, databaseId: "", properties, rows: copied, columns, cells,
          relatedDatabase: (id) => {
            const value = anchored.get(id);
            return value ? { kind: "available", value } : relatedDatabase(id);
          },
        },
        (id) => related[id]?.title,
      ),
    );
    return copied;
  });
  // A rollup leaves out the cells without a value, and doesn't show that one is missing because of a limit.
  const undecided = (row: DatabaseRow, propertyId: string): boolean => {
    if (targets[propertyId]?.type !== "formula") return isLimitError(row.values[propertyId]);
    const { config } = properties.find((p) => p.id === propertyId)!;
    const databaseId = properties.find((p) => p.id === config.relationPropertyId)?.config.databaseId;
    const found = databaseId ? targetCache.get(databaseId) : undefined;
    return (
      found?.kind === "available" &&
      ((row.values[config.relationPropertyId!] as string[] | null) ?? []).some((id) => isLimitError(found.value.rows.get(id)?.row.values[config.targetPropertyId!]))
    );
  };
  /** The columns computed for a formula column, here and in linked databases, by columnName. */
  const columnsFor = (propertyId: string): string[] => {
    const own = columnsToCompute(properties, [propertyId]);
    const reading = properties.filter((p) => own.has(p.id) || p.type === "relation");
    const linked = [...targetCache].flatMap(([id, found]) =>
      found.kind === "available" ? [...relatedFormulas(reading, id, found.value.input.properties, parseCached)].map((column) => columnName(linkedTable(id), column)) : [],
    );
    return [...[...own].map((column) => columnName(table, column)), ...linked];
  };
  // Computed with all columns; of a database read in part, only what these rows need of them is told.
  for (const [id, column] of Object.entries(targets)) {
    const { relationPropertyId } = properties.find((p) => p.id === id)!.config;
    const databaseId = properties.find((p) => p.id === relationPropertyId)?.config.databaseId;
    const target = (column && databaseId && relatedColumns(databaseId).find((p) => p.id === column.id)) || null;
    // Its text may name an option of a row they can't read.
    rollupTargets[id] = target && databaseId && canRead.part(databaseId) ? withoutFormula(target) : target;
  }
  return { related, rollupTargets, undecided, columnsFor, relatedColumns };
}

/**
 * The columns of a database for somebody who may read all of its rows: without the options that are only for projects they
 * can't read (`readableOptions`). Every answer that holds columns, for a reader of the whole, comes through here. Not before
 * rows are computed or filtered: that takes all options.
 */
export function readableColumns(db: DbLike, databaseId: string, properties: DatabaseProperty[], canRead: CanRead): DatabaseProperty[] {
  const sent = readableOptions(properties, (column, id) => canRead.knows(column, id, databaseId), (propertyId) => usedOptions(db, databaseId, propertyId));
  return withoutUnsentTargets(db, databaseId, sent, canRead);
}

/** Without the column a rollup shows, where that is of a database they have only a part of, and none of the columns they get of it. */
function withoutUnsentTargets(db: DbLike, databaseId: string, properties: DatabaseProperty[], canRead: CanRead): DatabaseProperty[] {
  const told = new Map<string, Set<string> | null>();
  const toldOf = (id: string) => {
    let columns = told.get(id);
    if (columns === undefined) {
      const part = canRead.part(id);
      told.set(id, (columns = part && new Set(columnsOfPart(db, id, listProperties(db, id), part, canRead).map((column) => column.id))));
    }
    return columns;
  };
  let changed = false;
  const sent = properties.map((property) => {
    const { targetPropertyId, ...config } = property.config;
    const related = targetPropertyId && property.type === "rollup" && properties.find(({ id }) => id === config.relationPropertyId)?.config.databaseId;
    // Of the database itself they read everything here.
    if (!related || related === databaseId || (toldOf(related)?.has(targetPropertyId!) ?? true)) return property;
    changed = true;
    return { ...property, config };
  });
  return changed ? sent : properties;
}

/** The columns of a database, or one of them, in the answer to somebody with a role on it. */
export const columnsAsSent = (db: DbLike, userId: string, databaseId: string) => readableColumns(db, databaseId, listProperties(db, databaseId), canReadAs(db, userId));
export const columnAsSent = (db: DbLike, userId: string, databaseId: string, id: string) => columnsAsSent(db, userId, databaseId).find((p) => p.id === id);

/** The options in the cells of a column, in all rows that aren't in the trash, row templates too. */
const usedOptions = (db: DbLike, databaseId: string, propertyId: string): Set<string> =>
  new Set(
    db
      .all<{ id: string }>(
        sql`SELECT DISTINCT j.value AS id FROM ${pages} p, json_each(p.props, ${`$."${propertyId}"`}) j
            WHERE p.parent_id = ${databaseId} AND p.kind = 'row' AND p.deleted_at IS NULL`,
      )
      .map(({ id }) => id),
  );

/**
 * The columns for somebody who has only rows of the database: what a button does names other rows, columns and addresses. That it
 * does something, how it looks and what it asks is all they get. The server runs it.
 */
export const withoutButtonSteps = (properties: DatabaseProperty[]): DatabaseProperty[] =>
  properties.map((property) => {
    const { button } = property.config;
    if (!button) return property;
    const sent: ButtonConfig & SentButton = { ...button, steps: [], runs: button.steps.length > 0 };
    return { ...property, config: { ...property.config, button: sent } };
  });

/** A formula without its text. */
export function withoutFormula(property: DatabaseProperty): DatabaseProperty {
  const { expression, ...config } = property.config;
  return expression === undefined ? property : { ...property, config };
}

/** The columns of a related database for somebody who may read these rows of it and not all. No cell of theirs is changed there, so an option they don't use isn't sent. */
function narrowRelated(db: DbLike, databaseId: string, properties: DatabaseProperty[], rows: DatabaseRow[], canRead: CanRead) {
  const { document } = storedPresentation(db, databaseId);
  const { properties: sent } = narrowDatabase(
    { properties, document, rows: rows.map((row) => row.values), choosing: [] },
    {
      row: (id, relatedId) => !!relatedId && canRead(relatedId) && canRead.row(relatedId, id),
      // Their names are not looked up here: a condition on people counts as one on people they don't know.
      person: () => false,
      gone: () => false,
      database: (id) => canRead.grants(id) === true,
    },
  );
  return withoutButtonSteps(sent);
}

/** The columns a view is filtered and sorted by. */
export const orderingColumns = ({ filters, simpleFilters, sorts }: Pick<ViewConfig, "filters" | "simpleFilters" | "sorts">) =>
  [...(filters ?? []), ...(simpleFilters ?? []), ...(sorts ?? [])].map((f) => f.propertyId);

/** Whether which rows a view shows, or in what order, depends on formulas: its columns are formulas, or rollups of some. */
export const ordersByFormulas = (
  properties: DatabaseProperty[],
  rollupTargets: Record<string, DatabaseProperty | null>,
  config: Parameters<typeof orderingColumns>[0],
): boolean => orderingColumns(config).some((id) => rollupTargets[id]?.type === "formula" || properties.some((p) => p.id === id && p.type === "formula"));

/** `ids`, with the formula and rollup columns they read: what to compute for them. */
export const columnsToCompute = (properties: DatabaseProperty[], ids: string[]) => computedColumns(properties, ids, parseCached);

/** Not among the stored cells of a row: `toRow` has them from the page. */
const FROM_THE_PAGE: ReadonlySet<PropertyType> = new Set(["created_time", "last_edited_time", "created_by", "last_edited_by"]);

/** The stored columns that decide on these ones: themselves, and what the formulas and rollups among them read of the row. */
export function storedInputs(properties: DatabaseProperty[], ids: string[]): Set<string> {
  const wanted = new Set(ids);
  const byName = new Map(properties.map((p) => [p.name, p.id]));
  const computed = columnsToCompute(properties, ids);
  for (const { id, type, config } of properties) {
    if (!computed.has(id)) continue;
    if (type === "rollup") wanted.add(config.relationPropertyId ?? "");
    else if (config.expression?.trim())
      try {
        for (const name of formulaReferencesOf(parseCached(config.expression))) wanted.add(byName.get(name) ?? "");
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
      }
  }
  return new Set(properties.flatMap(({ id, type }) => (wanted.has(id) && !computed.has(id) && !FROM_THE_PAGE.has(type) ? [id] : [])));
}

/**
 * The relation cells of related rows, cut down to the live rows of databases the reader can read, as the reader's own
 * relation cells are: the formulas computed on them count no other row. One query per relation column, on the rows
 * it names.
 */
export function keepReadableRelations(db: DbLike, properties: DatabaseProperty[], rows: Pick<DatabaseRow, "values">[], canRead: CanRead) {
  const readable = new Map<string, boolean>();
  const isReadable = (databaseId: string) => {
    let allowed = readable.get(databaseId);
    if (allowed === undefined) {
      allowed =
        canRead(databaseId) &&
        !!db
          .select({ id: pages.id })
          .from(pages)
          .where(and(eq(pages.id, databaseId), eq(pages.kind, "database"), isNull(pages.deletedAt)))
          .get();
      readable.set(databaseId, allowed);
    }
    return allowed;
  };
  for (const prop of properties) {
    if (prop.type !== "relation") continue;
    const named = new Set<string>();
    for (const row of rows) for (const id of (row.values[prop.id] as string[] | null) ?? []) named.add(id);
    if (!named.size) continue;
    const databaseId = prop.config.databaseId;
    const ids = databaseId && isReadable(databaseId) ? [...named].filter((id) => canRead.row(databaseId, id)) : [];
    const live = new Set(
      ids.length
        ? db
            .select({ id: pages.id })
            .from(pages)
            .where(liveRowsNamed(databaseId!, ids))
            .all()
            .map((r) => r.id)
        : [],
    );
    for (const row of rows) {
      const ids = row.values[prop.id] as string[] | null;
      if (!ids?.length) continue;
      const kept = ids.filter((id) => live.has(id));
      if (kept.length !== ids.length) row.values[prop.id] = kept.length ? kept : null;
    }
  }
}

function evaluationEnvironment(db: DbLike, timeZone: string, now = turnNow, personName?: ServerEvaluationEnvironment["personName"]): ServerEvaluationEnvironment {
  let names: Map<string, string> | undefined;
  return {
    locale: currentLocale(),
    timeZone,
    now,
    personName: personName ?? ((id) => {
      names ??= new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
      return names.get(id) ?? "";
    }),
    functions: registeredFormulaFunction,
    parse: parseCached,
  };
}

// The first requester’s locale remains attached to a cached parse error, as before.
// An unknown function is reparsed when its plugin becomes available.
const parsedFormulas = new Map<string, FormulaNode | FormulaError>();
function parseCached(expression: string): FormulaNode {
  let parsed = parsedFormulas.get(expression);
  if (!parsed || (parsed instanceof UnknownFormulaFunction && registeredFormulaFunction(parsed.functionName))) {
    try {
      parsed = parseFormula(expression);
    } catch (e) {
      parsed = e instanceof FormulaError ? e : new FormulaError(String(e));
    }
    if (parsedFormulas.size > 1000) parsedFormulas.clear();
    parsedFormulas.set(expression, parsed);
  }
  if (parsed instanceof FormulaError) throw parsed;
  return parsed;
}

/** Checks a formula when it is saved: syntax, known columns, no loop through other formulas. */
export function checkFormula(properties: DatabaseProperty[], propId: string | null, expression: string) {
  let node: FormulaNode;
  try {
    node = parseFormula(expression);
  } catch (e) {
    if (e instanceof FormulaError) throw new HttpError(400, "bad_formula", e.message);
    throw e;
  }
  const byName = new Map(properties.map((p) => [p.name, p]));
  const seen = new Set<string>();
  const visit = (n: FormulaNode, path: string[]) => {
    for (const name of formulaReferencesOf(n)) {
      const p = byName.get(name);
      if (!p) throw new HttpError(400, "bad_formula", t("formula.error.unknownColumn", { name }));
      if (p.type !== "formula") continue;
      if (p.id === propId || path.includes(p.id)) {
        throw new HttpError(400, "bad_formula", t("formula.error.selfReference"));
      }
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      try {
        visit(parseFormula(p.config.expression ?? ""), [...path, p.id]);
      } catch (e) {
        if (!(e instanceof FormulaError)) throw e;
      }
    }
  };
  visit(node, propId ? [propId] : []);
}

/**
 * Checks values sent for a row and returns those to store. Throws 400 on anything invalid:
 * unknown or computed column, wrong type, unknown option, unknown person, file of another page.
 */
export class InvalidDatabaseCell extends HttpError {
  /** `rowId`: the row, where a write is about several. */
  constructor(readonly propertyId: string, code: string, message: string, readonly rowId?: string) {
    super(400, code, message);
  }
}

export function validateValues(db: DbLike, properties: DatabaseProperty[], rowId: string | null, input: Record<string, unknown>) {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const out: Record<string, CellValue> = {};
  let title: string | undefined;
  for (const [propId, raw] of Object.entries(input)) {
    const prop = byId.get(propId);
    if (!prop) throw new HttpError(400, "unknown_property", t("error.unknownProperty"));
    if (COMPUTED_TYPES.includes(prop.type)) throw new InvalidDatabaseCell(propId, "computed_property", t("error.computedProperty", { name: prop.name }));
    const parsed = valueSchema(prop.type).safeParse(raw);
    if (!parsed.success) throw new InvalidDatabaseCell(propId, "invalid_value", t("error.invalidValue", { name: prop.name }));
    let value = parsed.data;
    if (typeof value === "string" && value === "" && prop.type !== "title") value = null;
    if (Array.isArray(value) && value.length === 0) value = null;

    if (prop.type === "title") {
      title = (value as string | null) ?? "";
      continue;
    }
    if (isSingleOption(prop.type) && value !== null && !(prop.config.options ?? []).some((o) => o.id === value)) {
      throw new InvalidDatabaseCell(propId, "unknown_option", t("error.unknownOption", { name: prop.name }));
    }
    if (prop.type === "multi_select" && value !== null) {
      const ids = new Set((prop.config.options ?? []).map((o) => o.id));
      if ((value as string[]).some((v) => !ids.has(v))) throw new InvalidDatabaseCell(propId, "unknown_option", t("error.unknownOption", { name: prop.name }));
      value = [...new Set(value as string[])];
    }
    if (prop.type === "person" && value !== null) {
      const ids = [...new Set(value as string[])];
      const found = db.select({ id: users.id }).from(users).where(inArray(users.id, ids)).all();
      if (found.length !== ids.length) throw new InvalidDatabaseCell(propId, "unknown_user", t("error.unknownPerson", { name: prop.name }));
      value = ids;
    }
    if (prop.type === "relation" && value !== null) {
      const ids = [...new Set(value as string[])];
      const found = prop.config.databaseId
        ? db
            .select({ id: pages.id })
            .from(pages)
            .where(and(inArray(pages.id, ids), liveRowOf(prop.config.databaseId)))
            .all()
        : [];
      if (found.length !== ids.length) throw new InvalidDatabaseCell(propId, "unknown_row", t("error.unknownRow", { name: prop.name }));
      value = ids;
    }
    if (holdsOne(prop) && Array.isArray(value) && value.length > 1) {
      throw new InvalidDatabaseCell(propId, "one_entry", t("error.oneEntry", { name: prop.name }));
    }
    if (prop.type === "file" && value !== null) {
      const files = value as { id: string; name: string }[];
      const owned = rowId
        ? db
            .select({ id: attachments.id })
            .from(attachments)
            .where(and(eq(attachments.pageId, rowId), inArray(attachments.id, files.map((f) => f.id))))
            .all()
        : [];
      if (owned.length !== new Set(files.map((f) => f.id)).size) throw new InvalidDatabaseCell(propId, "unknown_file", t("error.unknownFile"));
    }
    out[propId] = value;
  }
  return { values: out, title };
}

// --- Changing a column's type -------------------------------------------------------------

export const TRUE_WORDS = new Set(["oui", "yes", "true", "vrai", "ja", "wahr", "sí", "si", "verdadero", "vero", "1", "x", "✓", "✔"]);

export function parseNumber(s: string): number | null {
  const cleaned = s.replace(/[\s €$£%]/g, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return Number(cleaned);
}

export function parseDate(s: string): string | null {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
  const fr = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (fr) return `${fr[3]}-${fr[2].padStart(2, "0")}-${fr[1].padStart(2, "0")}`;
  return null;
}

/** Text shown for a value; used as the pivot when converting between types. */
export function valueToText(value: CellValue, prop: DatabaseProperty): string {
  if (value === null || value === undefined) return "";
  const opts = new Map((prop.config.options ?? []).map((o) => [o.id, o.name]));
  switch (prop.type) {
    case "select":
    case "status":
      return opts.get(value as string) ?? "";
    case "multi_select":
      return (value as string[]).map((v) => opts.get(v) ?? "").filter(Boolean).join(", ");
    case "date": {
      const d = value as { start: string; end?: string | null };
      return d.end ? `${d.start} → ${d.end}` : d.start;
    }
    case "checkbox":
      return value ? t("common.yes") : "";
    case "unique_id":
      return rowKeyText(prop.config, value);
    case "last_edited_by":
      return "";
    case "file":
      return (value as { name: string }[]).map((f) => f.name).join(", ");
    case "person":
      return "";
    default:
      return String(value);
  }
}

/**
 * Converts every row's value when a column changes type, the way a spreadsheet would:
 * through the displayed text. Text becoming a select creates one option per distinct value.
 */
export function convertColumn(rowValues: CellValue[], from: DatabaseProperty, toType: PropertyType, toConfig: PropertyConfig) {
  const texts = rowValues.map((v) => valueToText(v, from));
  const config: PropertyConfig = { ...toConfig };
  if (hasOptions(toType)) {
    // Between option columns, the options carry over (ids, colors, statuses' categories).
    // Otherwise a status column starts with its usual options, which values then match by name.
    const options: SelectOption[] = hasOptions(from.type)
      ? [...(from.config.options ?? [])]
      : [...(config.options ?? (toType === "status" ? defaultStatusOptions() : []))];
    const byName = new Map(options.map((o) => [o.name.toLowerCase(), o]));
    const colors = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
    const ensure = (name: string) => {
      const key = name.toLowerCase();
      let o = byName.get(key);
      if (!o) {
        o = { id: randomUUID().slice(0, 8), name: name.slice(0, 100), color: colors[options.length % colors.length] };
        options.push(o);
        byName.set(key, o);
      }
      return o.id;
    };
    // Options with equal names, each for its own project, can't be told apart by their texts.
    const known = new Set(options.map((o) => o.id));
    const byId = hasOptions(from.type) && byName.size < options.length;
    const values = texts.map((t, i) => {
      const ids = byId ? [rowValues[i] ?? []].flat().filter((id): id is string => typeof id === "string" && known.has(id)) : [];
      if (ids.length && (toType === "multi_select" || ids.length === 1)) return toType === "multi_select" ? ids : ids[0]!;
      const parts = (toType === "multi_select" ? t.split(",") : [t]).map((p) => p.trim()).filter(Boolean);
      if (!parts.length) return null;
      return toType === "multi_select" ? [...new Set(parts.map(ensure))] : ensure(parts[0]);
    });
    config.options = normalizeOptions(toType, options);
    return { values: values as CellValue[], config };
  }
  const values = texts.map((t, i): CellValue => {
    if (!t) return null;
    switch (toType) {
      case "text":
      case "url":
      case "email":
      case "phone":
        return t;
      case "number":
      case "currency":
      case "percent":
        return typeof rowValues[i] === "number" ? (rowValues[i] as number) : parseNumber(t);
      case "checkbox":
        return TRUE_WORDS.has(t.trim().toLowerCase()) || rowValues[i] === true;
      case "date": {
        const d = parseDate(t);
        return d ? { start: d, end: null } : null;
      }
      default:
        return null;
    }
  });
  return { values, config };
}

/**
 * The relation columns whose other side takes one entry only ("Items" of a project, when an item has one project): a row
 * in such a cell belongs to one row at a time, so writing it can take it out of another row's cell, and a copy can't have it.
 */
export function listsOfOwnedRows(db: DbLike, properties: DatabaseProperty[]): DatabaseProperty[] {
  const twins = properties.flatMap((p) => (p.type === "relation" && p.config.twinPropertyId ? [p.config.twinPropertyId] : []));
  if (!twins.length) return [];
  const single = new Set(
    db
      .select()
      .from(databaseProperties)
      .where(inArray(databaseProperties.id, twins))
      .all()
      .filter((p) => holdsOne(toProperty(p)))
      .map((p) => p.id),
  );
  return properties.filter((p) => p.type === "relation" && single.has(p.config.twinPropertyId ?? ""));
}

/** Takes rows out of the relation cell of others, wherever those are: one in the trash may come back. */
function takeOutOfLists(db: DbLike, databaseId: string, propertyId: string, rowIds: string[], gone: ReadonlySet<string>) {
  for (const id of rowIds) {
    const row = db
      .select({ props: pages.props })
      .from(pages)
      .where(and(eq(pages.id, id), eq(pages.parentId, databaseId), eq(pages.kind, "row")))
      .get();
    const props = { ...(row?.props ?? {}) } as Record<string, CellValue>;
    const current = (props[propertyId] as string[] | null | undefined) ?? [];
    const next = current.filter((x) => !gone.has(x));
    if (next.length === current.length) continue;
    if (next.length) props[propertyId] = next;
    else delete props[propertyId];
    db.update(pages).set({ props, updatedAt: new Date() }).where(eq(pages.id, id)).run();
  }
}

/**
 * Keeps a two-way relation consistent: rows added to (or removed from) a relation cell get this row
 * added to (or removed from) the matching cell on their side. Where that cell takes one entry only, this row
 * replaces the one there, whose own cell loses the row: it moves, and never has two.
 */
export function syncTwin(db: DbLike, prop: DatabaseProperty, rowId: string, before: string[], after: string[]) {
  tidying("other_side", () => writeTwin(db, prop, rowId, before, after));
}

function writeTwin(db: DbLike, prop: DatabaseProperty, rowId: string, before: string[], after: string[]) {
  const { databaseId, twinPropertyId: twin } = prop.config;
  if (!twin || !databaseId) return;
  const added = after.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !after.includes(id));
  if (!added.length && !removed.length) return;
  const chain = getChain(db, databaseId);
  if (chain[0]?.kind !== "database" || isTrashed(chain)) return;
  requirePluginRequestPage(db, databaseId);
  const takes = added.length > 0 && listsOfOwnedRows(db, [prop]).length > 0;
  const own = added.length ? db.select({ template: pages.template, databaseId: pages.parentId }).from(pages).where(eq(pages.id, rowId)).get() : undefined;
  // A row template is a model for rows to come: it takes nothing from the rows there are, and doesn't show in their
  // cells. Nobody would see it there, and a device that writes such a cell would never agree with the server.
  if (own?.template) added.length = 0;
  const written: string[] = [];
  for (const id of [...added, ...removed]) {
    const r = getRowPage(db, databaseId, id);
    if (!r) {
      // In the trash, and it may come back: it must not list this row then.
      if (!added.includes(id)) takeOutOfLists(db, databaseId, twin, [id], new Set([rowId]));
      continue;
    }
    const props = { ...(r.props ?? {}) } as Record<string, CellValue>;
    const current = (props[twin] as string[] | null) ?? [];
    const adds = added.includes(id);
    const next = !adds ? current.filter((x) => x !== rowId) : takes ? [rowId] : [...new Set([...current, rowId])];
    if (next.length) props[twin] = next;
    else delete props[twin];
    db.update(pages).set({ props, updatedAt: new Date() }).where(eq(pages.id, id)).run();
    written.push(id);
    if (adds && takes && own?.databaseId) {
      const former = current.filter((x) => x !== rowId);
      takeOutOfLists(db, own.databaseId, prop.id, former, new Set([id]));
    }
  }
  settleKeys(db, databaseId, written);
}

/**
 * What `syncTwin` does for each of many rows just made in a database, one after the other. Each row on the other side is
 * written once, with all that link to it: a thousand rows of one project don't write its list a thousand times. Where a row
 * on the other side belongs to one row only, the last one gets it.
 */
export function syncTwinsOfNewRows(db: DbLike, databaseId: string, properties: DatabaseProperty[], rows: { id: string; props: Record<string, CellValue> }[]) {
  tidying("other_side", () => {
    for (const prop of properties) {
      const { databaseId: related, twinPropertyId: twin } = prop.config;
      if (prop.type !== "relation" || !related || !twin) continue;
      const linking = new Map<string, string[]>();
      for (const { id, props } of rows)
        for (const target of new Set((props[prop.id] as string[] | null | undefined) ?? [])) {
          const known = linking.get(target);
          if (known) known.push(id);
          else linking.set(target, [id]);
        }
      if (!linking.size) continue;
      const chain = getChain(db, related);
      if (chain[0]?.kind !== "database" || isTrashed(chain)) continue;
      requirePluginRequestPage(db, related);
      const takes = listsOfOwnedRows(db, [prop]).length > 0;
      const written: string[] = [];
      /** Rows that had one of these, and what each has to give up. */
      const former = new Map<string, Set<string>>();
      for (const [target, added] of linking) {
        const row = getRowPage(db, related, target);
        if (!row) continue;
        const current = ((row.props as Record<string, CellValue> | null)?.[twin] as string[] | null | undefined) ?? [];
        const owner = added.at(-1)!;
        if (takes) for (const id of [...current, ...added]) if (id !== owner) former.set(id, (former.get(id) ?? new Set()).add(target));
        db.update(pages)
          .set({ props: { ...row.props, [twin]: takes ? [owner] : [...current, ...added] }, updatedAt: new Date() })
          .where(eq(pages.id, target))
          .run();
        written.push(target);
      }
      for (const [id, targets] of former) takeOutOfLists(db, databaseId, prop.id, [id], targets);
      settleKeys(db, related, written);
    }
  });
}

/**
 * Relations and rollups only read databases, or rows of them, that the user can see. It asks once for each database and
 * remembers: make a new one for each answer, and none that outlives a pause or a change.
 */
export function canReadAs(db: DbLike, userId: string): CanRead {
  const asked = new Map<string, DatabaseAccess | null>();
  const access = (databaseId: string) => {
    let found = asked.get(databaseId);
    if (found === undefined) asked.set(databaseId, (found = databaseAccess(db, userId, databaseId)));
    return found;
  };
  const remember = (ask: (id: string) => boolean) => {
    const answers = new Map<string, boolean>();
    return (id: string) => {
      let answer = answers.get(id);
      if (answer === undefined) answers.set(id, (answer = ask(id)));
      return answer;
    };
  };
  // An id that no page has is asked for like any other (`getPageRole`).
  const page = remember((pageId) => getPageRole(db, userId, pageId) !== null);
  // A related database in the trash that is theirs to see keeps nobody from tidying up the conditions that name its rows.
  const seesTrashed = remember((databaseId) => getPageRole(db, userId, databaseId, { includeTrashed: true }) !== null);
  const exists = remember((pageId) => getChain(db, pageId).length > 0);
  const isUser = remember((id) => !!db.select({ id: users.id }).from(users).where(eq(users.id, id)).get());
  // What nobody can be asked about any more is left to the owners of the space, who can tidy up.
  const owns = remember((databaseId) => {
    const workspaceId = getChain(db, databaseId)[0]?.workspaceId;
    return !!workspaceId && getWorkspaceRole(db, userId, workspaceId) === "owner";
  });
  // Null: they know everybody.
  let people: Set<string> | null | undefined;
  const knowsPerson = (id: string) => {
    if (people === undefined) {
      const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get();
      people = user ? knownUserIds(db, user) : new Set();
    }
    return !people || people.has(id);
  };
  return Object.assign((databaseId: string) => access(databaseId) !== null, {
    page,
    row: (databaseId: string, rowId: string) => {
      const found = access(databaseId);
      return !!found && (found.kind === "whole" || found.rows.has(rowId));
    },
    knows: (column: Pick<DatabaseProperty, "type" | "config"> | null, id: string, home: string) => {
      if (column?.type === "person") return knowsPerson(id);
      const related = column?.config.databaseId;
      const found = related && access(related);
      if (found) return found.kind === "whole" || found.rows.has(id);
      if (related && exists(related)) return seesTrashed(related);
      // The condition is all there is to go by.
      if (page(id)) return true;
      if (exists(id)) return seesTrashed(id) && owns(home);
      return isUser(id) ? knowsPerson(id) : owns(home);
    },
    grants: (databaseId: string) => {
      const found = access(databaseId);
      return !!found && (found.kind === "whole" || found.grants);
    },
    part: (databaseId: string) => {
      const found = access(databaseId);
      return found?.kind === "part" ? new Set(found.rows.keys()) : null;
    },
  });
}

/**
 * Computes expressions as formula columns of a row would (its columns, relations and rollups included), or with no
 * columns at all when there is no row. One that is wrong or fails has a FormulaError. For buttons and automations, inside
 * the transaction that carries out their steps, and so outside the queue: `spend` bounds it (computingOutside).
 * `reads` is told the columns each expression had computed, itself included, by the names `spend` has for them.
 */
export function evaluateExpressions(
  db: DbLike,
  expressions: string[],
  row: { databaseId: string; id: string } | null,
  canRead: CanRead,
  { now, spend, reads }: { now?: () => number; spend?: Spend; reads?: (expression: string, columns: string[]) => void } = {},
): Map<string, FormulaResult | FormulaError | null> {
  const results = new Map<string, FormulaResult | FormulaError | null>();
  const attempt = (expression: string, compute: () => FormulaResult | null) => {
    try {
      results.set(expression, compute());
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      results.set(expression, error);
    }
  };
  if (!row) {
    const unknown = (name: string) => {
      throw new FormulaError(t("formula.error.unknownColumn", { name }));
    };
    for (const expression of expressions) {
      const taken: TakenWork = { units: 0 };
      attempt(expression, () => computeFormula(parseCached(expression), unknown, { now }, taken));
      spend?.(taken, expression);
      reads?.(expression, [expression]);
    }
    return results;
  }
  const properties = listProperties(db, row.databaseId);
  const page = getRowPage(db, row.databaseId, row.id);
  // Formula columns for the time of the computation, filled like the others.
  const temporary = expressions.map((expression, i): DatabaseProperty => {
    const id = `expression-${randomUUID()}`;
    return { id, name: id, type: "formula", config: { expression }, position: properties.length + i };
  });
  const rows = page ? [toRow(page, properties)] : [];
  const all = [...properties, ...temporary];
  if (page) {
    const { columnsFor } = computingOutside(() => enrichRows(db, all, rows, canRead, { now, columns: columnsToCompute(all, temporary.map((p) => p.id)) }), spend);
    if (reads) for (const { id, config } of temporary) reads(config.expression!, columnsFor?.(id) ?? []);
  }
  for (const { id, config } of temporary)
    attempt(config.expression!, () => {
      parseCached(config.expression!);
      if (!page) throw new FormulaError(t("button.noRow"));
      const result = (rows[0]!.values[id] as FormulaResult | null) ?? null;
      if (result?.kind === "error") throw new FormulaError(result.value);
      return result;
    });
  return results;
}
