import { createHash } from "node:crypto";
import { atLeast, t, type DatabaseProperty } from "@nibloft/shared";
import { canAdoptLink, columnsOfKind, LINK_KINDS, type LinkKind, type LinkProblem } from "@nibloft/shared/link-kinds";
import {
  COLUMN_MEANINGS,
  holdsOne,
  isClosedCategory,
  LINK_ROLES,
  STATUS_CATEGORIES,
  type ColumnMeaning,
  type LinkRole,
  type StatusCategory,
} from "@nibloft/shared/property-meanings";
import { keyFromName } from "@nibloft/shared/tracker-setup";
import {
  ADOPT_MEANINGS,
  ADOPT_NAMED_MAX,
  ADOPT_PARTS,
  ADOPT_PROJECTS_MAX,
  ADOPT_VIEWS,
  FIRST_PROJECT,
  linkChoice,
  MANY_OPEN_ITEMS,
  NEW_COLUMN,
  NO_COLUMN,
  readLinkChoice,
  type Adoptable,
  type AdoptableDatabase,
  type AdoptColumn,
  type AdoptComparison,
  type AdoptDatabase,
  type AdoptDraft,
  type AdoptLinks,
  type AdoptNumbers,
  type AdoptPart,
  type AdoptProblem,
  type AdoptStatus,
  type AdoptView,
  type NamedItems,
  type RowPlace,
} from "@nibloft/shared/tracker-adopt";
import { and, eq, isNull, sql } from "drizzle-orm";
import { canShareProjects } from "./access-columns.js";
import { categoryFor, columnFor, databaseFor, isCalledLikeNumbers, roleFor } from "./adopt-names.js";
import { planNumbers, prefixesElsewhere, type NumberedRow } from "./adopt-numbers.js";
import { newOperation } from "./change-context.js";
import { columnsAsSent, listViews } from "./databases.js";
import type { Db, DbLike } from "./db/index.js";
import { pages, trackerDatabases, trackers } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { projectKey } from "./item-keys.js";
import { linkColumnName, setStructure } from "./link-kinds.js";
import { NEW_TRACKER_TEXT } from "./new-tracker-text.js";
import { columnsOf, likeNew, say, type Column } from "./new-tracker.js";
import { getPageMeta } from "./pages.js";
import { accessColumnOf, getChain, getPageRole } from "./permissions.js";
import { projectAccess } from "./project-access.js";
import { setPropertyMeaning } from "./property-meanings.js";
import { isPublicWithSubpages, publishedViewIds } from "./public-views.js";
import { recordChanges } from "./row-changes.js";
import { storedPresentation } from "./stored-presentation.js";

/**
 * What making a tracker of databases that are there would do, for somebody who can read and change them: which column is what,
 * what is added and what stays unused. It is made before anything is written, and again when it starts (adopt-tracker.ts). It
 * suggests what nobody has chosen, and with everything chosen it answers the same answers.
 */

interface For {
  userId: string;
  workspaceId: string;
}

// --- The databases that can be chosen ---

/** Of a database they can read: why it can't be one of a tracker. */
function refusalOf(db: DbLike, { userId, workspaceId }: For, page: { id: string; locked: boolean }): AdoptableDatabase["refusal"] {
  const line = db
    .select({ workspaceId: trackers.workspaceId })
    .from(trackerDatabases)
    .innerJoin(trackers, eq(trackers.id, trackerDatabases.trackerId))
    .where(eq(trackerDatabases.databaseId, page.id))
    .get();
  // A line of a tracker in the space it came from counts for nothing (`setTrackerDatabases`).
  if (line?.workspaceId === workspaceId) return "in_tracker";
  if (!atLeast(getPageRole(db, userId, page.id), "editor")) return "no_edit";
  return page.locked ? "locked" : undefined;
}

export function adoptable(db: DbLike, who: For): Adoptable {
  const databases = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, locked: pages.locked })
    .from(pages)
    .where(and(eq(pages.workspaceId, who.workspaceId), eq(pages.kind, "database"), isNull(pages.deletedAt)))
    .orderBy(pages.title, pages.id)
    .all()
    // Nobody has a role on what is in the trash, also with a page above it.
    .filter(({ id }) => getPageRole(db, who.userId, id) && !getChain(db, id).some(({ template }) => template))
    .map(({ locked, ...page }): AdoptableDatabase => {
      const refusal = refusalOf(db, who, { id: page.id, locked });
      return { ...page, ...(refusal && { refusal }) };
    });
  const free = databases.filter(({ refusal }) => !refusal);
  return {
    databases,
    suggested: Object.fromEntries(ADOPT_PARTS.flatMap((part) => (databaseFor(free, part).one?.id ? [[part, databaseFor(free, part).one!.id]] : []))),
  };
}

