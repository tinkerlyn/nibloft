import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AtSign, CalendarDays, ChevronRight, FileText, Repeat } from "lucide-react";
import { dayString, parseTaskRepeat, t, taskDateGroup, TASK_DATE_GROUPS, type TaskEntry } from "@nibloft/shared";
import { ROW_TASKS_MAX, ROW_TASKS_STEP, type RowTask, type TaskPlace } from "@nibloft/shared/row-tasks";
import { formatMentionDate } from "../lib/reminders";
import { pageIcon } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { useWorkspaces } from "../lib/queries";
import { SpaceParts } from "../components/FeatureParts";
import { Button, Select } from "../components/ui";
import { featureTaskGroups } from "../lib/screens";
import { taskRepeatLabel } from "../editor/taskRepeat";
import { RowTaskLine } from "./RowTaskLine";
import { taskHref, useCheckTask, useRowTasks, useTasks } from "./queries";

const GROUPINGS = ["page", "date", "project"] as const;
type GroupBy = (typeof GROUPINGS)[number];
const GROUP_KEY = "nibloft.tasks.groupBy";

function savedGroupBy(): GroupBy {
  try {
    const saved = localStorage.getItem(GROUP_KEY);
    return GROUPINGS.find((g) => g === saved) ?? "page";
  } catch {
    return "page";
  }
}

/** A to-do written in a page, or a row of a task list that the reader is responsible for. */
export type Listed = { todo: TaskEntry; row?: undefined } | { row: RowTask; todo?: undefined };
const dateOf = ({ todo, row }: Listed) => (row ? row.due : todo.date);

/** All of them, soonest first, those without a date last. Same day: rows, then to-dos in the order of their pages. */
export function byDate(rows: RowTask[], todos: TaskEntry[]): Listed[] {
  return [...rows.map((row) => ({ row })), ...todos.map((todo) => ({ todo }))].sort((a, b) => {
    const [one, other] = [dateOf(a), dateOf(b)];
    return one && other ? one.localeCompare(other) : one ? -1 : other ? 1 : 0;
  });
}

interface Group {
  id: string;
  /** What its entries are from, or else what they have in common. */
  place?: TaskPlace;
  label?: string;
  overdue?: boolean;
  list: Listed[];
}

/** Rows by their database before to-dos by their page, or all of them by date or by project. */
export function groupsOf(groupBy: GroupBy, rows: RowTask[], todos: TaskEntry[], today: string): Group[] {
  const groups = new Map<string, Group>();
  const put = (entry: Listed, group: Omit<Group, "list">) => {
    const known = groups.get(group.id) ?? { ...group, list: [] };
    known.list.push(entry);
    groups.set(group.id, known);
  };
  const putIn = (entry: Listed, place: TaskPlace | undefined, without: { id: string; label: string }) => put(entry, place ? { id: place.id, place } : without);
  if (groupBy === "date") {
    for (const entry of byDate(rows, todos)) {
      const id = taskDateGroup(dateOf(entry), today);
      put(entry, { id, label: t(`tasks.group.${id}`), overdue: id === "overdue" });
    }
    return TASK_DATE_GROUPS.flatMap((id) => groups.get(id) ?? []);
  }
  if (groupBy === "project") {
    const without = { id: "no-project", label: t("tasks.noProject") };
    for (const row of rows) putIn({ row }, row.project, without);
    for (const todo of todos) put({ todo }, without);
    const last = groups.get(without.id);
    return [...[...groups.values()].filter((group) => group !== last), ...(last ? [last] : [])];
  }
  for (const row of rows) putIn({ row }, row.database, { id: "shared", label: t("tasks.shared") });
  for (const todo of todos) put({ todo }, { id: todo.pageId, place: { id: todo.pageId, title: todo.pageTitle, icon: todo.pageIcon } });
  return [...groups.values()];
}

/** Any entry of the list. `groupBy`: what the heading above it says already. */
export function ListedLine({ entry: { todo, row }, today, groupBy }: { entry: Listed; today: string; groupBy?: GroupBy }) {
  if (todo) return <TaskLine task={todo} today={today} showPage={groupBy !== "page"} />;
  const place = groupBy === "page" ? row.project : groupBy === "project" ? row.database : (row.project ?? row.database);
  return <RowTaskLine task={row} today={today} place={place} />;
}
export const listedKey = ({ todo, row }: Listed) => (row ? row.id : `${todo.pageId}/${todo.key}`);

