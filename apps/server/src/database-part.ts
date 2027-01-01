import {
  atLeast,
  BLOCKED_FILTER_ID,
  categoryGroupKey,
  GROUP_SETTINGS,
  groupRows,
  hasConditions,
  hasOptions,
  PAGE_TYPE_FILTER_ID,
  PEOPLE_TYPES,
  RELATIVE_DATES,
  STATUS_GROUPS,
  t,
  THIS_PAGE,
  UNSAVED_VIEW,
  viewConfigSchema,
  viewFilters,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type RowTemplate,
  type ViewConfig,
  type ViewFilter,
} from "@nibloft/shared";
import { readableOptions } from "@nibloft/shared/narrow-database";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { settledColumns, shownFor } from "./conditional-columns.js";
import {
  addImagePreviews,
  canReadAs,
  collectPeople,
  columnsToCompute,
  databaseVersion,
  enrichRows,
  findView,
  keepUnreadGroups,
  listProperties,
  listRowPages,
  listRowTemplates,
  namedInFilters,
  optionConditions,
  readableGroups,
  rowsAsRead,
  storedInputs,
  toRow,
  withProjects,
  type CanRead,
} from "./databases.js";
import type { DbLike } from "./db/index.js";
import { computingOutside } from "./formula-turns.js";
import { HttpError, notFound } from "./http.js";
import { onlyKeys } from "./item-keys.js";
import { cellLimits } from "./row-rights.js";
import { forColumns, knownTo, namedTargets, narrowedTo, withoutFormulas } from "./narrowing.js";
import { getPageMeta } from "./pages.js";
import type { ShownView } from "./presentations.js";
import { accessColumnOf, databaseAccess, type DatabaseAccess, type PartAccess } from "./permissions.js";

/**
 * A database as somebody gets it who has no role on it, only some of the projects its rows belong to (`PartAccess`). See
 * docs/TRACKER_CONTRACTS.md, "Access to rows". The rows come first: everything else, the columns, options, views, templates and
 * the tag of the answer, is made from the rows they may read, and nothing says that there is more.
 */

/** The database, for whoever may see it as one. Not for somebody who was only given rows of it: to them it is not there. */
export function openedDatabase(db: DbLike, userId: string, databaseId: string): DatabaseAccess {
  const access = databaseAccess(db, userId, databaseId);
  if (!access || (access.kind === "part" && !access.opens)) throw notFound();
  return access;
}

/** Where it is shown: the page the views lie on, and those of its views that are stored for that place. */
export interface PartPlace {
  page?: string;
  views?: DatabaseViewInfo[];
  linked?: DatabaseData["linked"];
}

export type ReadPart = ReturnType<typeof readPart>;

/**
 * The rows they may read, their cells as they are stored, and the columns cut down to them. `columns` and `document` (the
 * layout): as they were before, instead of as they are. `rows`: where they are read already. `opens`: of which databases the
 * layout may show views, for who is sent the layout with the rows.
 */