const REFUSALS = { in_tracker: "adopt.refusal.in_tracker", no_edit: "adopt.refusal.no_edit", locked: "adopt.refusal.locked" } as const;

/** The databases that are named: in this space, each once, and theirs to change. */
export function requireAdoptable(db: DbLike, who: For, databases: AdoptDraft["databases"]) {
  const ids = ADOPT_PARTS.flatMap((part) => databases[part] ?? []);
  if (new Set(ids).size < ids.length) throw new HttpError(400, "database_twice", t("adopt.twice"));
  for (const id of ids) {
    const page = getPageMeta(db, id);
    if (page?.kind !== "database" || page.workspaceId !== who.workspaceId || !getPageRole(db, who.userId, id)) throw notFound();
    const refusal = refusalOf(db, who, page);
    if (refusal) throw new HttpError(409, `database_${refusal}`, t(REFUSALS[refusal], { name: page.title || t("common.untitled") }));
  }
}

// --- Columns ---

/** What `columnsOf` calls the column of a meaning. */
const KEYS = {
  "task.status": "status",
  "task.assignee": "assignee",
  "task.due": "due",
  "tracker.type": "type",
  "tracker.priority": "priority",
  "tracker.project": "project",
  "tracker.sprint": "sprint",
  "tracker.release": "release",
  "tracker.estimate": "estimate",
  "tracker.labels": "labels",
  "tracker.reporter": "reporter",
  "tracker.reviewer": "reviewer",
  "tracker.agent": "agent",
  "tracker.accepted": "accepted",
  "number.key": "key",
  "tracker.project_status": "status",
  "tracker.lead": "lead",
  "tracker.sprint_dates": "dates",
  "tracker.target_date": "date",
  "tracker.owner": "owner",
} as const satisfies Partial<Record<ColumnMeaning, string>>;
export type AdoptMeaning = keyof typeof KEYS;
export const columnKey = (meaning: AdoptMeaning) => KEYS[meaning];

/** The columns of a new tracker, and those that only an adopted one is asked for. */
export const plannedColumns = (part: AdoptPart, databases: AdoptDraft["databases"]): Column[] => [
  ...columnsOf(part, likeNew({ sprints: !!databases.sprints, releases: !!databases.releases })),
  ...(part === "items"
    ? ([
        { key: "agent", name: "agent", type: "person" },
        { key: "accepted", name: "accepted", type: "checkbox" },
      ] satisfies Column[])
    : part === "releases"
      ? ([{ key: "owner", name: "owner", type: "person" }] satisfies Column[])
      : []),
];

const TARGETS: Partial<Record<AdoptMeaning, AdoptPart>> = { "tracker.project": "projects", "tracker.sprint": "sprints", "tracker.release": "releases" };
/** The meanings asked for: those of a database that isn't chosen have no column to point there. */
export const meaningsOf = (part: AdoptPart, databases: AdoptDraft["databases"]): AdoptMeaning[] =>
  ADOPT_MEANINGS[part].filter((meaning) => {
    const to = TARGETS[meaning];
    return !to || to === "projects" || !!databases[to];
  });
/** Without them there is no tracker. */
const isRequired = (meaning: AdoptMeaning) => meaning === "task.status" || meaning === "tracker.project";
/** Suggested as new columns where there is none. The others are offered. */
const isUsual = (meaning: AdoptMeaning) =>
  !["tracker.estimate", "tracker.labels", "tracker.reporter", "tracker.reviewer", "tracker.agent", "tracker.accepted", "tracker.owner"].includes(meaning);

/** A name that no column has yet: formulas find columns by it. */
export function freeName(name: string, properties: readonly { name: string }[]): string {
  const taken = new Set(properties.map((property) => property.name.toLowerCase()));
  let free = name;
  for (let i = 2; taken.has(free.toLowerCase()); i++) free = `${name} ${i}`;
  return free;
}

const named = ({ id, name }: { id: string; name: string }) => ({ id, name });

function compareColumn(part: AdoptPart, meaning: AdoptMeaning, properties: readonly DatabaseProperty[], draft: AdoptDraft): AdoptColumn {
  const to = TARGETS[meaning];
  const types: readonly string[] = COLUMN_MEANINGS[meaning].types;
  const target = to && draft.databases[to];
  const fitting = properties.filter(({ type, config }) => types.includes(type) && !config.role && (!to || (!!target && config.databaseId === target)));
  const required = isRequired(meaning) || (meaning === "number.key" && !!draft.numbers?.on);
  const given = draft.columns?.[part]?.[meaning];
  const suggested = (): string | undefined => {
    const present = fitting.find(({ config }) => config.meaning?.includes(meaning));
    if (present) return present.id;
    const { one, several } = columnFor(fitting, meaning);
    if (one) return one.id;
    if (several) return undefined;
    // A relation says by where it points what it is, and a status is one.
    if (to || meaning === "task.status" || meaning === "tracker.project_status") {
      if (fitting.length === 1) return fitting[0]!.id;
      if (fitting.length) return undefined;
    }
    return isUsual(meaning) ? NEW_COLUMN : NO_COLUMN;
  };
  const isChoice = given !== undefined && (given === NEW_COLUMN || (given === NO_COLUMN && !required) || fitting.some(({ id }) => id === given));
  const choice = isChoice ? given : suggested();
  const almost = properties.filter(
    (property) => property.type !== "title" && !property.config.role && !types.includes(property.type) && columnFor([property], meaning).one,
  );
  return {
    meaning,
    ...(choice && { choice }),
    fitting: fitting.map(named),
    ...(choice && !fitting.some(({ id }) => id === choice) && almost.length && { almost: almost.map(named) }),
    ...(required && { required }),
  };
}