/** One to-do: its box, its text (a link to it in its page), its date, whether it repeats or mentions the reader. */
export function TaskLine({ task, showPage, today }: { task: TaskEntry; showPage?: boolean; today: string }) {
  const check = useCheckTask();
  const overdue = !task.checked && !!task.date && task.date.slice(0, 10) < today;
  const repeat = parseTaskRepeat(task.repeat);
  return (
    <li className="group flex items-start gap-2.5 px-3 py-1.5 text-sm" data-task={`${task.pageId}/${task.key}`} data-checked={task.checked || undefined}>
      <input
        type="checkbox"
        className="mt-[1px]"
        checked={task.checked}
        disabled={!task.canEdit}
        title={task.canEdit ? undefined : t("tasks.readOnly")}
        aria-label={task.text || t("common.untitled")}
        onChange={(e) => void check(task, e.target.checked)}
      />
      <span className="min-w-0 flex-1">
        <Link
          to={taskHref(task)}
          title={t("tasks.open")}
          className={`break-words hover:underline ${task.checked ? "text-neutral-400 line-through dark:text-neutral-500" : ""}`}
        >
          {task.text || <span className="text-neutral-400">{t("common.untitled")}</span>}
        </Link>
        {(task.date || repeat || task.mentionsMe || showPage) && (
          <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500">
            {task.date && (
              <span className={`flex items-center gap-1 ${overdue ? "font-medium text-red-600 dark:text-red-400" : ""}`} data-task-date>
                <CalendarDays size={12} /> {formatMentionDate(task.date)}
              </span>
            )}
            {repeat && (
              <span className="flex items-center gap-1" title={taskRepeatLabel(repeat)}>
                <Repeat size={12} /> <span className="hidden sm:inline">{taskRepeatLabel(repeat)}</span>
              </span>
            )}
            {task.mentionsMe && (
              <span className="flex items-center text-blue-600 dark:text-blue-400" title={t("tasks.mine")}>
                <AtSign size={12} />
              </span>
            )}
            {showPage && (
              <Link to={`/page/${task.pageId}`} className="flex min-w-0 items-center gap-1 hover:text-neutral-800 dark:hover:text-neutral-200">
                <span className="shrink-0">{pageIcon(task.pageIcon) ?? <FileText size={12} />}</span>
                <span className="truncate">{pageTitle(task.pageTitle)}</span>
              </Link>
            )}
          </span>
        )}
      </span>
    </li>
  );
}

const box = "nt-tasks divide-y divide-neutral-100 rounded-lg border border-neutral-200 dark:divide-neutral-800/70 dark:border-neutral-800";

