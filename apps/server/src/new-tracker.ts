import {
  atLeast,
  currentLocale,
  dayString,
  t,
  type DatabaseProperty,
  type OptionColor,
  type PropertyConfig,
  type PropertyType,
  type StatusGroup,
  type ViewConfig,
  type ViewFilter,
  type ViewType,
} from "@nibloft/shared";
import type { KnownSection, LayoutHeader, PresentationDocument, PresentationLayout } from "@nibloft/shared/presentation";
import { holdsOne, type ColumnMeaning, type StatusCategory } from "@nibloft/shared/property-meanings";
import { PRODUCT_MANAGEMENT, TRACKER_MEANINGS, type TrackerPart } from "@nibloft/shared/trackers";
import type { NewTrackerAnswers, SetupStepName } from "@nibloft/shared/tracker-setup";
import { and, eq, isNull } from "drizzle-orm";
import { canShareProjects, setAccessColumn } from "./access-columns.js";
import { linkChildPage, writeInitialContent, type ProseMirrorNode } from "./collab.js";
import { createDatabaseProperty, createDatabaseView, updateDatabaseView } from "./database-mutations.js";
import { createDatabase, listProperties, listViews } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { itemKeys, pages } from "./db/schema.js";
import { HttpError } from "./http.js";
import { setStructure } from "./link-kinds.js";
import { NEW_TRACKER_TEXT, type NewTrackerText } from "./new-tracker-text.js";
import { insertPage, requireNewPageDestination } from "./page-creation.js";
import { getPageMeta, nextPosition } from "./pages.js";
import { accessColumnOf, getChain, getPageRole, isTrashed } from "./permissions.js";
import { savePresentation } from "./presentations.js";
import { projectAccess } from "./project-access.js";
import { setPropertyMeaning, setTaskColumns } from "./property-meanings.js";
import { isPublicWithSubpages } from "./public-views.js";
import { insertRow, insertRowTemplate, prepareRowEdit, writeRowEdit } from "./row-creation.js";
import { storedPresentation } from "./stored-presentation.js";
import type { SetupPlan, SetupStep, SetupWork } from "./tracker-setup.js";
import { createTracker, resolveTracker, setTrackerColumn } from "./trackers.js";

/**
 * A new tracker from nothing: its databases with columns, views, layouts and templates, the first project and an example. What
 * it makes is ordinary in every way: made through the same functions as by hand, and everything can be changed or deleted.
 */

export type Work = SetupWork<NewTrackerAnswers>;
type Part = Exclude<TrackerPart, "initiatives">;

/** The words of whoever started the setup. */
export const say = (key: keyof NewTrackerText, params: Record<string, string> = {}) =>
  NEW_TRACKER_TEXT[currentLocale()][key].replace(/\{(\w+)\}/g, (whole, name: string) => params[name] ?? whole);

// --- What there is, by the answers ------------------------------------------------------------------

interface Option {
  /** Its name, and its id within the column. */
  key: keyof NewTrackerText;
  color: OptionColor;
  group?: StatusGroup;
}
export interface Column {
  key: string;
  name: keyof NewTrackerText;
  type: Exclude<PropertyType, "title">;
  options?: Option[];
  /** A relation: to which database of the tracker. */
  to?: Part;
  meaning?: ColumnMeaning[];
  /** One entry only. What the meaning needs is set with it. */
  single?: boolean;
  config?: PropertyConfig;
}

const option = (key: Option["key"], color: OptionColor, group?: StatusGroup): Option => ({ key, color, group });
const PRIORITIES = [option("urgent", "red"), option("high", "orange"), option("medium", "yellow"), option("low", "gray")];
const TYPES: Record<NewTrackerAnswers["way"], Option[]> = {
  software: [option("task", "blue"), option("feature", "green"), option("bug", "red"), option("epic", "purple")],
  product: [option("feature", "green"), option("improvement", "blue"), option("bug", "red"), option("epic", "purple")],
  general: [option("task", "blue"), option("problem", "red"), option("goalType", "purple")],
};
const STATUSES: Record<NewTrackerAnswers["way"], Option[]> = {
  software: [
    option("backlog", "gray", "backlog"),
    option("todo", "gray", "todo"),
    option("doing", "blue", "in_progress"),
    option("review", "purple", "in_progress"),
    option("done", "green", "done"),
    option("cancelled", "brown", "cancelled"),
  ],
  product: [
    option("backlog", "gray", "backlog"),
    option("todo", "gray", "todo"),
    option("doing", "blue", "in_progress"),
    option("review", "purple", "in_progress"),
    option("done", "green", "done"),
    option("cancelled", "brown", "cancelled"),
  ],
  general: [
    option("todo", "gray", "todo"),
    option("doing", "blue", "in_progress"),
    option("waiting", "orange", "in_progress"),
    option("done", "green", "done"),
    option("cancelled", "brown", "cancelled"),
  ],
};
/** The type that new items have, the one of something broken and the one that holds others. */
const KINDS = {
  software: { usual: "task", broken: "bug", whole: "epic" },
  product: { usual: "feature", broken: "bug", whole: "epic" },
  general: { usual: "task", broken: "problem", whole: "goalType" },
} as const satisfies Record<NewTrackerAnswers["way"], Record<string, keyof NewTrackerText>>;
const SIZES = ["XS", "S", "M", "L", "XL"] as const;