export function readPart(
  db: DbLike,
  userId: string,
  access: PartAccess,
  canRead: CanRead = canReadAs(db, userId),
  { columns, document, rows: given, opens }: { columns?: DatabaseProperty[]; document?: PresentationDocument | null; rows?: DatabaseRow[]; opens?: (databaseId: string) => boolean } = {},
) {
  const databaseId = access.page.id;
  const all = columns ?? listProperties(db, databaseId);
  const rows = given ?? listRowPages(db, databaseId, { ids: access.rows.keys() }).map((row) => toRow(row, all));
  const scope = accessColumnOf(db, databaseId);
  const narrowed = narrowedTo(
    db,
    userId,
    databaseId,
    [
      ...rows.map(({ id, values }) => ({ values, role: access.rows.get(id)! })),
      // What is offered for a new row of a project they may change is theirs to know, also while it has none.
      ...(scope ? [...access.createIn].map((project) => ({ values: {}, next: { [scope]: [project] }, role: "editor" as const })) : []),
    ],
    { canRead, properties: all, opens, ...(document !== undefined && { document }) },
  );
  const properties = withoutFormulas(narrowed.properties);
  const optionsOf = (id: string) => new Set(properties.find((property) => property.id === id)?.config.options?.map((option) => option.id));
  let people: ReturnType<typeof knownTo> | undefined;
  let offered: DatabaseProperty[] | undefined;
  return {
    db,
    userId,
    access,
    canRead,
    databaseId,
    all,
    rows,
    scope,
    properties,
    document: narrowed.document,
    conditions: narrowed.document?.properties ?? {},
    /** The people they know, if not everybody: asked for only where a view names one. */
    known: () => (people === undefined ? (people = knownTo(db, userId)) : people),
    /** The options they may know of, by column: those they are sent, and any that isn't offered for hidden things alone. */
    options: (id: string) =>
      (offered ??= readableOptions(all, (column, value) => canRead.knows(column, value, databaseId), optionsOf)).find((property) => property.id === id)?.config.options ?? [],
  };
}

// --- Views ---

const SETTINGS: ReadonlySet<string> = new Set(Object.keys(viewConfigSchema.shape));
const TEXT_OPERATORS: ReadonlySet<string> = new Set(["contains", "not_contains", "is", "is_not", "starts_with", "ends_with"]);
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) || (RELATIVE_DATES as readonly string[]).includes(value);

/**
 * Whether a condition compares names with a text: the titles of related rows, directly or through a rollup or a formula, or
 * through one the names of options offered for some rows only, or of people. Nobody can tell whether that text is the name of
 * something hidden.
 */
function comparesNames(f: ViewFilter, column: DatabaseProperty, { all, known }: Columns): boolean {
  if (typeof f.value !== "string" || !f.value || f.rowIds || !TEXT_OPERATORS.has(f.operator)) return false;
  if (column.type === "relation") return true;
  if (column.type !== "rollup" && column.type !== "formula") return false;
  if (f.operator === "is" && isDate(f.value)) return false;
  const reads = storedInputs(all, [column.id]);
  return all.some((read) => reads.has(read.id) && (read.type === "relation" || hasConditions(read) || (PEOPLE_TYPES.includes(read.type) && !!known())));
}

/** A condition on no column, or on exact rows in one that is no relation: it does nothing, and may still name something. */
const isInert = (f: ViewFilter, all: DatabaseProperty[]) => {
  if (f.propertyId === PAGE_TYPE_FILTER_ID || f.propertyId === BLOCKED_FILTER_ID) return false;
  const column = all.find(({ id }) => id === f.propertyId);
  return !column || (!!f.rowIds && column.type !== "relation");
};

type Columns = Pick<ReadPart, "all" | "properties" | "canRead" | "known" | "options">;

/** What a condition tells that this reader may not know. Null: nothing. */
function untold(f: ViewFilter, columns: Columns): "column" | "row" | "person" | "option" | "text" | null {
  const { all, properties, canRead, known, options } = columns;
  if (f.propertyId === PAGE_TYPE_FILTER_ID || f.propertyId === BLOCKED_FILTER_ID) return null;
  const column = all.find(({ id }) => id === f.propertyId);
  if (!column || !properties.some(({ id }) => id === column.id)) return "column";
  const { databaseId } = column.config;
  if (f.rowIds?.some((id) => id !== THIS_PAGE && !(databaseId && canRead.row(databaseId, id)))) return "row";
  if (typeof f.value === "string" && f.value) {
    // Somebody they don't know is answered like somebody who doesn't exist.
    if (PEOPLE_TYPES.includes(column.type) && f.value !== "me" && known()?.has(f.value) === false) return "person";
    if (hasOptions(column.type) && !options(column.id).some(({ id }) => id === f.value)) return "option";
  }
  return comparesNames(f, column, columns) ? "text" : null;
}

/** A condition on an option that is gone from the column: it names nothing. */
const isGone = (f: ViewFilter, all: DatabaseProperty[]) => !all.find(({ id }) => id === f.propertyId)?.config.options?.some(({ id }) => id === f.value);

