import { t, type DatabaseProperty } from "@nibloft/shared";
import { canAdoptLink, columnsOfKind, kindOfRole, LINK_KINDS, type LinkKind } from "@nibloft/shared/link-kinds";
import { COLUMN_MEANINGS, holdsOne, type StatusCategory } from "@nibloft/shared/property-meanings";
import type { SetupStepName } from "@nibloft/shared/tracker-setup";
import {
  ADOPT_PARTS,
  COMPARISON_CHANGED,
  FIRST_PROJECT,
  NEW_COLUMN,
  NO_COLUMN,
  readLinkChoice,
  type AdoptInput,
  type AdoptPart,
} from "@nibloft/shared/tracker-adopt";
import { TRACKER_MEANINGS } from "@nibloft/shared/trackers";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { canShareProjects, setAccessColumn } from "./access-columns.js";
import {
  addingOnly,
  columnKey,
  compare,
  freeName,
  itemsNamed,
  meaningsOf,
  placeForProjects,
  plannedColumns,
  projectIn,
  rowsOf,
  type AdoptMeaning,
} from "./adopt-comparison.js";
import { optionFor } from "./adopt-names.js";
import { planNumbers, prefixesElsewhere } from "./adopt-numbers.js";
import { createDatabaseProperty, updateDatabaseProperty } from "./database-mutations.js";
import { columnAsSent, listProperties, listsOfOwnedRows, syncTwinsOfNewRows } from "./databases.js";
import type { Db, DbLike } from "./db/index.js";
import { pages, trackerDatabases, trackers } from "./db/schema.js";
import { HttpError } from "./http.js";
import { nextNumber, projectKey, raiseCounter } from "./item-keys.js";
import { setStructure } from "./link-kinds.js";
import {
  addColumns,
  isThere,
  likeNew,
  makeDatabase,
  makeLayouts,
  makeProject,
  makeTemplates,
  makeViews,
  noPlugins,
  say,
  usualTypes,
  whatIsLeft,
  type Column,
  type Work as NewWork,
} from "./new-tracker.js";
import { reserveFormerTexts } from "./numbering.js";
import { getPageMeta } from "./pages.js";
import { accessColumnOf, requirePageRole } from "./permissions.js";
import { projectAccess } from "./project-access.js";
import { setPropertyMeaning, setTaskColumns } from "./property-meanings.js";
import { recordChanges } from "./row-changes.js";
import { prepareRowEdit, writeRowEdit } from "./row-creation.js";
import type { SetupPlan, SetupStep, SetupWork } from "./tracker-setup.js";
import { createTracker, resolveTracker, setTrackerColumn } from "./trackers.js";
import { claimKeys } from "./wished-keys.js";

/**
 * A tracker of databases that are there (docs/TRACKER_CONTRACTS.md, "Using existing databases"). It adds what is missing and says
 * what the columns mean. Nothing that is there is renamed, deleted or given another value; the steps that could touch a cell make sure
 * of that themselves (`addingOnly`). What is made new is made as in a new tracker (new-tracker.ts).
 */

/** What was agreed to, and how things were then: what somebody has changed since isn't changed back. */
interface Answers extends AdoptInput {
  name: string;
  /** By "database.meaning": the column that had the meaning. */
  held: Record<string, string>;
  /** By column and option: its category, null for none. */
  categories: Record<string, Record<string, string | null>>;
  /** "no": they saw the list of people and said no. "later": this server can't yet. */
  sharing: "yes" | "no" | "later";
  /** Items that had no project and were locked when the others got one. */
  locked?: string[];
}
type Work = SetupWork<Answers>;

const partsOf = ({ databases }: Pick<Answers, "databases">) => ADOPT_PARTS.filter((part) => part === "projects" || databases[part]);
const databaseOf = ({ answers, id }: Pick<Work, "answers" | "id">, part: AdoptPart) => answers.databases[part] ?? id(part);
const isColumn = (choice: string | undefined): choice is string => !!choice && choice !== NEW_COLUMN && choice !== NO_COLUMN;
/** The id of the column of a meaning, one that is there or one that is added; none if they want none. */
function columnId({ answers, id }: Pick<Work, "answers" | "id">, part: AdoptPart, meaning: AdoptMeaning): string | undefined {
  const choice = answers.columns?.[part]?.[meaning];
  return choice === NEW_COLUMN ? id(`${part}.${columnKey(meaning)}`) : isColumn(choice) ? choice : undefined;
}