const hasBacklog = ({ way }: NewTrackerAnswers) => way !== "general";
/** Where something happens that not everybody sees: a question of software. */
const asksEnvironment = ({ way }: NewTrackerAnswers) => way !== "general";

export function columnsOf(part: Part, answers: NewTrackerAnswers): Column[] {
  const { way, estimate, sprints, releases } = answers;
  switch (part) {
    case "items":
      return [
        { key: "id", name: "id", type: "unique_id" },
        { key: "status", name: "status", type: "status", options: STATUSES[way], meaning: ["task.status"] },
        { key: "type", name: "type", type: "select", options: TYPES[way], meaning: ["tracker.type"] },
        { key: "priority", name: "priority", type: "select", options: PRIORITIES, meaning: ["tracker.priority"] },
        { key: "assignee", name: "assignee", type: "person", meaning: ["task.assignee"], single: true },
        { key: "project", name: "project", type: "relation", to: "projects", meaning: ["tracker.project"] },
        ...(sprints ? [{ key: "sprint", name: "sprint", type: "relation", to: "sprints", meaning: ["tracker.sprint"] } as const satisfies Column] : []),
        // Sizes aren't numbers, which is what an estimate counts with: they are an ordinary column, and nothing adds them up.
        ...(estimate === "sizes" ? [{ key: "estimate", name: "size", type: "select" } as const satisfies Column] : []),
        ...(estimate === "points" || estimate === "hours"
          ? [{ key: "estimate", name: estimate, type: "number", meaning: ["tracker.estimate"] } as const satisfies Column]
          : []),
        { key: "due", name: "due", type: "date", meaning: ["task.due"] },
        { key: "labels", name: "labels", type: "multi_select", meaning: ["tracker.labels"] },
        ...(releases
          ? [{ key: "release", name: "release", type: "relation", to: "releases", meaning: ["tracker.release"], single: true } as const satisfies Column]
          : []),
        ...(way === "software"
          ? [{ key: "reviewer", name: "reviewer", type: "person", meaning: ["tracker.reviewer"], single: true } as const satisfies Column]
          : []),
        { key: "reporter", name: "reporter", type: "created_by", meaning: ["tracker.reporter"] },
        ...(asksEnvironment(answers) ? [{ key: "environment", name: "environment", type: "text" } as const satisfies Column] : []),
      ];
    case "projects":
      return [
        { key: "key", name: "key", type: "text" },
        {
          key: "status",
          name: "status",
          type: "status",
          options: [
            option("planned", "gray", "todo"),
            option("doing", "blue", "in_progress"),
            option("onHold", "orange", "in_progress"),
            option("done", "green", "done"),
            option("cancelled", "brown", "cancelled"),
          ],
          meaning: ["tracker.project_status"],
        },
        { key: "lead", name: "lead", type: "person", meaning: ["tracker.lead"], single: true },
        { key: "target", name: "target", type: "date" },
      ];
    case "sprints":
      return [
        { key: "dates", name: "dates", type: "date", meaning: ["tracker.sprint_dates"] },
        { key: "goal", name: "goal", type: "text" },
      ];
    case "releases":
      return [
        { key: "date", name: "date", type: "date", meaning: ["tracker.target_date"] },
        {
          key: "status",
          name: "status",
          type: "status",
          options: [
            option("planned", "gray", "todo"),
            option("doing", "blue", "in_progress"),
            option("released", "green", "done"),
            option("cancelled", "brown", "cancelled"),
          ],
        },
        { key: "notes", name: "notes", type: "text" },
      ];
  }
}

/** The answers of a new tracker with these parts, for one that is made of databases that are there (adopt-tracker.ts). */
export const likeNew = (given: Pick<NewTrackerAnswers, "sprints" | "releases"> & Partial<NewTrackerAnswers>): NewTrackerAnswers => ({
  name: "",
  project: { name: "", key: "" },
  way: "software",
  estimate: "points",
  roadmap: false,
  parentId: null,
  ...given,
});
/** The types of work of a software team, by which those of an adopted database are found. */
export const usualTypes = TYPES.software.map(({ key }) => key);

/** Projects, sprints and releases before the items, which point to them. */
const partsOf = ({ sprints, releases }: NewTrackerAnswers): Part[] => [
  "projects",
  ...(sprints ? ["sprints" as const] : []),
  ...(releases ? ["releases" as const] : []),
  "items",
];
const ICONS: Record<Part, string> = { items: "✅", projects: "📁", sprints: "🏃", releases: "🚀" };

/** Ids of what is in the databases: `of("items", "status", "todo")` is an option. */
const idsOf = (work: Pick<Work, "id">) => {
  const database = (part: Part) => work.id(part);
  return Object.assign((part: Part, column: string, option?: string) => work.id([part, column, option].filter(Boolean).join(".")), { database });
};