/** Whether they may know of a view on a page they can read: not with a condition that names, or may name, something hidden. */
const isTold = (view: DatabaseViewInfo, columns: Columns) =>
  viewFilters(view.config).every((f) => {
    if (isInert(f, columns.all)) return true;
    const why = untold(f, columns);
    return !why || (why === "option" && isGone(f, columns.all));
  });

type GroupContext = Pick<DatabaseData, "people" | "related" | "rollupTargets">;
/** Lists and records of settings that something may be left out of. */
const CUT = ["columns", "sorts", "calculations", "filters", "simpleFilters", ...Object.values(GROUP_SETTINGS).flatMap(({ order, collapsed }) => [order, collapsed])] as const;

/**
 * The settings of a view they may know of, without the columns they don't get, nor groups that none of their rows is in. None
 * of these lists is sent empty: that would say that something was left out. `context`: of the rows, once they are worked out.
 */
function cutView(part: ReadPart, view: DatabaseViewInfo, context: GroupContext): DatabaseViewInfo {
  const { db, databaseId, all, properties, rows, canRead } = part;
  const sent = new Map(properties.map((property) => [property.id, property]));
  const config = Object.fromEntries(Object.entries(readableGroups(db, databaseId, all, [view], canRead)[0]!.config).filter(([key]) => SETTINGS.has(key))) as ViewConfig;
  if (config.columns) config.columns = config.columns.filter(({ propertyId }) => sent.has(propertyId));
  if (config.sorts) config.sorts = config.sorts.filter(({ propertyId }) => sent.has(propertyId));
  if (config.calculations) config.calculations = forColumns(properties, config.calculations);
  for (const key of ["filters", "simpleFilters"] as const) if (config[key]) config[key] = config[key].filter((f) => !isInert(f, all));
  if (config.dateProperty && !sent.has(config.dateProperty)) delete config.dateProperty;
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    const { order, collapsed, related, categories } = GROUP_SETTINGS[axis];
    const column = sent.get(config[axis] ?? "");
    if (!column) {
      for (const key of [axis, order, collapsed, related, categories]) delete config[key];
      continue;
    }
    // Of a relation: the readable rows (`readableGroups`).
    if (column.type === "relation" || (!config[order]?.length && !config[collapsed]?.length)) continue;
    const keys = new Set([
      "",
      ...STATUS_GROUPS.map(categoryGroupKey),
      ...(hasOptions(column.type)
        ? (column.config.options ?? []).map(({ id }) => id)
        : groupRows(column, rows, { properties, rows, ...context }).map(({ key }) => key)),
    ]);
    for (const list of [order, collapsed] as const) if (config[list]) config[list] = config[list].filter((key) => keys.has(key));
  }
  for (const key of CUT) if (config[key] && !Object.keys(config[key]).length) delete config[key];
  return { ...view, config };
}

/** What they get where no view is stored that they may know of: a plain table, on the page of a project with its rows alone. */
function plainView({ db, scope, properties, conditions }: ReadPart, { page, linked }: PartPlace): DatabaseViewInfo {
  const host = page ? getPageMeta(db, page) : undefined;
  const naming = host?.kind === "row" && !linked?.section ? properties.filter(({ type, config }) => type === "relation" && config.databaseId === host.parentId) : [];
  const relation = naming.find(({ id }) => id === scope) ?? naming[0];
  const config: ViewConfig = relation ? { simpleFilters: [{ propertyId: relation.id, operator: "contains", rowIds: [THIS_PAGE] }] } : {};
  // As in a new view: a column with a condition shows where only rows are that it is meant for.
  const columns = settledColumns(
    [],
    Object.entries(conditions).map(([id, when]) => ({
      id,
      fresh: true,
      shown: shownFor(
        config,
        when,
        properties.find((property) => property.id === when.propertyId),
        page ?? null,
        () => [],
      ),
    })),
  );
  return { id: UNSAVED_VIEW, name: "", type: "table", config: { ...config, ...(columns.length && { columns }) }, position: 0 };
}

