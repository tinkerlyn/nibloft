import { z } from "zod";
import { dateFromString } from "./dates.js";
import { currentDateOrder, currentLocale, intlLocale, tIn } from "./i18n/index.js";
import { storedDay } from "./taskRepeat.js";
import { shiftDate } from "./views.js";

/**
 * "Tasks": every to-do (checkbox of the editor) of the pages a person can read, in one list. Database rows keep their
 * own filtered views; this is about the checkboxes written in pages.
 */
export interface TaskEntry {
  pageId: string;
  pageTitle: string;
  pageIcon: string | null;
  workspaceId: string;
  /** Finds the to-do in its page: "b:<blockId>" when it has a block id of its own, else "i:<n>", its rank in the page. */
  key: string;
  /** Its line, without its date. */
  text: string;
  checked: boolean;
  /** The first date written in its line ("2026-11-20" or "2026-11-20T09:00"), if any. */
  date: string | null;
  /** It mentions the person asking. */
  mentionsMe: boolean;
  /** How it repeats (see parseTaskRepeat), if it does. */
  repeat: string | null;
  /** When it was checked, for the ones checked lately. */
  checkedAt: string | null;
  /** The person can check it (they may edit the page). */
  canEdit: boolean;
}

export interface TasksResponse {
  /** To-dos still to do, page by page (the pages changed most recently first), in the order of each page. */
  tasks: TaskEntry[];
  /** To-dos checked in the last days, the most recent first. */
  done: TaskEntry[];
  /** There were more to-dos than listed. */
  truncated: boolean;
}

/** How many days "Done lately" goes back. */
export const TASKS_DONE_DAYS = 7;

export const checkTaskInput = z.object({
  pageId: z.string().min(1).max(100),
  key: z.string().min(1).max(200),
  /** The to-do's text as the list showed it: if the page changed meanwhile, nothing is checked. */
  text: z.string().max(2000),
  checked: z.boolean(),
  /**
   * The day it is for the person ("YYYY-MM-DD"), for a repeating to-do's next day. A day the calendar doesn't have is
   * refused. For a to-do checked offline it is the day it was checked, however long ago. One too far ahead is not refused
   * here, as that would refuse the other commands sent along with it: the server's own day counts then (`setTaskChecked`).
   */
  today: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((day) => storedDay(day) !== null)
    .optional(),
});
export type CheckTaskInput = z.infer<typeof checkTaskInput>;

export const TASK_DATE_GROUPS = ["overdue", "today", "week", "later", "none"] as const;
export type TaskDateGroup = (typeof TASK_DATE_GROUPS)[number];

/** Where a to-do goes when the list is grouped by date: overdue, today, the next 7 days, later, or no date. */
export function taskDateGroup(date: string | null, today: string): TaskDateGroup {
  if (!date) return "none";
  const day = date.slice(0, 10);
  if (day < today) return "overdue";
  if (day === today) return "today";
  if (day <= shiftDate(today, 7)) return "week";
  return "later";
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "Tomorrow at 9:00 AM", "Fri, Nov 6", "Jan 5, 2027": a date written in a page. */
export function formatMentionDate(date: string, now = new Date(), locale = currentLocale(), dateOrder = currentDateOrder()): string {
  const d = dateFromString(date);
  const days = Math.round((startOfDay(d) - startOfDay(now)) / 86_400_000);
  let day: string;
  if (Math.abs(days) <= 1) {
    if (typeof Intl.RelativeTimeFormat !== "function") {
      day = tIn(locale, days === 0 ? "filter.relative.today" : days === -1 ? "filter.relative.yesterday" : "filter.relative.tomorrow");
    } else {
      const rel = new Intl.RelativeTimeFormat(intlLocale(locale, dateOrder), { numeric: "auto" }).format(days, "day");
      day = rel.charAt(0).toUpperCase() + rel.slice(1);
    }
  } else {
    const sameYear = d.getFullYear() === now.getFullYear();
    day = d.toLocaleDateString(
      intlLocale(locale, dateOrder),
      sameYear ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" },
    );
  }
  if (!date.includes("T")) return day;
  return tIn(locale, "date.atTime", { day, time: d.toLocaleTimeString(intlLocale(locale, dateOrder), { hour: "2-digit", minute: "2-digit" }) });
}