/** Whether a column still has a type that can have the meaning. */
const fits = (meaning: AdoptMeaning, { type }: DatabaseProperty) => (COLUMN_MEANINGS[meaning].types as readonly string[]).includes(type);

/**
 * The databases, as they have to be for any step: there, in this space, unlocked and theirs to change, and in no other tracker. Somebody
 * may have made one of them since this setup stopped: it would add everything a second time.
 */
function requireDatabases(tx: DbLike, work: Work, parts = partsOf(work.answers)) {
  for (const part of parts) {
    const page = getPageMeta(tx, databaseOf(work, part));
    const here = page?.workspaceId === work.workspaceId;
    if (!here || page.locked || !isThere(tx, page.id))
      throw new HttpError(409, "tracker_setup_missing", t("trackerSetup.missing", { name: (here && page.title) || say(part) }));
    requirePageRole(tx, work.userId, page.id, "editor");
    const other = tx
      .select({ id: trackers.id })
      .from(trackerDatabases)
      .innerJoin(trackers, eq(trackers.id, trackerDatabases.trackerId))
      .where(and(eq(trackerDatabases.databaseId, page.id), eq(trackers.workspaceId, work.workspaceId), ne(trackers.id, work.id("tracker"))))
      .get();
    if (other) throw new HttpError(409, "tracker_setup_replaced", t("adopt.replaced", { name: page.title || say(part) }));
  }
}

/**
 * The same work as that of a new tracker, whose steps find everything by the name it has there ("items.status.todo"): for what was
 * there already, the name stands for its id.
 */
function asNew(db: DbLike, work: Work): NewWork {
  const { answers, id } = work;
  const { databases } = answers;
  const there = new Map<string, string>();
  const columns = Object.fromEntries(partsOf(answers).map((part) => [part, listProperties(db, databaseOf(work, part))])) as Partial<
    Record<AdoptPart, DatabaseProperty[]>
  >;
  for (const part of partsOf(answers)) {
    there.set(part, databaseOf(work, part));
    for (const meaning of meaningsOf(part, databases)) {
      const choice = answers.columns?.[part]?.[meaning];
      if (!isColumn(choice)) continue;
      const name = `${part}.${columnKey(meaning)}`;
      there.set(name, choice);
      const options = columns[part]!.find((column) => column.id === choice)?.config.options ?? [];
      const use = (key: string, option: { id: string } | undefined) => option && there.set(`${name}.${key}`, option.id);
      if (meaning === "tracker.type") for (const key of usualTypes) use(key, optionFor(options, key));
      const first = (category: StatusCategory) => options.find(({ group }) => group === category);
      if (meaning === "task.status") use("todo", first("todo") ?? first("backlog"));
      if (meaning === "tracker.project_status") {
        use("planned", first("todo"));
        use("doing", first("in_progress"));
      }
    }
  }
  const idColumn = columns.items!.find(({ type }) => type === "unique_id");
  if (idColumn) there.set("items.id", idColumn.id);
  if (databases.projects && answers.defaultProject) there.set("project", answers.defaultProject);
  return {
    ...work,
    id: (name) => there.get(name) ?? id(name),
    answers: likeNew({
      name: answers.name,
      sprints: !!databases.sprints,
      releases: !!databases.releases,
      ...(answers.project && { project: answers.project }),
    }),
  };
}

// --- The steps ---

/** A database of projects, where they have none: beside the work items. */
function makeProjects(tx: DbLike, work: Work) {
  makeDatabase(tx, asNew(tx, work), "projects", placeForProjects(tx, work.answers.databases.items));
}