// --- Statuses ---

const known = (group: string | undefined) => STATUS_CATEGORIES.find((category) => category === group) ?? null;

/**
 * The categories of a status column. Only what couldn't be said before there were five of them is suggested otherwise: an option that
 * is called like "Backlog" and is "to do", or like "Cancelled" and is "done". The rest stays as somebody set it.
 */
function compareStatus({ id, name, config }: DatabaseProperty, given: Record<string, StatusCategory> | undefined): AdoptStatus {
  const options = (config.options ?? []).map((option) => {
    const now = known(option.group);
    const said = categoryFor(option.name);
    const better = now === null || (now === "todo" && said === "backlog") || (now === "done" && said === "cancelled");
    const category = given ? (given[option.id] ?? now) : better ? (said ?? now) : now;
    return { id: option.id, name: option.name, now, category };
  });
  // One without a category counts as "to do".
  return { id, name, options, missing: STATUS_CATEGORIES.filter((category) => !options.some((option) => (option.category ?? "todo") === category)) };
}

// --- Rows ---

type Row = NumberedRow;
/** All but row templates, in the order in which they get numbers. */
export const rowsOf = (db: DbLike, databaseId: string): Row[] =>
  db
    .select({ id: pages.id, title: pages.title, props: pages.props, deletedAt: pages.deletedAt, locked: pages.locked })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), eq(pages.template, false)))
    .orderBy(pages.createdAt, pages.position, pages.id)
    .all()
    .map(({ props, deletedAt, ...row }) => ({ ...row, cells: (props ?? {}) as Row["cells"], trashed: !!deletedAt }));

/** The project in a cell, for a column of relations. */
export const projectIn = (cells: Row["cells"], column: string) => (cells[column] as string[] | null | undefined)?.[0];

/** A key like this one that isn't taken. */
function freeKey(base: string, taken: ReadonlySet<string>): string {
  let key = base;
  for (let i = 2; taken.has(key); i++) key = `${base.slice(0, 10 - String(i).length)}${i}`;
  return key;
}
/** A key for each project that has none, unlike every other. */
function suggestKeys(projects: readonly { id: string; title: string }[], taken: Set<string>): Record<string, string> {
  return Object.fromEntries(
    projects.map(({ id, title }) => {
      const key = freeKey(keyFromName(title) || "P", taken);
      taken.add(key);
      return [id, key];
    }),
  );
}

/** The first of some items, by name. */
export const itemsNamed = (rows: readonly { id: string; title: string }[]): NamedItems => ({
  total: rows.length,
  rows: rows.slice(0, ADOPT_NAMED_MAX).map(({ id, title }) => ({ id, title })),
});

// --- Trying it out ---

/**
 * Runs something that only adds, and makes sure of it: every cell there was still holds what it did, apart from entries whose page is
 * gone for good. Otherwise nothing of it is kept, and the answer names the row. `renumbered`, filled by `run`: rows that get another
 * number in their ID column, as the comparison has said.
 */
export function addingOnly<T>(tx: DbLike, databaseIds: readonly string[], run: () => T, renumbered: ReadonlyMap<string, string> = new Map()): T {
  const read = () => databaseIds.flatMap((id) => allRows(tx, id));
  const before = read();
  const result = run();
  const after = new Map(read().map((row) => [row.id, row]));
  const exists = (id: string) => !!tx.select({ id: pages.id }).from(pages).where(eq(pages.id, id)).get();
  for (const { id, title, cells } of before) {
    const now = after.get(id);
    for (const [column, value] of Object.entries(cells)) {
      const left = now?.cells[column];
      if (JSON.stringify(left) === JSON.stringify(value) || (now && renumbered.get(id) === column)) continue;
      const kept = Array.isArray(value) && (value as string[]).every((entry) => (left as string[] | undefined)?.includes(entry) || !exists(entry));
      if (now?.title !== title || !kept) throw new HttpError(409, "adopt_would_change", t("adopt.wouldChange", { name: title || t("common.untitled") }));
    }
  }
  return result;
}
const allRows = (db: DbLike, databaseId: string) =>
  db
    .select({ id: pages.id, title: pages.title, props: pages.props })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row")))
    .all()
    .map(({ props, ...row }) => ({ ...row, cells: (props ?? {}) as Row["cells"] }));