// --- What an owner changed meanwhile -------------------------------------------------------------------

/** Neither in the trash nor gone. */
export const isThere = (db: DbLike, pageId: string) => {
  const chain = getChain(db, pageId);
  return chain.length > 0 && !isTrashed(chain);
};

/** A step can do without a column, but not without its databases: says which one is missing. */
function requireParts(tx: DbLike, { workspaceId, id }: Work, parts: readonly Part[]) {
  for (const part of parts) {
    const page = getPageMeta(tx, id(part));
    const here = page?.workspaceId === workspaceId;
    if (here && !page.locked && isThere(tx, page.id)) continue;
    // What it is called in another space is for those who can read it there.
    throw new HttpError(409, "tracker_setup_missing", t("trackerSetup.missing", { name: (here && page.title) || say(part) }));
  }
}

/**
 * What the columns of the setup still are. While it is stopped, an owner may delete one, give it another type or take an option
 * out: the steps that follow leave it out of what they make, and never put it back.
 */
export function whatIsLeft(db: DbLike, work: Pick<Work, "id" | "answers">) {
  const of = idsOf(work);
  const planned = new Map<string, Column>();
  const columns = new Map<string, DatabaseProperty>();
  for (const part of partsOf(work.answers)) {
    const there = listProperties(db, of.database(part));
    for (const column of columnsOf(part, work.answers)) {
      const id = of(part, column.key);
      planned.set(id, column);
      const found = there.find((property) => property.id === id);
      if (found?.type === column.type && (!column.to || found.config.databaseId === of.database(column.to))) columns.set(id, found);
    }
  }
  const has = (part: Part, column: string, option?: string) => {
    const found = columns.get(of(part, column));
    return !!found && (!option || !!found.config.options?.some(({ id }) => id === of(part, column, option)));
  };
  const named = ({ propertyId }: { propertyId: string }) => columns.has(propertyId);
  return {
    has,
    column: (part: Part, column: string) => columns.get(of(part, column)),
    /** Cells by the keys of their columns, an option by its key: those that can be filled. */
    cells: (part: Part, values: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(values).flatMap(([key, value]): [string, unknown][] => {
          const { options, to } = planned.get(of(part, key)) ?? {};
          if (!has(part, key, options && (value as string))) return [];
          if (options) return [[of(part, key), of(part, key, value as string)]];
          return [[of(part, key), to ? (value as string[]).filter((row) => isThere(db, row)) : value]];
        }),
      ),
    /** The settings of a view, without the filters and sorting that ask about something else. */
    fitting: ({ filters, sorts, relatedGroups, ...config }: ViewConfig): ViewConfig => ({
      ...config,
      ...(filters && { filters: filters.filter(named) }),
      ...(sorts && { sorts: sorts.filter(named) }),
      ...(relatedGroups && {
        relatedGroups: typeof relatedGroups === "object" ? { ...relatedGroups, filters: relatedGroups.filters.filter(named) } : relatedGroups,
      }),
    }),
  };
}

// --- The steps ----------------------------------------------------------------------------------------

/**
 * The page with the databases. A name that the space has already gets that of the tracker, so that two of them can be told apart.
 * With a roadmap, the releases are below that page: a public link reaches what is below its page, and nothing beside it.
 * Each has a view from the start, as every database: a setup that is given up here leaves nothing that can't be used.
 */
function makeDatabases(tx: DbLike, work: Work) {
  const { workspaceId, userId, answers, id } = work;
  const { name, parentId } = answers;
  requireNewPageDestination(tx, userId, { workspaceId, parentId });
  const root = id("page");
  insertPage(tx, root, userId, { workspaceId, parentId, title: name, icon: "🧭" });
  if (answers.roadmap) makeRoadmapPage(tx, work, root);
  const shown: Part[] = (["items", "projects", "sprints", "releases"] as const).filter((part) => partsOf(answers).includes(part));
  for (const part of shown) makeDatabase(tx, work, part, part === "releases" && answers.roadmap ? id("roadmap") : root);
  const links = shown.map((part) => (part === "releases" && answers.roadmap ? "roadmap" : part));
  writeInitialContent(tx, root, doc(p(say("overview")), ...links.map((name) => p(pageLink(id(name))))));
}

/** One database with its first view. `work.answers.name` tells it from one of the same name. */
export function makeDatabase(tx: DbLike, { workspaceId, userId, answers, id }: Work, part: Part, above: string | null) {
  const title = say(part);
  const taken = tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.kind, "database"), eq(pages.title, title), isNull(pages.deletedAt)))
    .limit(1)
    .get();
  createDatabase(tx, {
    workspaceId,
    parentId: above,
    userId,
    title: taken ? say("titled", { title, tracker: answers.name }) : title,
    position: nextPosition(tx, workspaceId, above),
    bare: { id: id(part), icon: ICONS[part], titleId: id(`${part}.title`), titleName: say("name") },
  });
  createDatabaseView(tx, userId, id(part), id(`view.${part}.all`), { name: say("all"), type: "table", config: {} });
}

