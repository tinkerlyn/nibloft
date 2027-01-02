import type { SelectOption } from "./databases.js";

/**
 * Rows of task lists in the Tasks place: every row that somebody is responsible for, whatever the columns of its database are
 * called (`taskColumns`). Beside the to-dos written in pages (tasks.ts), in an answer of their own.
 */
export interface RowTask {
  id: string;
  databaseId: string;
  workspaceId: string;
  title: string;
  icon: string | null;
  /** "WEB-12", in a database that gives its rows keys. */
  key?: string;
  /** Its option in the status column of the task list. Absent: it has none. */
  status?: SelectOption;
  /** The column that `finish` and `reopen` are written in. Absent for who isn't sent it. */
  statusId?: string;
  /** "2026-11-20" or with a time. Of a period, its end. */
  due: string | null;
  done: boolean;
  /** The person may change the row, and it isn't locked. */
  canEdit: boolean;
  /** What it can be set to as done: the options of that category offered for this row, in order. Empty for who can't edit it. */
  finish: SelectOption[];
  /** What a done one is set to when it is taken back. */
  reopen?: SelectOption;
  /** The database, for who can open it. Nobody else is told what it is called, nor that it is there. */
  database?: TaskPlace;
  /** The project it belongs to, for who can read that. */
  project?: TaskPlace;
}
export interface TaskPlace {
  id: string;
  title: string;
  icon: string | null;
}

/** Answer of `GET /api/tasks/rows`. */
export interface RowTasksResponse {
  /** Still to do: soonest first, those without a date last. */
  tasks: RowTask[];
  /** Set to done in the last days, the latest first. */
  done: RowTask[];
  /** There are more to do than listed. Said only of rows the person can read. */
  more: boolean;
}

/** How many are listed at first, and how many each "Show more" adds. */
export const ROW_TASKS_STEP = 200;
/** The most that are listed. */
export const ROW_TASKS_MAX = 2000;
