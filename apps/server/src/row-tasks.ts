import { atLeast, offeredOptions, TASKS_DONE_DAYS, type DatabaseProperty, type PageRole } from "@nibloft/shared";
import { linkedRowOf } from "@nibloft/shared/link-kinds";
import { statusGroupOf, type StatusCategory } from "@nibloft/shared/property-meanings";
import type { RowTask, RowTasksResponse, TaskPlace } from "@nibloft/shared/row-tasks";
import { taskColumns } from "@nibloft/shared/task-columns";
import { sql } from "drizzle-orm";
import { backgroundIndexer, type IndexerLog } from "./background-indexer.js";
import { canReadAs, listProperties, listRowPages, toRow } from "./databases.js";
import type { Db, DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { itemMarks } from "./item-links.js";
import { narrowedTo } from "./narrowing.js";
import { getPageMeta } from "./pages.js";
import { accessColumnOf, hasProjectsIn, historyStarts, kept, pageReader, pageRolesForReaders } from "./permissions.js";
import { databaseRoles } from "./property-meanings.js";

/**
 * The rows of task lists in the Tasks place: whom each is assigned to, kept in `row_tasks`, as the cells of all databases are
 * too many to go through for every visit. Triggers mark what changed, whoever wrote it, and it is read again here before it is
 * needed, as the to-dos of pages are (tasks.ts). See docs/TRACKER_CONTRACTS.md, "Task databases".
 */

// --- Who is responsible for what -------------------------------------------------------------------

interface ListColumns {
  assignee: string;
  status: string;
  due: string | null;
  /** The options of these categories. */
  done: string[];
  cancelled: string[];
}

function columnsOf(db: DbLike, databaseId: string): ListColumns | null {
  const list = taskColumns({ properties: listProperties(db, databaseId) });
  if (!list?.assignee) return null;
  const optionsIn = (category: StatusCategory) =>
    (list.status.config.options ?? []).flatMap((option) => (statusGroupOf(option) === category ? [option.id] : []));
  return { assignee: list.assignee.id, status: list.status.id, due: list.due?.id ?? null, done: optionsIn("done"), cancelled: optionsIn("cancelled") };
}

const staleQuery = `
  SELECT s.page_id AS id, p.kind, p.parent_id AS databaseId, l.columns
  FROM row_tasks_stale s LEFT JOIN pages p ON p.id = s.page_id LEFT JOIN row_task_lists l ON l.database_id = p.parent_id LIMIT ?`;

/** One that was done as it was made or imported has no time: nobody has just finished it. */
const entriesQuery = `
  INSERT OR IGNORE INTO row_tasks (row_id, user_id, done, due, done_at)
  SELECT id, person, done, due, CASE WHEN done AND changed > placed THEN changed END FROM (
    SELECT p.id, j.value AS person,
      coalesce(json_extract(p.props, @status), '') AS status,
      coalesce(json_extract(p.props, @status) IN (SELECT value FROM json_each(@done)), 0) AS done,
      coalesce(json_extract(p.props, @due || '.end'), json_extract(p.props, @due || '.start')) AS due,
      json_extract(p.field_clock, @statusClock) AS changed, coalesce(json_extract(p.field_clock, '$.parentId'), 0) AS placed
    FROM json_each(@rows) r CROSS JOIN pages p ON p.id = r.value CROSS JOIN json_each(p.props, @assignee) j
    WHERE p.kind = 'row' AND p.template = 0 AND j.type = 'text')
  WHERE status NOT IN (SELECT value FROM json_each(@cancelled)) AND EXISTS (SELECT 1 FROM users WHERE id = person)`;

/**
 * Reads again what the triggers marked, at most `max` rows. A database marks all of its rows in turn, if what they are read by is
 * another than before: so a large one is read in as many steps as it takes. Returns whether there may be more.
 */
export function refreshRowTasks(db: Db, max = 500): boolean {
  const stale = kept<[number], { id: string; kind: string | null; databaseId: string | null; columns: string | null }>(db, staleQuery).all(max);
  if (!stale.length) return false;
  db.transaction((tx) => {
    const ids = JSON.stringify(stale.map(({ id }) => id));
    kept<[string], never>(tx, "DELETE FROM row_tasks_stale WHERE page_id IN (SELECT value FROM json_each(?))").run(ids);
    kept<[string], never>(tx, "DELETE FROM row_tasks WHERE row_id IN (SELECT value FROM json_each(?))").run(ids);
    const byList = new Map<string, { columns: ListColumns; rows: string[] }>();
    for (const { id, kind, databaseId, columns } of stale) {
      if (kind === "database") refreshList(tx, id);
      if (kind !== "row" || !databaseId || !columns) continue;
      const list = byList.get(databaseId) ?? { columns: JSON.parse(columns) as ListColumns, rows: [] };
      byList.set(databaseId, list);
      list.rows.push(id);
    }
    const cell = (id: string | null) => id && `$."${id}"`;
    for (const { columns, rows } of byList.values())
      kept<[Record<string, string | null>], never>(tx, entriesQuery).run({
        rows: JSON.stringify(rows),
        assignee: cell(columns.assignee),
        status: cell(columns.status),
        statusClock: cell(`p:${columns.status}`),
        due: cell(columns.due),
        done: JSON.stringify(columns.done),
        cancelled: JSON.stringify(columns.cancelled),
      });
  });
  return true;
}

/** A database whose columns changed: nothing, if they still say the same of its rows. */
function refreshList(tx: DbLike, databaseId: string) {
  const columns = columnsOf(tx, databaseId);
  const now = columns && JSON.stringify(columns);
  const before = kept<[string], string>(tx, "SELECT columns FROM row_task_lists WHERE database_id = ?").pluck().get(databaseId) ?? null;
  if (now === before) return;
  if (now === null) kept<[string], never>(tx, "DELETE FROM row_task_lists WHERE database_id = ?").run(databaseId);
  else kept<[string, string], never>(tx, "INSERT OR REPLACE INTO row_task_lists (database_id, columns) VALUES (?, ?)").run(databaseId, now);
  kept<[string], never>(tx, "INSERT OR IGNORE INTO row_tasks_stale (page_id) SELECT id FROM pages WHERE parent_id = ? AND kind = 'row'").run(databaseId);
}

/** Keeps them up to date in the background, a batch at a time (all task lists there are after the upgrade). */
export const createRowTaskIndexer = (db: Db, log?: IndexerLog) => backgroundIndexer(() => refreshRowTasks(db), "row tasks index", log);

// --- The list of a person ----------------------------------------------------------------------------

const MAX_DONE = 100;

interface Found {
  id: string;
  databaseId: string;
  workspaceId: string;
  locked: number;
  due: string | null;
  doneAt: number | null;
}
interface Assigned extends Found {
  role: PageRole;
}

const assignedQuery = `
  SELECT t.row_id AS id, p.parent_id AS databaseId, p.workspace_id AS workspaceId, p.locked, t.due, t.done_at AS doneAt
  FROM row_tasks t CROSS JOIN pages p ON p.id = t.row_id
  WHERE t.user_id = @userId AND p.deleted_at IS NULL AND (@workspaceId IS NULL OR p.workspace_id = @workspaceId) AND (@dated = 0 OR t.due IS NOT NULL)`;
const openQuery = `${assignedQuery} AND t.done = 0 ORDER BY t.due IS NULL, t.due, p.updated_at DESC, p.id`;
const doneQuery = `${assignedQuery} AND t.done = 1 AND t.done_at >= @since ORDER BY t.done_at DESC, p.id`;

/**
 * The rows somebody is responsible for, in every database: those to do and those set to done in the last days. Being
 * responsible gives no right, so each row is asked about. Of one they can't read nothing is said, not even that there is more.
 */
export function listRowTasks(
  db: Db,
  userId: string,
  { workspaceId, dated = false, limit }: { workspaceId?: string; dated?: boolean; limit: number },
  now = Date.now(),
): RowTasksResponse {
  while (refreshRowTasks(db));
  const given = { userId, workspaceId: workspaceId ?? null, dated: dated ? 1 : 0 };
  const canRead = canReadAs(db, userId);
  const open = readable(db, userId, kept<[typeof given], Found>(db, openQuery).all(given), limit + 1);
  const startOf = historyStarts(db, userId);
  // When a row was set to done before it came to them is a part of its past.
  const sinceTheirs = ({ id, databaseId, doneAt }: Found) => canRead.grants(databaseId) === true || doneAt! >= (startOf(id) ?? Infinity);
  const since = now - TASKS_DONE_DAYS * 86_400_000;
  const done = readable(db, userId, kept<[typeof given & { since: number }], Found>(db, doneQuery).all({ ...given, since }), MAX_DONE, sinceTheirs);
  const listed = open.slice(0, limit);
  const entry = entriesOf(db, userId, [...listed, ...done], canRead);
  return { tasks: listed.flatMap(entry), done: done.flatMap(entry), more: open.length > limit };
}

/** The first of these rows that the person can read, a portion at a time: many can be theirs, and few are listed. */
function readable(db: Db, userId: string, found: Found[], max: number, also: (row: Found) => boolean = () => true): Assigned[] {
  const rows: Assigned[] = [];
  for (let from = 0; from < found.length && rows.length < max; from += 500) {
    const portion = found.slice(from, from + 500);
    const roleOn = pageRolesForReaders(
      db,
      [userId],
      portion.map(({ id }) => id),
    );
    for (const row of portion) {
      const role = roleOn(userId, row.id);
      if (role && also(row)) rows.push({ ...row, role });
    }
  }
  return rows.slice(0, max);
}

/** The column that says which project a row is of: what the tracker says, or else its numbers, or else who may read it. */
function projectColumn(db: DbLike, databaseId: string, properties: readonly DatabaseProperty[]): string | undefined {
  const declared = databaseRoles(db, databaseId).columns["tracker.project"]?.id;
  return declared ?? properties.find(({ config }) => config.numberBy)?.config.numberBy?.relationPropertyId ?? accessColumnOf(db, databaseId) ?? undefined;
}

/** Each row as this person is sent it: what the page of the row would hide from them isn't here either. */
function entriesOf(db: Db, userId: string, assigned: Assigned[], canRead: ReturnType<typeof canReadAs>): (row: Assigned) => RowTask[] {
  const entries = new Map<string, RowTask>();
  const projects = new Map<string, string[]>();
  const marks = itemMarks(
    db,
    userId,
    assigned.map(({ id }) => id),
    canRead,
  );
  const byDatabase = new Map<string, Map<string, Assigned>>();
  for (const row of assigned) byDatabase.set(row.databaseId, (byDatabase.get(row.databaseId) ?? new Map<string, Assigned>()).set(row.id, row));
  for (const [databaseId, byId] of byDatabase) {
    const all = listProperties(db, databaseId);
    const list = taskColumns({ properties: all });
    if (!list) continue;
    const rows = listRowPages(db, databaseId, { ids: byId.keys() }).map((row) => toRow(row, all));
    const whole = canRead.grants(databaseId) === true;
    const properties = whole
      ? all
      : narrowedTo(
          db,
          userId,
          databaseId,
          rows.map(({ id, values }) => ({ values, role: byId.get(id)!.role })),
          { canRead, properties: all },
        ).properties;
    const status = properties.find(({ id }) => id === list.status.id);
    const sent = new Set(status?.config.options?.map(({ id }) => id));
    const { title, icon } = getPageMeta(db, databaseId)!;
    const database: TaskPlace | undefined = whole || hasProjectsIn(db, userId, databaseId) ? { id: databaseId, title, icon } : undefined;
    const project = projectColumn(db, databaseId, all);
    for (const row of rows) {
      const { role, workspaceId, locked, due, doneAt } = byId.get(row.id)!;
      const canEdit = atLeast(role, "editor") && !locked;
      // By its own conditions: an option that another of their rows is offered comes to them without what it is offered for.
      const offered = offeredOptions(list.status, { properties: all, values: row.values }).flatMap(({ when: _, ...option }) =>
        sent.has(option.id) ? [option] : [],
      );
      const inCategory = (category: StatusCategory) => offered.filter((option) => statusGroupOf(option) === category);
      const shown = linkedRowOf(status ? [status] : [], row);
      const reopen = [...inCategory("todo"), ...inCategory("backlog"), ...inCategory("in_progress")][0];
      entries.set(row.id, {
        id: row.id,
        databaseId,
        workspaceId,
        title: row.title,
        icon: row.icon,
        ...(marks[row.id] && { key: marks[row.id]!.key }),
        ...(shown.status && { status: shown.status }),
        ...(status && { statusId: status.id }),
        due,
        done: doneAt !== null,
        canEdit,
        finish: canEdit ? inCategory("done") : [],
        ...(canEdit && doneAt !== null && reopen && { reopen }),
        ...(database && { database }),
      });
      const of = project && row.values[project];
      if (Array.isArray(of)) projects.set(row.id, of as string[]);
    }
  }
  nameProjects(db, userId, entries, projects);
  return ({ id }) => {
    const entry = entries.get(id);
    return entry ? [entry] : [];
  };
}

/** Each row with the first of its projects that the person can read. */
function nameProjects(db: Db, userId: string, entries: ReadonlyMap<string, RowTask>, projects: ReadonlyMap<string, string[]>) {
  const ids = [...new Set([...projects.values()].flat())];
  if (!ids.length) return;
  const canRead = pageReader(db, userId, ids);
  const named = new Map(
    db
      .select({ id: pages.id, title: pages.title, icon: pages.icon })
      .from(pages)
      .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(ids.filter(canRead))}))`)
      .all()
      .map((project) => [project.id, project]),
  );
  for (const [rowId, of] of projects) {
    const project = of.map((id) => named.get(id)).find(Boolean);
    if (project) entries.get(rowId)!.project = project;
  }
}