export const noPlugins = () => undefined;
const makeColumns = (tx: DbLike, work: Work) => {
  for (const part of partsOf(work.answers)) addColumns(tx, work, part, columnsOf(part, work.answers));
};

/** `nameOf`: what each is to be called, if not as in a new tracker. */
export function addColumns(tx: DbLike, work: Work, part: Part, columns: readonly Column[], nameOf = ({ name }: Column) => say(name)) {
  const of = idsOf(work);
  for (const column of columns) {
    const { key, name, type, options, to, config } = column;
    const made = options?.map((option) => ({
      id: of(part, key, option.key),
      name: say(option.key),
      color: option.color,
      ...(option.group && { group: option.group }),
    }));
    const sizes = name === "size" ? SIZES.map((size) => ({ id: of(part, key, size), name: size, color: "gray" as const })) : undefined;
    createDatabaseProperty(
      tx,
      work.userId,
      of.database(part),
      of(part, key),
      { name: nameOf(column), type, config: { ...config, ...((made ?? sizes) && { options: made ?? sizes }), ...(to && { databaseId: of.database(to) }) } },
      noPlugins,
    );
  }
}

/** Makes them a tracker, and says what its columns mean: the items become a task list, too. What somebody has chosen already stays. */
function makeTracker(tx: DbLike, work: Work) {
  const { workspaceId, userId, answers, id } = work;
  const of = idsOf(work);
  const { has } = whatIsLeft(tx, work);
  const parts = partsOf(answers);
  const holder = (part: Part, meaning: ColumnMeaning) => listProperties(tx, of.database(part)).find(({ config }) => config.meaning?.includes(meaning))?.id;
  const tracker = createTracker(tx, workspaceId, Object.fromEntries(parts.map((part) => [part, of.database(part)])), id("tracker"));
  for (const part of parts)
    for (const { key, meaning, single } of columnsOf(part, answers)) {
      if (!has(part, key)) continue;
      if (single) setPropertyMeaning(tx, userId, of.database(part), of(part, key), { single });
      for (const name of meaning ?? [])
        if (TRACKER_MEANINGS[part].some((known) => known.meaning === name) && !holder(part, name))
          setTrackerColumn(tx, userId, resolveTracker(tx, tracker)!, { part, meaning: name, propertyId: of(part, key) });
    }
  const task = (key: "status" | "assignee" | "due") => holder("items", `task.${key}`) ?? (has("items", key) ? of("items", key) : null);
  const status = task("status");
  if (status) setTaskColumns(tx, userId, of.database("items"), { status, assignee: task("assignee"), due: task("due") });
}

const switchLinksOn = (tx: DbLike, { userId, id }: Work) =>
  setStructure(tx, userId, id("items"), { subItems: true, dependencies: true, duplicates: true, related: true });

/** Items are numbered by the key of their project: WEB-1. */
function numberByProject(tx: DbLike, work: Work) {
  const of = idsOf(work);
  const { has, column } = whatIsLeft(tx, work);
  if (!has("items", "id") || !has("items", "project") || !has("projects", "key") || column("items", "id")!.config.numberBy) return;
  setPropertyMeaning(tx, work.userId, of.database("items"), of("items", "id"), {
    numberBy: { relationPropertyId: of("items", "project"), keyPropertyId: of("projects", "key") },
  });
}

export function makeProject(tx: DbLike, work: Work) {
  const { name, key } = work.answers.project;
  insertRow(tx, {
    id: work.id("project"),
    databaseId: work.id("projects"),
    userId: work.userId,
    title: name,
    values: whatIsLeft(tx, work).cells("projects", { key, status: "doing", lead: [work.userId] }),
  });
}

/**
 * One template for each type, which decides the layout as well. The usual one is what "New" makes, in the first project, so that
 * it gets a key. Each is called like its type, and so is what is made from it until somebody names it: a template has no other name.
 * The one for projects gives a new project its first status, and says what its key is for.
 */
export function makeTemplates(tx: DbLike, work: Work, isWanted = (_part: Part) => true) {
  const { userId, answers, id } = work;
  const { usual } = KINDS[answers.way];
  const { has, cells } = whatIsLeft(tx, work);
  const list = (...titles: (keyof NewTrackerText)[]) => titles.flatMap((title) => [h(3, say(title)), p()]);
  const texts: Partial<Record<keyof NewTrackerText, ProseMirrorNode[]>> = {
    bug: [h(3, say("steps")), ol(""), ...list("actual", "expected")],
    feature: [...list("why", "what"), h(3, say("doneWhen")), tasks("")],
    improvement: [...list("why", "what"), h(3, say("doneWhen")), tasks("")],
    epic: [...list("outcome", "included", "excluded"), h(3, say("doneWhen")), tasks("")],
    problem: list("situation", "since"),
    goalType: [...list("outcome"), h(3, say("doneWhen")), tasks("")],
  };
  const make = (part: Part, key: keyof NewTrackerText, position: number, values: Record<string, unknown>, content?: ProseMirrorNode[]) => {
    const [database, template] = [id(part), id(`template.${key}`)];
    insertRowTemplate(tx, userId, database, { id: template, position });
    writeRowEdit(tx, userId, database, template, prepareRowEdit(tx, userId, database, template, { values: cells(part, values), title: say(key) }));
    if (content) writeInitialContent(tx, template, doc(...content));
  };
  const makeUsual = (part: Part, key: keyof NewTrackerText) =>
    tx
      .update(pages)
      .set({ defaultTemplateId: id(`template.${key}`) })
      .where(and(eq(pages.id, id(part)), isNull(pages.defaultTemplateId)))
      .run();
  if (isWanted("items"))
    TYPES[answers.way].forEach(({ key }, position) => {
      // A type that somebody took out needs no template.
      if (has("items", "type") && !has("items", "type", key)) return;
      make("items", key, position, { type: key, status: "todo", project: [id("project")] }, key === usual ? undefined : texts[key]);
      if (key === usual) makeUsual("items", key);
    });
  if (!isWanted("projects")) return;
  const hint = has("projects", "key") ? [{ type: "callout", attrs: { emoji: "🔑" }, content: [p(say("projectKey"))] }, p()] : undefined;
  make("projects", "project", 0, { status: "planned" }, hint);
  makeUsual("projects", "project");
}