/** Those of a place that they may know of. Their places are counted anew: a gap would tell of another. */
const viewsTold = (part: ReadPart, place: PartPlace) => (place.views ?? []).filter((view) => isTold(view, part)).map((view, position) => ({ ...view, position }));

/** The views of a place as they are sent. `context`: of the rows, once they are worked out. */
export function viewsOfPart(part: ReadPart, place: PartPlace = {}, context: GroupContext): DatabaseViewInfo[] {
  const told = viewsTold(part, place);
  return told.length ? told.map((view) => cutView(part, view, context)) : [plainView(part, place)];
}

/**
 * A view named by its id, where they may know of it: one on a page they can read. The database's own, and one that names
 * something hidden, are answered like a view that doesn't exist. `page`: for "this page".
 */
export function viewOfPart(part: ReadPart, viewId: string): { view: DatabaseViewInfo; page: string | null } {
  const found = findView(part.db, part.userId, part.databaseId, viewId);
  if (!found || found.own || !isTold(found.view, part)) throw notFound();
  return found;
}

/** The view of a section, as a place has it. Of one that shows a view of the database's own they aren't told: they get a plain table. */
export const sectionPlace = (page: string, shown: ShownView): Pick<PartPlace, "page" | "views"> => ({ page, views: shown.view && shown.owner ? [shown.view] : [] });

/** As `viewOfPart`, of the section that shows it. */
export function viewInSection(part: ReadPart, viewId: string, shown: ShownView): DatabaseViewInfo {
  const view = viewsTold(part, sectionPlace("", shown)).find(({ id }) => id === viewId);
  if (!view) throw notFound();
  return view;
}

// --- The answer ---

/**
 * What `loadDecided` is for the whole database. `place`: where it is shown; without one it has a plain table as its only view.
 */
export function loadPart(part: ReadPart, place: PartPlace = {}) {
  const { db, access, canRead, all, rows } = part;
  const { page } = access;
  const { related, rollupTargets: targets, undecided } = enrichRows(db, all, rows, canRead);
  const properties = namedTargets(all, part.properties, targets);
  if (properties.length < all.length) {
    const sent = new Set(properties.map(({ id }) => id));
    for (const row of rows) {
      row.values = forColumns(properties, row.values);
      row.keys = onlyKeys(row.keys, (id) => sent.has(id));
    }
  }
  const rollupTargets = forColumns(properties, targets);
  for (const row of rows) withRole(row, access.rows.get(row.id)!);
  const people = collectPeople(db, properties, rows, rollupTargets);
  const views = viewsOfPart(part, place, { people, related, rollupTargets });
  if (views.some((view) => view.type === "gallery")) addImagePreviews(db, rows);
  Object.assign(related, namedInFilters(db, properties, views, canRead, related, place.page, optionConditions(properties)));
  const templates = templatesOfPart(db, access);
  const data: DatabaseData = {
    id: page.id,
    title: page.title,
    icon: page.icon,
    role: "viewer",
    partial: true,
    createIn: [...access.createIn],
    ...(access.createIn.size && part.scope && { accessPropertyId: part.scope }),
    ...(rows.some(({ role }) => role && atLeast(role, "editor")) && cellLimits(db, part.userId, page.id, properties)),
    locked: page.locked,
    properties,
    views,
    rows,
    people,
    related,
    rollupTargets,
    templates,
    defaultTemplateId: templates.some(({ id }) => id === page.defaultTemplateId) ? page.defaultTemplateId : null,
    ...(place.linked && { linked: place.linked }),
  };
  return { data, undecided };
}

/** The row templates of their projects, each with the one it is for where they may make rows. */
export function templatesOfPart(db: DbLike, access: PartAccess): RowTemplate[] {
  const told = listRowTemplates(db, access.page.id).filter(({ id }) => access.rows.has(id));
  const scope = access.createIn.size && accessColumnOf(db, access.page.id);
  return scope ? withProjects(db, told, scope) : told;
}