class Undone extends Error {}
/** Why a change would be refused. It is made and undone again. */
function problemOf(db: DbLike, userId: string, databaseIds: readonly string[], change: (tx: DbLike) => void): AdoptProblem | undefined {
  try {
    db.transaction((tx) =>
      recordChanges(tx, newOperation("web", userId), () => {
        addingOnly(tx, databaseIds, () => change(tx));
        throw new Undone();
      }),
    );
  } catch (error) {
    if (error instanceof Undone) return undefined;
    if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
    const { total, rows } = (error.data ?? {}) as { total?: number; rows?: { id: string; title: string; problem?: LinkProblem }[] };
    return {
      message: error.message,
      ...(total && { total }),
      ...(rows && {
        rows: rows.slice(0, ADOPT_NAMED_MAX).map(({ id, title, problem }) => ({ id, title, ...(problem && { problem }), ...placeOfRow(db, id) })),
      }),
    };
  }
}

/** Where a row is that nobody sees in the database. */
function placeOfRow(db: DbLike, id: string): { where?: RowPlace } {
  const row = db.select({ deletedAt: pages.deletedAt, template: pages.template }).from(pages).where(eq(pages.id, id)).get();
  return row?.deletedAt ? { where: "trash" } : row?.template ? { where: "template" } : {};
}

/**
 * Rows that hold an entry in the trash next to another one. Nobody sees it in the cell, and it comes back with what it links to: one
 * entry only would take it away. So the person decides, and is told which pages it is about.
 */
function heldByTrash(db: DbLike, databaseId: string, { id, name, type }: DatabaseProperty): AdoptProblem | undefined {
  if (type !== "relation") return undefined;
  const entries = (cells: Row["cells"]) => (Array.isArray(cells[id]) ? (cells[id] as string[]) : []);
  const several = allRows(db, databaseId).filter(({ cells }) => entries(cells).length > 1);
  const linked = JSON.stringify([...new Set(several.flatMap(({ cells }) => entries(cells)))]);
  const trashed = new Map(
    db
      .select({ id: pages.id, title: pages.title })
      .from(pages)
      .where(sql`${pages.id} IN (SELECT value FROM json_each(${linked})) AND ${pages.deletedAt} IS NOT NULL`)
      .orderBy(pages.title, pages.id)
      .all()
      .map((page) => [page.id, page.title || t("common.untitled")]),
  );
  const rows = several.filter(({ cells }) => entries(cells).some((entry) => trashed.has(entry)));
  if (!rows.length) return undefined;
  return {
    message: t("adopt.heldByTrash", { name, pages: [...trashed.values()].slice(0, ADOPT_NAMED_MAX).join(", ") }),
    total: rows.length,
    rows: rows.slice(0, ADOPT_NAMED_MAX).map(({ id, title }) => ({ id, title, ...placeOfRow(db, id) })),
  };
}

// --- Links and views ---

function compareLinks(
  kind: LinkKind,
  properties: readonly DatabaseProperty[],
  databaseId: string,
  given: string | undefined,
  /** Columns that another kind has. */
  claimed: ReadonlySet<string>,
): AdoptLinks & { choice?: string } {
  const there = columnsOfKind(properties, kind).length === LINK_KINDS[kind].length;
  if (there) return { kind, there, columns: [], choice: NO_COLUMN };
  // Half a pair is completed by switching the kind on.
  const free = columnsOfKind(properties, kind).length
    ? []
    : properties.filter((property) => canAdoptLink(databaseId, properties, property) && !claimed.has(property.id));
  const columns = free.flatMap((property) => LINK_KINDS[kind].map((role) => ({ ...named(property), role })));
  const choices = columns.map(({ id, role }) => linkChoice(id, role));
  const meant = columns.filter(({ name, role }) => roleFor(name) === role);
  // The two sides of one link come to the same, whichever is chosen.
  const isPair = meant.length === 2 && free.find(({ id }) => id === meant[0]!.id)?.config.twinPropertyId === meant[1]!.id;
  const suggested = !meant.length ? NEW_COLUMN : meant.length === 1 || isPair ? linkChoice(meant[0]!.id, meant[0]!.role) : undefined;
  const choice = given !== undefined && [NEW_COLUMN, NO_COLUMN, ...choices].includes(given) ? given : suggested;
  return { kind, there, columns, ...(choice && { choice }) };
}