// --- Views -------------------------------------------------------------------------------------------

/** The columns a view shows, in this order, and every other one hidden. Columns that this tracker doesn't have are left out. */
function showing(properties: readonly DatabaseProperty[], ids: readonly string[]): ViewConfig["columns"] {
  const there = ids.filter((id) => properties.some((property) => property.id === id));
  return [
    ...there.map((propertyId) => ({ propertyId })),
    ...properties.filter(({ id, type }) => type !== "title" && !there.includes(id)).map(({ id }) => ({ propertyId: id, hidden: true })),
  ];
}
const CLOSED: StatusCategory[] = ["done", "cancelled"];

export function makeViews(tx: DbLike, work: Work, isWanted = (_part: Part, _key: string) => true) {
  const { userId, answers } = work;
  const of = idsOf(work);
  const { has, fitting } = whatIsLeft(tx, work);
  const make = (part: Part, key: string, name: keyof NewTrackerText, type: ViewType, columns: string[], config: ViewConfig = {}) => {
    if (!isWanted(part, key)) return;
    const shown = showing(
      listProperties(tx, of.database(part)),
      columns.map((column) => of(part, column)),
    );
    createDatabaseView(tx, userId, of.database(part), work.id(`view.${part}.${key}`), {
      name: say(name),
      type,
      config: { ...fitting(config), columns: shown },
    });
  };
  /** The view that was there from the start, now after the others: as somebody has left it, if they have touched it. */
  const settlePlain = (part: Part, columns: string[], config: ViewConfig = {}) => {
    const views = listViews(tx, of.database(part));
    const plain = views.find(({ id }) => id === work.id(`view.${part}.all`));
    if (!plain || plain.name !== say("all") || plain.type !== "table" || Object.keys(plain.config).length) return;
    const shown = showing(
      listProperties(tx, of.database(part)),
      columns.map((column) => of(part, column)),
    );
    const position = views.at(-1)!.position + (views.length > 1 ? 1 : 0);
    updateDatabaseView(tx, userId, of.database(part), plain.id, { config: { ...fitting(config), columns: shown }, position });
  };
  const item = (column: string, option?: string) => of("items", column, option);
  const open: ViewFilter = { propertyId: item("status"), operator: "is_not", categories: CLOSED };
  const card = ["id", "type", "priority", "assignee", "estimate", "due"];
  const line = ["id", "status", "type", "priority", "assignee", "project", "sprint", "estimate", "due", "release"];

  const [status, assignee] = [has("items", "status"), has("items", "assignee")];
  if (status) make("items", "board", "board", "board", card, { groupBy: item("status") });
  if (hasBacklog(answers) && status)
    make(
      "items",
      "backlog",
      "backlog",
      "table",
      line.filter((column) => column !== "status" && column !== "sprint"),
      {
        filters: [{ propertyId: item("status"), operator: "is", categories: ["backlog"] }],
      },
    );
  if (has("items", "sprint")) {
    const dates = of("sprints", "dates");
    make("items", "sprints", "sprintPlanning", "board", ["id", "status", "type", "priority", "assignee", "estimate"], {
      groupBy: item("sprint"),
      // The sprints of long ago would push those that are planned off the screen.
      relatedGroups: {
        filterMode: "or",
        filters: [
          { propertyId: dates, operator: "on_or_after", value: "one_month_ago" },
          { propertyId: dates, operator: "is_empty", value: null },
        ],
      },
      filters: [open],
    });
  }
  if (assignee)
    make(
      "items",
      "mine",
      "mine",
      "table",
      line.filter((column) => column !== "assignee"),
      {
        filters: [{ propertyId: item("assignee"), operator: "contains", value: "me" }, open],
        filterMode: "and",
        sorts: [{ propertyId: item("due"), direction: "asc" }],
      },
    );
  if (!hasBacklog(answers) && has("items", "due")) make("items", "calendar", "calendar", "calendar", ["status", "assignee"], { dateProperty: item("due") });
  if (has("items", "release") && answers.way === "product")
    make("items", "release", "byRelease", "board", ["id", "status", "type", "priority", "assignee", "estimate"], {
      groupBy: item("release"),
      relatedGroups: "all",
      filters: [open],
    });
  if (has("items", "project"))
    make(
      "items",
      "project",
      "byProject",
      "table",
      line.filter((column) => column !== "project"),
      { groupBy: item("project"), filters: [open] },
    );
  settlePlain("items", [...line, "labels", "reporter"]);

  // The key first: items are numbered with it.
  settlePlain("projects", ["key", "status", "lead", "target"]);
  if (has("projects", "status")) make("projects", "board", "board", "board", ["key", "lead", "target"], { groupBy: of("projects", "status") });
  if (answers.sprints) settlePlain("sprints", ["dates", "goal"], { sorts: [{ propertyId: of("sprints", "dates"), direction: "desc" }] });
  if (answers.releases) {
    const columns = ["date", "status", "notes"];
    if (has("releases", "status")) for (const [key, name, config] of releaseViews(work)) make("releases", key, name, "table", columns, config);
    // With those that were cancelled, which no other view has.
    settlePlain("releases", columns, { sorts: [{ propertyId: of("releases", "date"), direction: "desc" }] });
  }
}