function completeColumns(tx: DbLike, work: Work) {
  const { userId, answers, id } = work;
  const { databases, columns, numbers } = answers;
  const asked = asNew(tx, work);
  for (const part of partsOf(answers)) {
    const wanted = new Set(
      meaningsOf(part, databases)
        .filter((meaning) => columns?.[part]?.[meaning] === NEW_COLUMN && (meaning !== "number.key" || numbers?.on || !databases.projects))
        .map((meaning): string => columnKey(meaning)),
    );
    const planned = plannedColumns(part, databases).filter(({ key }) => wanted.has(key));
    // One after the other: each gets a name that no column has by then.
    for (const column of planned) addColumns(tx, asked, part, [column], ({ name }: Column) => freeName(say(name), listProperties(tx, databaseOf(work, part))));
  }
  for (const [part, meaning] of [
    ["items", "task.status"],
    ["projects", "tracker.project_status"],
  ] as const) {
    const choice = columns?.[part]?.[meaning];
    const column = isColumn(choice) ? columnAsSent(tx, userId, databaseOf(work, part), choice) : undefined;
    if (column?.type !== "status") continue;
    const before = column.config.options ?? [];
    const options = before.map((option) => {
      const category = answers.statuses?.[column.id]?.[option.id];
      const untouched = (option.group ?? null) === (answers.categories[column.id]?.[option.id] ?? null);
      return category && untouched && option.group !== category ? { ...option, group: category } : option;
    });
    const has = (category: StatusCategory) => options.some(({ group }) => (group ?? "todo") === category);
    const names = { backlog: "backlog", todo: "todo", in_progress: "doing", done: "done", cancelled: "cancelled" } as const;
    const colors = { backlog: "gray", todo: "gray", in_progress: "blue", done: "green", cancelled: "brown" } as const;
    for (const category of part === "items" ? (answers.options ?? []) : [])
      if (!has(category))
        options.push({ id: id(`items.status.${names[category]}`), name: freeName(say(names[category]), options), color: colors[category], group: category });
    if (JSON.stringify(options) !== JSON.stringify(before))
      updateDatabaseProperty(tx, userId, databaseOf(work, part), column.id, { config: { ...column.config, options } });
  }
}

/** Makes them a tracker and a task list. What somebody has said of a column since stays. */
function makeTracker(tx: DbLike, work: Work) {
  const { workspaceId, userId, answers, id } = work;
  const { databases, held } = answers;
  const tracker = createTracker(tx, workspaceId, Object.fromEntries(partsOf(answers).map((part) => [part, databaseOf(work, part)])), id("tracker"));
  /** The column to have a meaning: the one that was chosen, unless it is gone or another one got the meaning since. */
  const chosen = (part: AdoptPart, meaning: AdoptMeaning): string | null => {
    const columns = listProperties(tx, databaseOf(work, part));
    const holder = columns.find(({ config }) => config.meaning?.includes(meaning))?.id;
    if (holder && holder !== held[`${part}.${meaning}`]) return holder;
    const wanted = columnId(work, part, meaning);
    const type = plannedColumns(part, databases).find(({ key }) => key === columnKey(meaning))!.type;
    const column = columns.find((column) => column.id === wanted);
    return column && (isColumn(answers.columns?.[part]?.[meaning]) || column.type === type) ? column.id : null;
  };
  for (const part of partsOf(answers))
    for (const meaning of meaningsOf(part, databases)) {
      if (!TRACKER_MEANINGS[part].some((known) => known.meaning === meaning)) continue;
      const found = resolveTracker(tx, tracker)!;
      const propertyId = chosen(part, meaning);
      const column = found.parts[part]?.properties.find((one) => one.id === propertyId);
      // Of another type by now, it can't be used. The settings of the tracker say what is missing.
      if (column && !fits(meaning, column)) continue;
      setTrackerColumn(tx, userId, found, { part, meaning, propertyId });
    }
  const status = chosen("items", "task.status");
  const columns = new Map(listProperties(tx, databases.items).map((column) => [column.id, column.type]));
  const task = (meaning: "task.assignee" | "task.due", type: string) => {
    const column = chosen("items", meaning);
    return column && columns.get(column) === type ? column : null;
  };
  if (status && columns.get(status) === "status")
    setTaskColumns(tx, userId, databases.items, { status, assignee: task("task.assignee", "person"), due: task("task.due", "date") });
}