/** What `completeLinks` changes of the settings of two columns besides what they hold. */
function notesOf(properties: readonly DatabaseProperty[], { propertyId, role }: NonNullable<ReturnType<typeof readLinkChoice>>): string[] {
  const column = properties.find(({ id }) => id === propertyId)!;
  const other = properties.find(({ id }) => id !== propertyId && id === column.config.twinPropertyId);
  const { twin } = LINK_ROLES[role];
  const left = twin === role ? other : undefined;
  const now = [{ column, role }, ...(other && !left ? [{ column: other, role: twin }] : [])];
  return [
    ...(left ? [t("linkKinds.adoptLeaves", { name: left.name })] : []),
    ...now.flatMap(({ column: { name, config }, role }) => (config.single && !LINK_ROLES[role].single ? [t("linkKinds.adoptFrees", { name })] : [])),
  ];
}

const texts = Object.values(NEW_TRACKER_TEXT);
/** The name of a view of the items that does what this one would do. */
function viewLike(view: AdoptView, views: ReturnType<typeof listViews>, column: (meaning: AdoptMeaning) => string | undefined): string | undefined {
  const [status, sprint, project, assignee] = (["task.status", "tracker.sprint", "tracker.project", "task.assignee"] as const).map(column);
  const filtered = (propertyId: string | undefined, test: (filter: { value?: unknown; categories?: readonly string[] }) => boolean) =>
    views.find(({ config }) => propertyId && config.filters?.some((filter) => filter.propertyId === propertyId && test(filter)));
  const grouped = (propertyId: string | undefined, type?: string) =>
    views.find((one) => propertyId && one.config.groupBy === propertyId && (!type || one.type === type));
  const found = {
    board: () => grouped(status, "board"),
    backlog: () =>
      filtered(status, ({ categories }) => categories?.length === 1 && categories[0] === "backlog") ??
      views.find(({ name }) => texts.some((text) => text.backlog.toLowerCase() === name.trim().toLowerCase())),
    sprints: () => grouped(sprint, "board"),
    mine: () => filtered(assignee, ({ value }) => value === "me" || (Array.isArray(value) && value.includes("me"))),
    project: () => grouped(project),
  }[view]();
  return found?.name;
}

// --- The comparison ---

/** Where a database of projects is made, if none is chosen: beside the work items, if that is a page that can have one. */
export function placeForProjects(db: DbLike, itemsId: string): string | null {
  const above = getPageMeta(db, itemsId)?.parentId;
  const page = above ? getPageMeta(db, above) : undefined;
  return page?.kind === "page" && (page.pageType ?? "document") === "document" && !page.locked ? page.id : null;
}