/** Says what somebody may do with a row, where that is more than reading it. */
function withRole(row: DatabaseRow, role: NonNullable<DatabaseRow["role"]>) {
  if (role !== "viewer") row.role = role;
}

const NO_CONTEXT: GroupContext = { people: {}, related: {}, rollupTargets: {} };
/** Whether it takes the results of formulas or rollups to tell which groups are left out of its settings. */
const groupsAreWorkedOut = ({ all }: ReadPart, { config }: DatabaseViewInfo) =>
  (["groupBy", "subGroupBy"] as const).some((axis) => {
    const { order, collapsed } = GROUP_SETTINGS[axis];
    return !!(config[order]?.length || config[collapsed]?.length) && all.some(({ id, type }) => id === config[axis] && (type === "formula" || type === "rollup"));
  });

/** The views of a place as they are sent, where nothing else has worked out the rows. */
const viewsAsSent = (part: ReadPart, place: PartPlace) => {
  const told = viewsTold(part, place);
  return told.length ? viewsSent(part, told) : [plainView(part, place)];
};

/** What a section on the page of a row shows, without the rows. */
export const sectionView = (part: ReadPart, at: { page: string; section: string }, shown: ShownView): DatabaseViewInfo =>
  viewsAsSent(part, { ...sectionPlace(at.page, shown), linked: { pageId: at.page, blockId: at.section, canEditViews: false, section: { shared: false } } })[0]!;

const viewsSent = (part: ReadPart, told: DatabaseViewInfo[]) =>
  told.map((view) => (groupsAreWorkedOut(part, view) ? asSent(part, view) : cutView(part, view, NO_CONTEXT)));

/** Whether somebody is sent something else of the views of a place than before. */
export const viewsDiffer = (part: ReadPart, before: DatabaseViewInfo[], now: DatabaseViewInfo[]) => {
  const [was, is] = [before, now].map((views) => JSON.stringify(viewsSent(part, viewsTold(part, { views }))));
  return was !== is;
};

/**
 * The tag of the answer. It is made from what they are sent: a change of a row, view, option or project that is hidden from
 * them doesn't change it. Before `loadPart`, which fills in the rows.
 */
export function partVersion(part: ReadPart, place: PartPlace = {}): string {
  const { db, access, canRead, all, properties, rows } = part;
  const { page } = access;
  return databaseVersion(db, page, "viewer", canRead, [
    access.grants,
    [...access.createIn],
    [...access.rows].sort(([a], [b]) => (a < b ? -1 : 1)),
    [page.title, page.icon, page.locked, access.rows.has(page.defaultTemplateId ?? "") && page.defaultTemplateId],
    rowsAsRead(db, all, rows, canRead),
    templatesOfPart(db, access),
    properties,
    viewsAsSent(part, place),
    place.linked,
    collectPeople(db, properties, rows),
  ]);
}

// --- Changing the views on a page ---

/** A list as they saved it, with what they weren't sent of the stored one: each after what stood before it and is still there. */
function withUnsent<T>(stored: readonly T[] | undefined, saved: readonly T[] | undefined, idOf: (item: T) => string, sent: (item: T) => boolean): T[] | undefined {
  if (!stored?.some((item) => !sent(item))) return saved && [...saved];
  const list = [...(saved ?? [])];
  let next = 0;
  for (const item of stored) {
    if (!sent(item)) {
      list.splice(next++, 0, item);
      continue;
    }
    const at = list.findIndex((other) => idOf(other) === idOf(item));
    if (at >= 0) next = at + 1;
  }
  return list;
}

/**
 * Settings that somebody with a part of the database saves for a view: refused where they name what they aren't sent, in the same
 * words as what doesn't exist. `stored`: those of the view they change, of which they lose nothing that was kept from them.
 */
