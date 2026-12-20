import type { MobilePersonalCommand, MobilePersonalFrame } from "../reuse/personal";
import { TASK_DATE_GROUPS, TASKS_DONE_DAYS, taskDateGroup, type TaskDateGroup } from "../reuse/tasks";
import { fold } from "../search/text";
import type { CommandContext } from "../sync/types";

export type TaskFrame = Extract<MobilePersonalFrame, { kind: "task" }>;
export type TaskCheck = Extract<MobilePersonalCommand, { type: "task.check" }>;
/** A due date or assignee replacement: one signed field each, sent through the same per-task chain as checks. */
export type TaskEdit = Extract<MobilePersonalCommand, { type: "task.setDueDate" | "task.setAssignees" }>;
export type TaskCommand = TaskCheck | TaskEdit;
export type TaskAssignees = { userIds: string[]; groupIds: string[] };
/** Values a queued edit will write, shown until the replica carries them. */
export type TaskEdits = { date?: string | null; assignees?: TaskAssignees };
export type TaskRow = TaskFrame & { readOnly?: "locked" | "access"; pending?: boolean; edits?: TaskEdits };

const taskEditFields = { "task.setDueDate": "dueDate", "task.setAssignees": "assignees" } as const;
export type TaskEditField = (typeof taskEditFields)[keyof typeof taskEditFields];

export function isTaskEdit(command: { type: string }): command is TaskEdit {
  return command.type === "task.setDueDate" || command.type === "task.setAssignees";
}

/** The three commands that write one task line and share its ordering chain. */
export function isTaskCommand(command: { type: string }): command is TaskCommand {
  return command.type === "task.check" || isTaskEdit(command);
}

export function taskEditField(command: TaskEdit): TaskEditField {
  return taskEditFields[command.type];
}

export function sortedAssignees({ userIds, groupIds }: TaskAssignees): TaskAssignees {
  return { userIds: [...new Set(userIds)].sort(), groupIds: [...new Set(groupIds)].sort() };
}

export function sameAssignees(a: TaskAssignees | undefined, b: TaskAssignees | undefined) {
  if (!a || !b) return false;
  const x = sortedAssignees(a);
  const y = sortedAssignees(b);
  return x.userIds.join("\n") === y.userIds.join("\n") && x.groupIds.join("\n") === y.groupIds.join("\n");
}

/** The value a task edit writes, in the shape of the signed field. */
export function taskEditValue(command: TaskEdit): string | null | TaskAssignees {
  return command.type === "task.setDueDate" ? command.payload.date : sortedAssignees(command.payload);
}

/** Whether the task already holds what the edit writes. */
export function taskEditSatisfied(command: TaskEdit, row: Pick<TaskFrame, "value" | "assignees">) {
  return command.type === "task.setDueDate" ? row.value.date === command.payload.date : sameAssignees(row.assignees, command.payload);
}

/** The row as it shows with its queued edits: the date the person sees and its assignees. */
export function displayedTask(row: TaskRow): { date: string | null; assignees?: TaskAssignees } {
  return {
    date: row.edits && "date" in row.edits ? (row.edits.date ?? null) : row.value.date,
    assignees: row.edits?.assignees ?? row.assignees,
  };
}
export const taskOpenLimit = 2000;
export type TasksSnapshot = { context?: CommandContext; limited: boolean; truncated: boolean; fetchedAt?: number; rows: TaskRow[] };
type TaskSchedule = Pick<TaskFrame["value"], "date" | "repeat">;

export function differentTaskOccurrence(intended: TaskSchedule, current: TaskSchedule) {
  return !!(intended.repeat || current.repeat) && intended.date !== current.date;
}

export function taskReviewValues({ text, checked, date, repeat }: TaskFrame["value"]) {
  return { taskText: text, checked, date, repeat };
}

/** Review values for a held due date or assignee edit: the check's values plus the edited field's current value. */
export function taskEditReviewValues(row: Pick<TaskFrame, "value" | "assignees">) {
  return { ...taskReviewValues(row.value), dueDate: row.value.date, ...(row.assignees && { assignees: sortedAssignees(row.assignees) }) };
}

export function orderTaskRows(rows: TaskRow[]): TaskRow[] {
  const pages = new Map<string, { rows: TaskRow[]; updatedAt?: number }>();
  const done: TaskRow[] = [];
  for (const row of rows) {
    if (row.value.checked) {
      done.push(row);
      continue;
    }
    const page = pages.get(row.pageId) ?? { rows: [] };
    page.rows.push(row);
    if (row.order) page.updatedAt = Math.max(page.updatedAt ?? 0, row.order.updatedAt);
    pages.set(row.pageId, page);
  }
  return [...pages.entries()]
    .sort(([aId, a], [bId, b]) =>
      a.updatedAt === undefined || b.updatedAt === undefined
        ? Number(b.updatedAt !== undefined) - Number(a.updatedAt !== undefined)
        : b.updatedAt - a.updatedAt || aId.localeCompare(bId),
    )
    .flatMap(([, { rows }]) => rows.sort((a, b) => (a.order && b.order ? a.order.position - b.order.position : Number(!!b.order) - Number(!!a.order))))
    .concat(done);
}
export type TaskFilters = { groupBy: "page" | "date"; workspaceId?: string; mine?: boolean; dated?: boolean; query?: string };
type TaskGroup = { kind: "page"; id: string; page: TaskRow["value"]; data: TaskRow[] } | { kind: "date"; id: TaskDateGroup; data: TaskRow[] };

export function taskLists(rows: readonly TaskRow[], { groupBy, workspaceId, mine, dated, query }: TaskFilters, today: string, now: number) {
  const terms = fold(query?.slice(0, 200) ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const open: TaskRow[] = [];
  const done: TaskRow[] = [];
  const since = now - TASKS_DONE_DAYS * 86_400_000;
  for (const row of rows) {
    const { value } = row;
    if ((workspaceId && value.workspaceId !== workspaceId) || (mine && !value.mentionsMe) || (dated && !displayedTask(row).date)) continue;
    if (terms.length) {
      const text = fold(value.text + " " + value.pageTitle);
      if (!terms.every((term) => text.includes(term))) continue;
    }
    if (!value.checked) open.push(row);
    else if (value.checkedAt && Date.parse(value.checkedAt) >= since) done.push(row);
  }
  done.sort((a, b) => (b.value.checkedAt ?? "").localeCompare(a.value.checkedAt ?? ""));
  const groups: TaskGroup[] = [];
  if (groupBy === "page") {
    const pages = new Map<string, Extract<TaskGroup, { kind: "page" }>>();
    for (const row of open) {
      let page = pages.get(row.pageId);
      if (!page) {
        page = { kind: "page", id: row.pageId, page: row.value, data: [] };
        pages.set(row.pageId, page);
      }
      page.data.push(row);
    }
    groups.push(...pages.values());
  } else {
    // A queued due date moves its task at once.
    open.sort((x, y) => {
      const a = displayedTask(x);
      const b = displayedTask(y);
      if (!a.date || !b.date) return a.date ? -1 : b.date ? 1 : 0;
      return a.date.localeCompare(b.date);
    });
    const dates = new Map<TaskDateGroup, TaskRow[]>();
    for (const row of open) {
      const date = taskDateGroup(displayedTask(row).date, today);
      const group = dates.get(date);
      if (group) group.push(row);
      else dates.set(date, [row]);
    }
    for (const id of TASK_DATE_GROUPS) {
      const data = dates.get(id);
      if (data) groups.push({ kind: "date", id, data });
    }
  }
  return { groups, done, count: open.length };
}