export function compare(db: Db, who: For, draft: AdoptDraft): AdoptComparison {
  requireAdoptable(db, who, draft.databases);
  const { userId } = who;
  const { databases } = draft;
  const itemsId = databases.items;
  const ids = ADOPT_PARTS.flatMap((part) => databases[part] ?? []);
  const columnsIn = Object.fromEntries(ADOPT_PARTS.map((part) => [part, databases[part] ? columnsAsSent(db, userId, databases[part]) : []])) as Record<
    AdoptPart,
    DatabaseProperty[]
  >;
  const parts = ADOPT_PARTS.filter((part) => part === "projects" || databases[part]);
  const title = (part: AdoptPart) => (databases[part] && getPageMeta(db, databases[part])?.title) || say(part);

  // Which column is what.
  const found = Object.fromEntries(
    parts.map((part) => [part, meaningsOf(part, databases).map((meaning) => compareColumn(part, meaning, columnsIn[part], draft))]),
  ) as Partial<Record<AdoptPart, AdoptColumn[]>>;
  const choiceOf = (part: AdoptPart, meaning: AdoptMeaning) => found[part]?.find((column) => column.meaning === meaning)?.choice;
  /** The column that is there and chosen. */
  const columnOf = (part: AdoptPart, meaning: AdoptMeaning) => columnsIn[part].find(({ id }) => id === choiceOf(part, meaning));
  for (const column of found.items ?? []) {
    const chosen = columnsIn.items.find(({ id }) => id === column.choice);
    if (!chosen || !("single" in COLUMN_MEANINGS[column.meaning]) || holdsOne(chosen)) continue;
    const problem = problemOf(db, userId, ids, (tx) => void setPropertyMeaning(tx, userId, itemsId, chosen.id, { single: true }));
    if (problem) column.problem = problem.rows ? problem : (heldByTrash(db, itemsId, chosen) ?? problem);
    else column.limited = true;
  }

  const statusOf = (part: AdoptPart, meaning: AdoptMeaning) => {
    const column = columnOf(part, meaning);
    return column ? [compareStatus(column, draft.statuses?.[column.id])] : [];
  };
  const statuses: Partial<Record<AdoptPart, AdoptStatus[]>> = {
    items: statusOf("items", "task.status"),
    projects: statusOf("projects", "tracker.project_status").map((status) => ({ ...status, missing: [] })),
  };
  const itemStatus = statuses.items![0];

  // The items.
  const rows = rowsOf(db, itemsId);
  const live = rows.filter(({ trashed }) => !trashed);
  const category = new Map(itemStatus?.options.map((option) => [option.id, option.category ?? "todo"]));
  const open = live.filter(({ cells }) => !isClosedCategory(category.get(cells[itemStatus?.id ?? ""] as string) ?? "todo")).length;
  const projectColumn = columnOf("items", "tracker.project");
  const projectRows = databases.projects ? rowsOf(db, databases.projects) : [];
  const projectIds = new Set(projectRows.flatMap(({ id, trashed }) => (trashed ? [] : [id])));
  const projectOfRow = ({ cells }: Row) => (projectColumn ? projectIn(cells, projectColumn.id) : undefined);
  const withoutProject = live.filter((row) => !projectOfRow(row));
  const lockedOnes = withoutProject.filter(({ locked }) => locked);
  const defaultProject =
    draft.defaultProject === undefined
      ? databases.projects
        ? null
        : FIRST_PROJECT
      : draft.defaultProject !== null && (databases.projects ? projectIds.has(draft.defaultProject) : draft.defaultProject === FIRST_PROJECT)
        ? draft.defaultProject
        : null;
  const trashedProjects = new Set(projectRows.flatMap(({ id, trashed }) => (trashed ? [id] : [])));
  const inTrash = live.filter((row) => trashedProjects.has(projectOfRow(row) ?? "")).length;
  /** A lock means that nobody changes the item: it stays without a project. */
  const isAssigned = (row: Row) => !!defaultProject && !row.trashed && !row.locked && !projectOfRow(row);

  // Their numbers.
  const idColumn = columnsIn.items.find(({ type }) => type === "unique_id");
  const byProject = !!idColumn?.config.numberBy;
  const sources = byProject
    ? []
    : idColumn
      ? [idColumn]
      : columnsIn.items.filter(({ type, name }) => (type === "text" || type === "number") && isCalledLikeNumbers(name));
  const on = !byProject && !!draft.numbers?.on;
  const from = !on ? null : idColumn ? idColumn.id : (sources.find(({ id }) => id === draft.numbers?.from)?.id ?? null);
  const keyColumn = columnOf("projects", "number.key");
  const written = projectRows.map((row) => {
    const text = keyColumn ? String(row.cells[keyColumn.id] ?? "").trim() : "";
    return { ...row, text, key: projectKey(text) ?? null };
  });
  const taken = new Set(written.flatMap(({ key }) => key ?? []));
  const keyless = written.filter(({ text, trashed, locked }) => !text && !trashed && !locked).slice(0, ADOPT_PROJECTS_MAX);
  const elsewhere = on ? prefixesElsewhere(db, who.workspaceId, idColumn?.id) : new Set<string>();
  const suggestedKeys = suggestKeys(
    keyless.filter(({ id }) => draft.keys?.[id] === undefined),
    new Set([...taken, ...elsewhere, ...Object.values(draft.keys ?? {}).flatMap((key) => key ?? [])]),
  );
  const keys: Record<string, string | null> = Object.fromEntries(
    keyless.map(({ id }) => [id, draft.keys?.[id] === undefined ? suggestedKeys[id]! : draft.keys[id]]),
  );
  const seen = new Set<string>();
  const projects = written.flatMap(({ id, title, text, key, trashed, locked }): AdoptNumbers["projects"] => {
    const own = key ?? keys[id] ?? null;
    const problem =
      text && !key ? "format" : own && seen.has(own) ? "taken" : key && key !== text ? "capitals" : own && elsewhere.has(own) ? "used" : undefined;
    if (own) seen.add(own);
    if (trashed && !problem) return [];
    return [{ id, title, key: text || null, ...(problem && { problem }), ...(!text && locked && { locked: true as const }) }];
  });
  const project = databases.projects ? undefined : (draft.project ?? firstProject(title("items"), elsewhere));
  if (project && elsewhere.has(project.key)) projects.push({ id: FIRST_PROJECT, title: project.name, key: project.key, problem: "used" });
  const counting = project
    ? [{ id: FIRST_PROJECT, title: project.name, key: project.key }]
    : written.flatMap(({ id, title, key, trashed }) => {
        const own = key ?? keys[id];
        return own ? [{ id, title, key: own, trashed }] : [];
      });
  const counted = on
    ? planNumbers(db, {
        ...{ rows, databaseId: itemsId, from, projects: counting, elsewhere },
        ...(idColumn && { column: idColumn }),
        projectOf: (row) => projectOfRow(row) ?? (isAssigned(row) ? defaultProject! : undefined),
        waitsFor: (row) => (row.locked && !row.trashed && !projectOfRow(row) ? (defaultProject ?? undefined) : undefined),
        leaveOut: new Set(draft.numbers?.leaveOut),
      })
    : undefined;
  const counts = counted?.counts ?? [];
  const leaveOut = counts.flatMap(({ id, stray }) => (stray && draft.numbers?.leaveOut?.includes(id) ? [id] : []));

  // Links between items.
  const kinds = Object.keys(LINK_KINDS) as LinkKind[];
  /** A column holds one kind of links. What somebody chose comes before what is suggested, whichever kind is asked first. */
  const bothSides = (choice: string | undefined) => {
    const column = columnsIn.items.find(({ id }) => id === readLinkChoice(choice ?? "")?.propertyId);
    return column ? [column.id, ...(column.config.twinPropertyId ? [column.config.twinPropertyId] : [])] : [];
  };
  const links: ReturnType<typeof compareLinks>[] = [];
  for (const kind of kinds) {
    const earlier = links.flatMap(({ choice }) => bothSides(choice));
    const chosen = kinds.flatMap((other) => (other !== kind && draft.links?.[kind] === undefined ? bothSides(draft.links?.[other]) : []));
    links.push(compareLinks(kind, columnsIn.items, itemsId, draft.links?.[kind], new Set([...earlier, ...chosen])));
  }
  for (const link of links) {
    const adopt = readLinkChoice(link.choice ?? "");
    const problem = adopt && problemOf(db, userId, ids, (tx) => setStructure(tx, userId, itemsId, { adopt }));
    const column = problem && !problem.rows && columnsIn.items.find(({ id }) => id === adopt.propertyId);
    if (problem) link.problem = (column && heldByTrash(db, itemsId, column)) || problem;
    else if (adopt) link.notes = notesOf(columnsIn.items, adopt);
  }

  const views = listViews(db, itemsId);
  const offered = ADOPT_VIEWS.filter((view) => view !== "sprints" || databases.sprints).map((view) => {
    const there = viewLike(view, views, (meaning) => columnOf("items", meaning)?.id);
    return { view, ...(there !== undefined && { there }) };
  });
  const isNew = offered.flatMap(({ view, there }) => (there === undefined ? [view] : []));
  const templates = db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.parentId, itemsId), eq(pages.kind, "row"), eq(pages.template, true), isNull(pages.deletedAt)))
    .all().length;
  const arranged = (part: AdoptPart) => !!databases[part] && storedPresentation(db, databases[part]).version > 0;
  const free = parts.filter((part) => !arranged(part));

  const possible = canShareProjects();
  const giving = accessColumnOf(db, itemsId);
  const access =
    possible && !giving
      ? // Of projects that are still to be made, nobody has one.
        projectAccess(
          db,
          userId,
          itemsId,
          { id: projectColumn?.id ?? NEW_COLUMN, databaseId: databases.projects ?? "" },
          { [defaultProject ?? ""]: rows.filter(isAssigned).length },
        )
      : undefined;

  const answers: AdoptDraft = {
    databases,
    ...(project && { project }),
    columns: Object.fromEntries(
      parts.map((part) => [part, Object.fromEntries(found[part]!.flatMap(({ meaning, choice }) => (choice ? [[meaning, choice]] : [])))]),
    ),
    statuses: Object.fromEntries(
      Object.values(statuses)
        .flat()
        .map(({ id, options }) => [id, Object.fromEntries(options.flatMap((option) => (option.category ? [[option.id, option.category]] : [])))]),
    ),
    options: itemStatus ? itemStatus.missing.filter((name) => draft.options?.includes(name) ?? true) : [],
    numbers: { on, from, ...(leaveOut.length && { leaveOut }) },
    keys,
    defaultProject,
    links: Object.fromEntries(links.flatMap(({ kind, choice }) => (choice ? [[kind, choice]] : []))),
    views: isNew.filter((view) => draft.views?.includes(view) ?? true),
    templates: templates === 0 && (draft.templates ?? true),
    layouts: free.filter((part) => draft.layouts?.includes(part) ?? true),
    share: access && draft.share === access.fingerprint ? access.fingerprint : null,
  };

  const planned = (part: AdoptPart) => {
    const plan = plannedColumns(part, databases);
    const names: string[] = [];
    const add = (name: string) => names.push(freeName(name, [...columnsIn[part], ...names.map((name) => ({ name }))]));
    const wanted = new Set(
      found[part]!.flatMap(({ meaning, choice }): string[] =>
        choice === NEW_COLUMN && (meaning !== "number.key" || on || !databases.projects) ? [columnKey(meaning as AdoptMeaning)] : [],
      ),
    );
    for (const { key, name } of plan) if (wanted.has(key)) add(say(name));
    if (part !== "items") return names;
    for (const { kind, there, choice } of links) {
      if (there || !choice || choice === NO_COLUMN) continue;
      const adopt = readLinkChoice(choice);
      const column = columnsIn.items.find(({ id }) => id === adopt?.propertyId);
      const has = new Set<LinkRole>(columnsOfKind(columnsIn.items, kind).flatMap(({ config }) => config.role ?? []));
      for (const role of LINK_KINDS[kind]) if (!has.has(role) && (!adopt || (role !== adopt.role && !column?.config.twinPropertyId))) add(linkColumnName(role));
    }
    if (on && !idColumn) add(say("id"));
    return names;
  };
  const used = new Set([
    ...Object.values(found).flatMap((columns) => columns.flatMap(({ meaning, choice }) => (meaning === "number.key" && !on ? [] : (choice ?? [])))),
    ...links.flatMap(({ choice }) => readLinkChoice(choice ?? "")?.propertyId ?? []),
    ...(from ? [from] : []),
  ]);
  const isUnused = ({ id, type, config }: DatabaseProperty) =>
    type !== "title" &&
    !used.has(id) &&
    !config.role &&
    !config.meaning?.length &&
    !config.numberBy &&
    ![...used].some((other) => columnsIn.items.find((one) => one.id === other)?.config.twinPropertyId === id);
  const isPublic = (part: AdoptPart) => {
    const id = databases[part];
    if (id) return publishedViewIds(db, id).length > 0 || isPublicWithSubpages(db, id);
    const place = placeForProjects(db, itemsId);
    return !!place && isPublicWithSubpages(db, place);
  };

  const undecided = Object.values(found).some((columns) =>
    columns.some(({ meaning, choice, problem }) => (!choice && (meaning !== "number.key" || on)) || problem),
  );
  const blocked =
    undecided ||
    links.some(({ choice, problem }) => !choice || problem) ||
    (on && projects.some(({ problem }) => problem)) ||
    (!databases.projects && !project);

  const comparison: Omit<AdoptComparison, "basis"> = {
    name: nameOf(db, userId, itemsId),
    answers,
    databases: parts.map((part): AdoptDatabase => ({
      part,
      ...(databases[part] && { id: databases[part] }),
      title: title(part),
      columns: found[part]!,
      statuses: statuses[part] ?? [],
      added: planned(part),
      unused: columnsIn[part].filter(isUnused).map(({ name }) => name),
      arranged: arranged(part),
      ...(isPublic(part) && { public: true as const }),
    })),
    numbers: {
      ...(idColumn && { column: { ...named(idColumn), byProject } }),
      sources: sources.map(named),
      kept: counted?.kept.length ?? 0,
      refused: { total: counted?.refused.length ?? 0, rows: counted?.refused.slice(0, ADOPT_NAMED_MAX) ?? [] },
      projects: projects.sort((a, b) => Number(!!b.problem) - Number(!!a.problem)).slice(0, ADOPT_PROJECTS_MAX),
      projectCount: projects.length,
      counts: [...counts].sort((a, b) => Number(!!b.stray) - Number(!!a.stray)).slice(0, ADOPT_PROJECTS_MAX),
    },
    items: { total: live.length, open, many: open > MANY_OPEN_ITEMS, withoutProject: withoutProject.length, locked: itemsNamed(lockedOnes), inTrash },
    links: links.map(({ choice: _choice, ...link }) => link),
    views: offered,
    templates,
    sharing: {
      possible,
      ...(giving && { column: columnsIn.items.find(({ id }) => id === giving)?.name ?? "" }),
      ...(access && { access }),
    },
    blocked,
  };
  return { ...comparison, basis: basisOf(comparison, columnsIn, views) };
}