/** What is planned, the next first, and what was released, the latest first: for the releases themselves and for the roadmap. */
function releaseViews(work: Work): [key: string, name: keyof NewTrackerText, config: ViewConfig][] {
  const of = idsOf(work);
  const [status, date] = [of("releases", "status"), of("releases", "date")];
  return [
    [
      "planned",
      "roadmapPlanned",
      { filters: [{ propertyId: status, operator: "is_not", categories: CLOSED }], sorts: [{ propertyId: date, direction: "asc" }] },
    ],
    [
      "released",
      "roadmapReleased",
      { filters: [{ propertyId: status, operator: "is", categories: ["done"] }], sorts: [{ propertyId: date, direction: "desc" }] },
    ],
  ];
}

// --- The pages of the rows ---------------------------------------------------------------------------

const section = (kind: "text" | "links" | "files" | "backlinks" | "activity"): KnownSection => ({ id: kind, kind, title: "", folded: false });
/** How much is done of a project, a sprint or a release: drawn by the feature, and only while it is on. */
const progress = (): KnownSection => ({
  id: "progress",
  kind: "plugin",
  title: "",
  folded: false,
  pluginId: PRODUCT_MANAGEMENT,
  name: "progress",
  fallback: say("progressOff"),
});

export function makeLayouts(tx: DbLike, work: Work, isWanted = (_part: Part) => true) {
  const { userId, answers } = work;
  const { broken, whole } = KINDS[answers.way];
  const of = idsOf(work);
  const { has, fitting } = whatIsLeft(tx, work);
  const known = (part: Part, columns: string[]) => columns.filter((column) => has(part, column)).map((column) => of(part, column));
  const details = (part: Part, always: string[], filled: string[] = []): KnownSection => ({
    id: "properties",
    kind: "properties",
    title: say("details"),
    folded: false,
    items: [
      ...known(part, always).map((propertyId) => ({ propertyId, show: "always" as const })),
      ...known(part, filled).map((propertyId) => ({ propertyId, show: "filled" as const })),
    ],
  });
  const header = (part: Part, ...pinned: string[]): LayoutHeader => ({ icon: "beside", cover: true, pinned: known(part, pinned) });
  const layout = (id: string, name: string, head: LayoutHeader, main: KnownSection[], side: KnownSection[]): PresentationLayout => ({
    id,
    name,
    header: head,
    tabs: [{ id: "page", name: "", main, side }],
  });
  /** Not where somebody has arranged the pages meanwhile: theirs stay. */
  const save = (part: Part, arrange: () => { layouts: PresentationLayout[]; properties?: PresentationDocument["properties"] }) => {
    if (!isWanted(part) || storedPresentation(tx, of.database(part)).version) return;
    savePresentation(tx, userId, of.database(part), { baseVersion: 0, document: { format: 1, properties: {}, ...arrange() } });
  };

  const isType = (type: keyof NewTrackerText) => ({ propertyId: of("items", "type"), isAnyOf: [of("items", "type", type)] });
  const nameOf = (type: keyof NewTrackerText) => say(type);
  const head = header("items", "status", "assignee", "priority", "sprint");
  // What the header shows isn't said twice.
  const side = (without: string[] = []) => [
    details(
      "items",
      ["type", "project", "estimate", "due", "labels", "release"].filter((column) => !without.includes(column)),
      ["reviewer", "reporter"],
    ),
  ];
  const aboutBug: KnownSection[] = has("items", "environment")
    ? [
        {
          id: "bug",
          kind: "properties",
          title: say("bugDetails"),
          folded: false,
          items: known("items", ["environment"]).map((propertyId) => ({ propertyId, show: "always" as const })),
        },
      ]
    : [];
  save("items", () => ({
    layouts: [
      // Something broken: where it happens, then the text and right after it the pictures of it.
      ...(has("items", "type", broken)
        ? [
            {
              ...layout("broken", nameOf(broken), head, [...aboutBug, section("text"), section("files"), section("links"), section("activity")], side()),
              when: isType(broken),
            },
          ]
        : []),
      // What holds others is about these: its sub-items come first.
      ...(has("items", "type", whole)
        ? [
            {
              ...layout("whole", nameOf(whole), head, [section("links"), section("text"), section("files"), section("activity")], side(["estimate"])),
              when: isType(whole),
            },
          ]
        : []),
      layout("usual", "", head, [section("text"), section("links"), section("files"), section("activity")], side()),
    ],
    properties: has("items", "environment") && has("items", "type", broken) ? { [of("items", "environment")]: isType(broken) } : {},
  }));

  /** On the page of a project, a sprint or a release: the items that point to it. */
  const itemsOf = (part: Part, column: "project" | "sprint" | "release", config: ViewConfig): KnownSection[] => {
    if (!has("items", column)) return [];
    const [items, id] = [of.database("items"), work.id(`section.${part}`)];
    const viewId = work.id(`section.${part}.view`);
    const columns = ["id", "status", "priority", "assignee", "estimate", "due", ...(column === "project" ? ["sprint"] : ["project"])];
    createDatabaseView(tx, userId, items, viewId, {
      name: say("items"),
      type: "table",
      owner: { pageId: of.database(part), blockId: id },
      config: { ...fitting(config), columns: showing(listProperties(tx, items), known("items", columns)) },
    });
    return [{ id, kind: "view", title: say("items"), folded: false, databaseId: items, viewId, within: of("items", column) }];
  };
  const byStatus: ViewConfig = has("items", "status") ? { groupBy: of("items", "status") } : {};
  const open: ViewFilter = { propertyId: of("items", "status"), operator: "is_not", categories: CLOSED };
  /** What is to be done first, what is written about it below. */
  const over = (part: Part, column: "project" | "sprint" | "release", pinned: string[], others: string[], config: ViewConfig) =>
    save(part, () => ({
      layouts: [
        layout(
          "usual",
          "",
          header(part, ...pinned),
          [...itemsOf(part, column, config), section("text"), section("activity")],
          [progress(), details(part, others)],
        ),
      ],
    }));
  over("projects", "project", ["key", "status", "lead", "target"], [], { filters: [open] });
  if (answers.sprints) over("sprints", "sprint", ["dates", "goal"], [], byStatus);
  if (answers.releases) over("releases", "release", ["status", "date"], ["notes"], byStatus);
}