function addLinks(tx: DbLike, work: Work) {
  const { userId, answers } = work;
  const items = answers.databases.items;
  for (const kind of Object.keys(LINK_KINDS) as LinkKind[]) {
    const choice = answers.links?.[kind] ?? NO_COLUMN;
    if (choice === NEW_COLUMN) setStructure(tx, userId, items, { [kind]: true });
    const adopt = readLinkChoice(choice);
    if (!adopt) continue;
    const columns = listProperties(tx, items);
    const column = columns.find(({ id }) => id === adopt.propertyId);
    if (column && canAdoptLink(items, columns, column) && !columnsOfKind(columns, kindOfRole(adopt.role)).length) setStructure(tx, userId, items, { adopt });
  }
}

/** The column and the project for the items without one, as long as they can go there. */
function placeForItems(tx: DbLike, work: Pick<Work, "answers" | "id">) {
  const asked = asNew(tx, work as Work);
  const column = whatIsLeft(tx, asked).column("items", "project");
  const project = asked.id("project");
  if (!column || !isThere(tx, project) || getPageMeta(tx, project)?.parentId !== databaseOf(work, "projects")) return undefined;
  // A project that holds one item can't take them all.
  return listsOfOwnedRows(tx, [column]).length ? undefined : { column, project };
}
/** Items without a project: of a setup that has left some, only these. Others were added since, and are nobody's business here. */
const itemsWithout = (tx: DbLike, { answers }: Pick<Work, "answers">, column: string) =>
  tx
    .select({ id: pages.id, title: pages.title, locked: pages.locked })
    .from(pages)
    .where(
      and(
        eq(pages.parentId, answers.databases.items),
        eq(pages.kind, "row"),
        eq(pages.template, false),
        isNull(pages.deletedAt),
        sql`coalesce(json_array_length(${pages.props}, ${`$."${column}"`}), 0) = 0`,
        answers.locked && sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(answers.locked)}))`,
      ),
    )
    .orderBy(pages.createdAt, pages.position, pages.id)
    .all();
/** Those that were locked and still have no project. */
function leftItems(db: DbLike, work: Pick<Work, "answers" | "id">) {
  const column = work.answers.locked && placeForItems(db, work)?.column;
  return column ? itemsWithout(db, work, column.id) : [];
}

/** How many items at once: others have their turn in between. */
const PORTION = 50;

/**
 * Puts the items without a project into the one that was chosen. Each portion asks again, and takes those that are still without. The
 * list of items that the project may have is written once for each portion: for each item, that takes half a minute for 2,000.
 *
 * Locked items are left: nobody changes those. The setup remembers them and offers the rest once they are unlocked.
 */
async function assignProject(work: Work): Promise<Answers | void> {
  const { app, userId, answers, ask, change } = work;
  const { items } = answers.databases;
  const tried = new Set<string>();
  let locked: string[] = [];
  for (;;) {
    const done = app.db.transaction(
      (tx) => {
        ask(tx);
        requireDatabases(tx, work);
        const place = placeForItems(tx, work);
        if (!place) return 0;
        const { column, project } = place;
        const without = itemsWithout(tx, work, column.id);
        locked = without.flatMap(({ id, locked }) => (locked ? [id] : []));
        const rows = without.filter(({ id, locked }) => !locked && !tried.has(id)).slice(0, PORTION);
        const props = { [column.id]: [project] };
        const write = () => {
          for (const { id } of rows) writeRowEdit(tx, userId, items, id, prepareRowEdit(tx, userId, items, id, { values: props }), { together: column.id });
          syncTwinsOfNewRows(
            tx,
            items,
            [column],
            rows.map(({ id }) => ({ id, props })),
          );
        };
        recordChanges(tx, change(), write, { quiet: true });
        for (const { id } of rows) tried.add(id);
        return rows.length;
      },
      { behavior: "immediate" },
    );
    if (done < PORTION) return locked.length ? { ...answers, locked } : undefined;
    await new Promise((next) => setImmediate(next));
  }
}

/** Keys for the projects without one, then for their items, with the numbers they keep. */
function numberItems(tx: DbLike, work: Work, renumbered: Map<string, string>) {
  const { userId, answers, id } = work;
  const { items } = answers.databases;
  const projects = databaseOf(work, "projects");
  const left = whatIsLeft(tx, asNew(tx, work));
  const [relation, key] = [left.column("items", "project"), left.column("projects", "key")];
  const present = listProperties(tx, items).find(({ type }) => type === "unique_id");
  if (!relation || !holdsOne(relation) || !key || present?.config.numberBy) return;
  const rows = new Map(rowsOf(tx, projects).map((row) => [row.id, row]));
  for (const [projectId, text] of Object.entries(answers.keys ?? {})) {
    const row = rows.get(projectId);
    if (!text || !row || row.trashed || row.locked || row.cells[key.id]) continue;
    writeRowEdit(tx, userId, projects, projectId, prepareRowEdit(tx, userId, projects, projectId, { values: { [key.id]: text } }));
  }
  const column = present?.id ?? id("items.id");
  if (!present)
    createDatabaseProperty(tx, userId, items, column, { name: freeName(say("id"), listProperties(tx, items)), type: "unique_id", config: {} }, noPlugins, {
      number: false,
    });
  const counting = rowsOf(tx, projects).flatMap(({ id, title, cells, trashed }) => {
    const own = projectKey(cells[key.id]);
    return own ? [{ id, title, key: own, trashed }] : [];
  });
  const locked = new Set(answers.locked);
  const waitingFor = answers.defaultProject ? asNew(tx, work).id("project") : undefined;
  setPropertyMeaning(tx, userId, items, column, { numberBy: { relationPropertyId: relation.id, keyPropertyId: key.id } }, (tx) => {
    const projectOf = ({ cells }: { cells: Parameters<typeof projectIn>[0] }) => projectIn(cells, relation.id);
    const { kept, former, refused } = planNumbers(tx, {
      ...{ rows: rowsOf(tx, items), databaseId: items, from: answers.numbers?.from ?? null, projects: counting, projectOf },
      ...(present && { column: present }),
      waitsFor: (row) => (locked.has(row.id) && !projectOf(row) ? waitingFor : undefined),
      leaveOut: new Set(answers.numbers?.leaveOut?.map((project) => (project === FIRST_PROJECT ? id("project") : project))),
      elsewhere: prefixesElsewhere(tx, work.workspaceId, column),
    });
    // Where each project goes on is settled first: the old IDs that are reserved next don't count.
    for (const { key } of counting) raiseCounter(tx, column, nextNumber(tx, items, column, key).next, key);
    // Before any item gets a new one, also where a project has the prefix of the column as its key: what people wrote down never names
    // another item.
    if (present) reserveFormerTexts(tx, present, false);
    claimKeys(tx, column, kept, former);
    if (present) for (const row of [...refused.map(({ id }) => id), ...former.map(({ pageId }) => pageId)]) renumbered.set(row, column);
  });
}

/** Of the databases that were made here, all; of the others, what was chosen. */
const isMade = ({ databases }: Answers, part: AdoptPart) => !databases[part];
const addTemplates = (tx: DbLike, work: Work) => {
  const { answers } = work;
  const has = tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.parentId, answers.databases.items), eq(pages.kind, "row"), eq(pages.template, true), isNull(pages.deletedAt)))
    .limit(1)
    .get();
  const typed = whatIsLeft(tx, asNew(tx, work)).has("items", "type");
  // Without types, or with templates that somebody made meanwhile, there is nothing to tell them apart by.
  makeTemplates(tx, asNew(tx, work), (part) => (part === "items" ? !!answers.templates && !has && typed : isMade(answers, part)));
};
const addViews = (tx: DbLike, work: Work) =>
  makeViews(tx, asNew(tx, work), (part, key) =>
    part === "items" ? (work.answers.views as string[] | undefined)?.includes(key) === true : isMade(work.answers, part),
  );
const addLayouts = (tx: DbLike, work: Work) =>
  makeLayouts(tx, asNew(tx, work), (part) => isMade(work.answers, part) || work.answers.layouts?.includes(part) === true);

// --- Sharing ---

/** The project column, as long as it can give access. */
function givingColumn(db: DbLike, { answers, id }: Pick<Work, "answers" | "id">) {
  const wanted = columnId({ answers, id }, "items", "tracker.project");
  const column = listProperties(db, answers.databases.items).find((one) => one.id === wanted);
  return column && holdsOne(column) && column.config.databaseId === databaseOf({ answers, id }, "projects") ? column : undefined;
}
function accessOf(db: DbLike, work: Pick<Work, "answers" | "id" | "userId">) {
  const column = givingColumn(db, work);
  return column && projectAccess(db, work.userId, work.answers.databases.items, { id: column.id, databaseId: column.config.databaseId! });
}
function shareProjects(tx: DbLike, work: Work) {
  const { items } = work.answers.databases;
  if (!accessColumnOf(tx, items)) setAccessColumn(tx, work.userId, items, givingColumn(tx, work)!.id);
}

// --- The plan ---

/** Each step asks for all its databases first. `adds`: it could touch cells, and makes sure that it only adds. */
const write = (name: SetupStepName, write: (tx: DbLike, work: Work, renumbered: Map<string, string>) => void, adds = false): SetupStep<Answers> => ({
  name,
  write: (tx, work) => {
    requireDatabases(tx, work, name === "databases" ? partsOf(work.answers).filter((part) => work.answers.databases[part]) : undefined);
    const ids = partsOf(work.answers).map((part) => databaseOf(work, part));
    const renumbered = new Map<string, string>();
    if (adds) addingOnly(tx, ids, () => write(tx, work, renumbered), renumbered);
    else write(tx, work, renumbered);
  },
});

/** Once it has left locked items: as soon as one of them is unlocked. */
const assign: SetupStep<Answers> = {
  name: "assign",
  run: assignProject,
  possible: (db, work) => !work.answers.locked || leftItems(db, work).some(({ locked }) => !locked),
};

export const adoptTracker: SetupPlan<Answers, AdoptInput> = {
  name: ({ name }) => name,
  /** The comparison once more: what was agreed to has to be what would happen now. */
  check(tx, { userId, workspaceId, answers: { basis, ...draft } }) {
    const { answers, blocked, ...now } = compare(tx as Db, { userId, workspaceId }, draft);
    if (now.basis !== basis) throw new HttpError(409, COMPARISON_CHANGED, t("adopt.changed"));
    if (blocked) throw new HttpError(409, "adopt_blocked", t("adopt.blocked"));
    const columns = partsOf(answers).flatMap((part) =>
      answers.databases[part] ? listProperties(tx, answers.databases[part]).map((column) => ({ part, column })) : [],
    );
    return {
      ...answers,
      basis,
      name: now.name,
      held: Object.fromEntries(columns.flatMap(({ part, column }) => (column.config.meaning ?? []).map((meaning) => [`${part}.${meaning}`, column.id]))),
      categories: Object.fromEntries(
        columns.flatMap(({ column: { id, type, config } }) =>
          type === "status" ? [[id, Object.fromEntries((config.options ?? []).map((option) => [option.id, option.group ?? null]))]] : [],
        ),
      ),
      sharing: !canShareProjects() ? "later" : answers.share ? "yes" : "no",
    };
  },
  steps: (answers) => [
    ...(answers.databases.projects ? [] : [write("databases", makeProjects)]),
    write("columns", completeColumns, true),
    write("tracker", makeTracker, true),
    write("links", addLinks, true),
    ...(answers.databases.projects ? [] : [write("project", (tx, work) => makeProject(tx, asNew(tx, work)))]),
    ...(answers.defaultProject ? [assign] : []),
    ...(answers.numbers?.on ? [write("numbers", numberItems, true)] : []),
    write("templates", addTemplates),
    write("views", addViews),
    write("layouts", addLayouts),
    // Never without the list of people it concerns.
    ...(answers.sharing === "no"
      ? []
      : [
          {
            ...write("sharing", shareProjects),
            possible: (db, work) => canShareProjects() && !!givingColumn(db, work),
            agreed: (db, work, seen) => !!accessColumnOf(db, work.answers.databases.items) || accessOf(db, work)?.fingerprint === (seen ?? work.answers.share),
          } satisfies SetupStep<Answers>,
        ]),
  ],
  opens: ({ answers }) => answers.databases.items,
  access: accessOf,
  left: (db, work) => {
    const items = leftItems(db, work);
    return items.length ? itemsNamed(items) : undefined;
  },
};