function firstProject(title: string, taken: ReadonlySet<string>): AdoptDraft["project"] {
  const key = keyFromName(title);
  return title.trim() && key ? { name: title.trim().slice(0, 100), key: freeKey(key, taken) } : undefined;
}

/** What a tracker of these items is called: as the page above them, for who can read that, or as they are (`titleOf` in trackers.ts). */
function nameOf(db: DbLike, userId: string, itemsId: string): string {
  const items = getPageMeta(db, itemsId)!;
  const above = items.parentId && getPageRole(db, userId, items.parentId) ? getPageMeta(db, items.parentId) : undefined;
  return (above?.kind === "page" && above.title) || items.title || say("items");
}

/**
 * Stands for all that was shown and for the columns and views it was made from. How many items there are isn't part of it: work goes on
 * in a database, and somebody who adds an item changes nothing of what was agreed to.
 */
function basisOf(
  { items: { many }, numbers: { kept: _kept, counts, ...numbers }, sharing, ...shown }: Omit<AdoptComparison, "basis">,
  columns: unknown,
  views: unknown,
) {
  const { access, ...share } = sharing;
  const strays = counts.flatMap(({ stray }) => stray ?? []);
  return createHash("sha256")
    .update(JSON.stringify({ shown, many, numbers, strays, share, access: access?.fingerprint, columns, views }))
    .digest("hex");
}