export function settingsFromPart(part: ReadPart, saved: ViewConfig, stored?: DatabaseViewInfo): ViewConfig {
  const { db, databaseId, all, properties, canRead } = part;
  const sent = new Set(properties.map(({ id }) => id));
  for (const f of viewFilters(saved)) {
    const name = properties.find(({ id }) => id === f.propertyId)?.name ?? "";
    const why = untold(f, part);
    // One that the view had already names an option that is gone, or else they weren't told of the view.
    if (why === "option" && !viewFilters(stored?.config ?? {}).some((one) => one.propertyId === f.propertyId && one.value === f.value))
      throw new HttpError(400, "unknown_option", t("error.unknownOption", { name }));
    if (why === "person") throw new HttpError(400, "unknown_user", t("error.unknownPerson", { name }));
    if (why === "column") throw new HttpError(400, "unknown_property", t("error.unknownProperty"));
    if (why === "row") throw new HttpError(400, "unknown_row", t("error.unknownRow", { name }));
    if (why === "text") throw new HttpError(400, "text_condition", t("error.textCondition", { name }));
  }
  const config: ViewConfig = { ...saved };
  const isSent = ({ propertyId }: { propertyId: string }) => sent.has(propertyId);
  // Named by them all the same, from an older copy or by a guess.
  if (config.columns) config.columns = config.columns.filter(isSent);
  if (config.sorts) config.sorts = config.sorts.filter(isSent);
  if (config.calculations) config.calculations = forColumns(properties, config.calculations);
  for (const key of ["groupBy", "subGroupBy", "dateProperty"] as const) if (config[key] && !sent.has(config[key])) config[key] = null;
  if (!stored) return config;

  const before = stored.config;
  for (const [key, value] of Object.entries(before)) if (!SETTINGS.has(key) && !Object.hasOwn(config, key)) Object.assign(config, { [key]: value });
  const places = { columns: withUnsent(before.columns, config.columns, ({ propertyId }) => propertyId, isSent), sorts: withUnsent(before.sorts, config.sorts, ({ propertyId }) => propertyId, isSent) };
  for (const [key, list] of Object.entries(places)) if (list) Object.assign(config, { [key]: list });
  const unsentSums = Object.entries(before.calculations ?? {}).filter(([id]) => !sent.has(id));
  if (unsentSums.length) config.calculations = { ...Object.fromEntries(unsentSums), ...config.calculations };
  for (const key of ["filters", "simpleFilters"] as const) {
    const inert = (before[key] ?? []).filter((f) => isInert(f, all));
    if (inert.length) config[key] = [...(config[key] ?? []), ...inert].slice(0, 50);
  }
  if (before.dateProperty && !sent.has(before.dateProperty) && !config.dateProperty) config.dateProperty = before.dateProperty;
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    if (!before[axis] || sent.has(before[axis]) || config[axis]) continue;
    const { order, collapsed, related, categories } = GROUP_SETTINGS[axis];
    for (const key of [axis, order, collapsed, related, categories] as const) if (before[key] !== undefined) Object.assign(config, { [key]: before[key] });
  }
  return keepUnreadGroups(db, databaseId, all, stored, config, canRead, asSent(part, stored).config);
}

/** A stored view of theirs as they get it, on its own: for the answer to a change. Of the formulas, only those it is grouped by. */
export function asSent(part: ReadPart, view: DatabaseViewInfo): DatabaseViewInfo {
  const rows = structuredClone(part.rows);
  const columns = columnsToCompute(part.all, [view.config.groupBy, view.config.subGroupBy].flatMap((id) => id ?? []));
  const { related, rollupTargets } = computingOutside(() => enrichRows(part.db, part.all, rows, part.canRead, { columns }));
  return cutView({ ...part, rows }, view, { people: collectPeople(part.db, part.all, rows, rollupTargets), related, rollupTargets });
}

/** How many of these views they know of: the last one can't be deleted, whatever else is there. */
export const toldAmong = (part: ReadPart, views: DatabaseViewInfo[]) => viewsTold(part, { views });
