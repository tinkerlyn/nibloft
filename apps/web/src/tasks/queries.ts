import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dayString, type SelectOption, type TaskEntry, type TasksResponse } from "@nibloft/shared";
import { ROW_TASKS_STEP, type RowTask, type RowTasksResponse } from "@nibloft/shared/row-tasks";
import { api } from "../lib/api";
import { toastError } from "../components/Toasts";
import { cellMutation } from "../database/hooks";

export interface TaskFilters {
  workspaceId?: string;
  mine?: boolean;
  dated?: boolean;
}

export const tasksKey = ["tasks"] as const;

export function tasksQuery(filters: TaskFilters = {}) {
  const params = new URLSearchParams();
  if (filters.workspaceId) params.set("workspaceId", filters.workspaceId);
  if (filters.mine) params.set("mine", "1");
  if (filters.dated) params.set("dated", "1");
  const query = params.toString();
  return queryOptions({ queryKey: [...tasksKey, query], queryFn: () => api<TasksResponse>(`/tasks${query ? `?${query}` : ""}`) });
}

/** Every to-do of the pages one can read, refreshed when the list comes back into view. */
export function useTasks(filters: TaskFilters = {}, opts: { enabled?: boolean } = {}) {
  return useQuery({
    ...tasksQuery(filters),
    enabled: opts.enabled ?? true,
    staleTime: 0,
    // Changing a filter keeps the list on screen until the new one is there.
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
}

/** Where a to-do is in its page: the page opens there and shows it for a moment. */
export function taskHref(task: TaskEntry): string {
  return `/page/${task.pageId}${task.key.startsWith("b:") ? `#block-${task.key.slice(2)}` : `#task-${task.key.slice(2)}`}`;
}

/** Checks or unchecks a to-do in its page, showing it at once in every list. */
export function useCheckTask() {
  const qc = useQueryClient();
  return async (task: TaskEntry, checked: boolean) => {
    const now = new Date().toISOString();
    const same = (x: TaskEntry) => x.pageId === task.pageId && x.key === task.key;
    qc.setQueriesData<TasksResponse>({ queryKey: tasksKey }, (old) => {
      if (!old) return old;
      const moved = { ...task, checked, checkedAt: checked ? now : null };
      return checked
        ? { ...old, tasks: old.tasks.filter((x) => !same(x)), done: [moved, ...old.done.filter((x) => !same(x))] }
        : { ...old, done: old.done.filter((x) => !same(x)), tasks: old.tasks.some(same) ? old.tasks : [moved, ...old.tasks] };
    });
    try {
      await api("/tasks/check", { method: "POST", body: { pageId: task.pageId, key: task.key, text: task.text, checked, today: dayString(new Date()) } });
    } catch (e) {
      // Offline, no right to edit, or the page changed meanwhile (409): the list is read again and says why.
      toastError(e);
    } finally {
      await qc.invalidateQueries({ queryKey: tasksKey });
    }
  };
}

const rowTasksKey = ["row-tasks"] as const;

export function rowTasksQuery({ workspaceId, dated }: TaskFilters = {}, limit = ROW_TASKS_STEP) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (dated) params.set("dated", "1");
  const query = params.toString();
  return queryOptions({ queryKey: [...rowTasksKey, query], queryFn: () => api<RowTasksResponse>(`/tasks/rows?${query}`) });
}

/** The rows of task lists that somebody is responsible for. All of them are theirs, so "mentioning me" leaves none out. */
export function useRowTasks(filters: TaskFilters = {}, opts: { enabled?: boolean; limit?: number } = {}) {
  return useQuery({
    ...rowTasksQuery(filters, opts.limit),
    enabled: opts.enabled ?? true,
    staleTime: 0,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
}

/** Gives a row another status, as its cell does in the database: also kept for later without a connection. Shown at once. */
export function useSetRowStatus(task: RowTask) {
  const qc = useQueryClient();
  const { mutateAsync } = useMutation(cellMutation(qc, task.databaseId));
  return async (status: SelectOption) => {
    const done = status.group === "done";
    const moved = { ...task, status, done };
    const others = (list: RowTask[]) => list.filter(({ id }) => id !== task.id);
    await qc.cancelQueries({ queryKey: rowTasksKey });
    qc.setQueriesData<RowTasksResponse>({ queryKey: rowTasksKey }, (old) =>
      !old
        ? old
        : done
          ? { ...old, tasks: others(old.tasks), done: [moved, ...others(old.done)] }
          : { ...old, tasks: [moved, ...others(old.tasks)], done: others(old.done) },
    );
    try {
      await mutateAsync({ rowId: task.id, propId: task.statusId!, value: status.id });
    } catch {
      // Said by the mutation: no right any more, or locked meanwhile. The list is read again.
    } finally {
      await qc.invalidateQueries({ queryKey: rowTasksKey });
    }
  };
}