// --- The example and the roadmap ----------------------------------------------------------------------

/** A sprint that runs, a release to work towards, and the first item, which says how to go on. It is given to the person, as their own first task. */
function makeExamples(tx: DbLike, work: Work) {
  const { userId, answers, id } = work;
  const { cells } = whatIsLeft(tx, work);
  const [today, end] = [new Date(), new Date()];
  end.setDate(today.getDate() + 13);
  const row = (part: Part, key: string, title: string, values: Record<string, unknown>) =>
    insertRow(tx, { id: id(key), databaseId: id(part), userId, title, values: cells(part, values) });
  if (answers.sprints) row("sprints", "sprint", say("firstSprint"), { dates: { start: dayString(today), end: dayString(end) } });
  if (answers.releases) row("releases", "release", say("firstRelease"), { status: "planned" });
  row("items", "item", say("firstItem"), {
    status: "todo",
    type: KINDS[answers.way].usual,
    priority: "medium",
    assignee: [userId],
    project: [id("project")],
    ...(answers.sprints && { sprint: [id("sprint")] }),
    ...(answers.releases && { release: [id("release")] }),
  });
  const key = tx
    .select({ key: itemKeys.key })
    .from(itemKeys)
    .where(and(eq(itemKeys.pageId, id("item")), eq(itemKeys.current, true)))
    .get()?.key;
  writeInitialContent(tx, id("item"), doc(...(key ? [p(say("firstItemText", { key }))] : []), tasks(...say("firstItemSteps").split("|"))));
}

/**
 * A page for people outside: releases that are planned, and those that are out. Ready to be published, which only a person does.
 * Its text is there from the start, so that nothing is written over what somebody adds to it; its views come later.
 */
function makeRoadmapPage(tx: DbLike, { workspaceId, userId, id }: Work, parentId: string) {
  insertPage(tx, id("roadmap"), userId, { workspaceId, parentId, title: say("roadmap"), icon: "🗺️" });
  const look = { linked: true, hideViews: true, hideTools: true, hideTitle: true };
  const block = (key: string) => ({ type: "databaseBlock", attrs: { pageId: id("releases"), linkId: id(`roadmap.${key}`), ...look } });
  // Below a page that is public with all its subpages, this one is, too, and the work with it.
  const shown = isPublicWithSubpages(tx, parentId);
  const lines = shown ? (["publicIntro", "publicAll", "publicRemove"] as const) : (["roadmapIntro", "roadmapPublic", "roadmapRemove"] as const);
  const about = { type: "callout", attrs: { emoji: shown ? "🌐" : "🔒" }, content: lines.map((line) => p(say(line))) };
  writeInitialContent(tx, id("roadmap"), doc(about, h(2, say("roadmapPlanned")), block("planned"), h(2, say("roadmapReleased")), block("released")));
}