function Toggle({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors ${
        on
          ? "border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-950/40 dark:text-blue-300"
          : "border-neutral-300 text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
      }`}
    >
      {children}
    </button>
  );
}

/**
 * "Tasks": every to-do still to do in the pages one can read, and every row of a task list that one is responsible for: by page
 * and database, by date or by project, with those checked lately.
 */
export function TasksPage() {
  const [groupBy, setGroupBy] = useState<GroupBy>(savedGroupBy);
  const [workspaceId, setWorkspaceId] = useState("");
  const [mine, setMine] = useState(false);
  const [dated, setDated] = useState(false);
  const workspaces = useWorkspaces();
  const query = useTasks({ workspaceId: workspaceId || undefined, mine, dated });
  const [limit, setLimit] = useState(ROW_TASKS_STEP);
  const assigned = useRowTasks({ workspaceId: workspaceId || undefined, dated }, { limit });
  const today = dayString(new Date());
  // Together, so that nothing moves when the second answer comes. Without the rows, the to-dos are still there.
  const ready = !!query.data && (!!assigned.data || assigned.isError);
  const todos = useMemo(() => (ready ? query.data!.tasks : []), [ready, query.data]);
  const rows = useMemo(() => (ready ? (assigned.data?.tasks ?? []) : []), [ready, assigned.data]);
  const count = todos.length + rows.length;
  const more = !!assigned.data?.more;
  const done: Listed[] = ready ? [...(assigned.data?.done ?? []).map((row) => ({ row })), ...query.data!.done.map((todo) => ({ todo }))] : [];
  const choices = GROUPINGS.filter((g) => g !== "project" || groupBy === g || rows.some(({ project }) => project));
  const filtered = !!workspaceId || mine || dated;

  const changeGroupBy = (g: GroupBy) => {
    setGroupBy(g);
    try {
      localStorage.setItem(GROUP_KEY, g);
    } catch {
      // Private browsing: only for now.
    }
  };

  const groups = useMemo(() => groupsOf(groupBy, rows, todos, today), [rows, todos, groupBy, today]);

  return (
    <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)" data-tasks-page>
      <h1 className="mb-1 text-2xl font-bold">{t("tasks.title")}</h1>
      <p className="mb-5 text-sm text-neutral-500">{!ready ? t("common.loading") : more ? t("tasks.countMore", { count }) : t("tasks.count", { count })}</p>
      <div className="mb-6 flex flex-wrap items-center gap-2">
        <div className="flex max-w-full flex-wrap rounded-md border border-neutral-300 p-0.5 text-sm dark:border-neutral-700" role="group">
          {choices.map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={groupBy === g}
              onClick={() => changeGroupBy(g)}
              className={`rounded px-2.5 py-1 ${groupBy === g ? "bg-neutral-200 font-medium dark:bg-neutral-700" : "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"}`}
            >
              {t(g === "date" ? "tasks.byDate" : g === "project" ? "tasks.byProject" : rows.length ? "tasks.byPlace" : "tasks.byPage")}
            </button>
          ))}
        </div>
        {(workspaces.data?.length ?? 0) > 1 && (
          <Select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} aria-label={t("library.space")}>
            <option value="">{t("tasks.allSpaces")}</option>
            {workspaces.data!.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        )}
        <Toggle on={mine} onChange={setMine}>
          <AtSign size={14} /> {t("tasks.mine")}
        </Toggle>
        <Toggle on={dated} onChange={setDated}>
          <CalendarDays size={14} /> {t("tasks.dated")}
        </Toggle>
      </div>

      <SpaceParts parts={featureTaskGroups} workspaceId={workspaceId || undefined} className="mb-6" />

      {query.data?.truncated && <p className="mb-4 text-sm text-amber-700 dark:text-amber-400">{t("tasks.truncated", { count: todos.length })}</p>}
      {ready && count === 0 && (
        <p
          className="mb-8 rounded-lg border border-dashed border-neutral-300 px-4 py-6 text-center text-sm text-neutral-500 dark:border-neutral-700"
          data-tasks-empty
        >
          {filtered ? t("tasks.emptyFiltered") : t("tasks.emptyAll")}
        </p>
      )}

      {groups.map((g) => (
        <section key={g.id} className="mb-6" data-task-group={g.id}>
          {g.place ? (
            <h2 className="mb-1.5 flex items-center gap-2 text-sm font-medium">
              <Link to={`/page/${g.place.id}`} className="flex min-w-0 items-center gap-2 hover:underline">
                <span className="w-5 shrink-0 text-center">{pageIcon(g.place.icon) ?? <FileText size={15} className="inline text-neutral-400" />}</span>
                <span className="truncate">{pageTitle(g.place.title)}</span>
              </Link>
              <span className="text-xs font-normal text-neutral-400">{g.list.length}</span>
            </h2>
          ) : (
            <h2 className={`mb-1.5 text-sm font-medium uppercase tracking-wide ${g.overdue ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>
              {g.label} <span className="ml-1 text-xs font-normal normal-case text-neutral-400">{g.list.length}</span>
            </h2>
          )}
          <ul className={box}>
            {g.list.map((entry) => (
              <ListedLine key={listedKey(entry)} entry={entry} today={today} groupBy={groupBy} />
            ))}
          </ul>
        </section>
      ))}

      {more && (
        <p className="mb-6 flex flex-wrap items-center gap-3 text-sm text-neutral-500" data-more-rows>
          {t("tasks.rowsMore", { count: rows.length })}
          {limit < ROW_TASKS_MAX && (
            <Button variant="ghost" disabled={assigned.isPlaceholderData} onClick={() => setLimit(limit + ROW_TASKS_STEP)}>
              {t("itemActivity.showMore")}
            </Button>
          )}
        </p>
      )}

      {done.length > 0 && (
        <details className="group/done mt-10" data-tasks-done>
          <summary className="mb-1.5 flex cursor-pointer list-none items-center gap-1 text-sm font-medium uppercase tracking-wide text-neutral-500">
            <ChevronRight size={14} className="transition-transform group-open/done:rotate-90" />
            {t("tasks.done")} <span className="ml-1 text-xs font-normal normal-case text-neutral-400">{done.length}</span>
          </summary>
          <p className="mb-2 text-xs text-neutral-500">{t("tasks.doneHelp")}</p>
          <ul className={box}>
            {done.map((entry) => (
              <ListedLine key={listedKey(entry)} entry={entry} today={today} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