/** As lists, each under its heading: a line has room for all there is to say of a release. */
function fillRoadmap(tx: DbLike, work: Work) {
  const { userId, id } = work;
  if (!isThere(tx, id("roadmap"))) return;
  const of = idsOf(work);
  const releases = of.database("releases");
  const { fitting } = whatIsLeft(tx, work);
  const columns = showing(
    listProperties(tx, releases),
    ["date", "status", "notes"].map((column) => of("releases", column)),
  );
  for (const [key, name, config] of releaseViews(work))
    createDatabaseView(tx, userId, releases, id(`roadmap.${key}.view`), {
      name: say(name),
      type: "list",
      owner: { pageId: id("roadmap"), blockId: id(`roadmap.${key}`) },
      config: { ...fitting(config), columns },
    });
}

// --- Texts -------------------------------------------------------------------------------------------

const doc = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
const p = (content?: string | ProseMirrorNode): ProseMirrorNode => ({
  type: "paragraph",
  ...(content && { content: [typeof content === "string" ? { type: "text", text: content } : content] }),
});
const h = (level: number, text: string): ProseMirrorNode => ({ type: "heading", attrs: { level }, content: [{ type: "text", text }] });
const ol = (...items: string[]): ProseMirrorNode => ({ type: "orderedList", content: items.map((text) => ({ type: "listItem", content: [p(text)] })) });
const tasks = (...items: string[]): ProseMirrorNode => ({
  type: "taskList",
  content: items.map((text) => ({ type: "taskItem", attrs: { checked: false }, content: [p(text)] })),
});
const pageLink = (pageId: string): ProseMirrorNode => ({ type: "pageLink", attrs: { pageId } });

// --- The plan ----------------------------------------------------------------------------------------

/**
 * A line in the text of the page above, as for any other new page. The setup may have waited since it was made: nothing is
 * written where the tracker isn't any more, or where whoever continues may not write.
 */
async function linkPages({ app, userId, answers: { parentId }, id }: Work) {
  if (!parentId || getPageMeta(app.db, id("page"))?.parentId !== parentId) return;
  if (atLeast(getPageRole(app.db, userId, parentId), "editor")) await linkChildPage(app.collab, app.db, parentId, id("page"));
}

/** One after the databases needs them all, unless it says which. */
const write = (
  name: SetupStepName,
  write: (tx: DbLike, work: Work) => void,
  needed: (answers: NewTrackerAnswers) => Part[] = partsOf,
): SetupStep<NewTrackerAnswers> => ({
  name,
  write: (tx, work) => {
    requireParts(tx, work, needed(work.answers));
    write(tx, work);
  },
});

/** Who would get items by that: nobody in a tracker that was made just now, but perhaps in one that is offered it later. */
function accessOf(db: DbLike, { answers, id, userId }: Pick<Work, "answers" | "id" | "userId">) {
  const project = whatIsLeft(db, { answers, id }).column("items", "project");
  return project && holdsOne(project) && project.config.databaseId
    ? projectAccess(db, userId, id("items"), { id: project.id, databaseId: project.config.databaseId })
    : undefined;
}

/** Lets access follow the project of an item, unless somebody chose another column for that. */
function shareProjects(tx: DbLike, { userId, id }: Work) {
  if (!accessColumnOf(tx, id("items"))) setAccessColumn(tx, userId, id("items"), id("items.project"));
}

export const newTracker: SetupPlan<NewTrackerAnswers> = {
  name: ({ name }) => name,
  check: (tx, { userId, workspaceId, answers: { parentId } }) => requireNewPageDestination(tx, userId, { workspaceId, parentId }),
  steps: ({ roadmap }) => [
    write("databases", makeDatabases, () => []),
    write("columns", makeColumns),
    write("tracker", makeTracker),
    write("links", switchLinksOn),
    write("numbers", numberByProject),
    write("project", makeProject),
    write("templates", makeTemplates),
    write("views", makeViews),
    write("layouts", makeLayouts),
    write("examples", makeExamples),
    ...(roadmap ? [write("roadmap", fillRoadmap, () => ["releases"])] : []),
    { name: "place", run: linkPages },
    // Last, and only where the server can: a project can then be shared without the rest, and its page shows its items already.
    {
      ...write("sharing", shareProjects, () => ["items", "projects"]),
      possible: (db, work) => {
        const project = canShareProjects() ? whatIsLeft(db, work).column("items", "project") : undefined;
        return !!project && holdsOne(project);
      },
      // Where somebody has a project already, never without the list of them.
      agreed: (db, work, seen) => {
        if (accessColumnOf(db, work.id("items"))) return true;
        const access = accessOf(db, work);
        return !access?.projects.length || access.fingerprint === seen;
      },
    },
  ],
  access: accessOf,
  opens: ({ id }) => id("items"),
};
