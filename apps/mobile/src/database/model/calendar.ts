import { calendarDateProp, localDay, rowDays, shiftDate, type DatabaseProperty, type DatabaseRow, type DateValue, type ViewConfig } from "../../reuse/database";
import type { ProjectedProperty } from "../schema/projection";

/**
 * Calendar views, as on the web (apps/web/src/database/Calendar.tsx): each row is placed on the days of one date
 * property, a month or a week at a time, and moved to another day by shifting its date.
 */

export type CalendarMode = "month" | "week";

/** The types of property a calendar can place its rows by. Web: `DATE_TYPES`. */
export const calendarPropertyTypes: readonly string[] = ["date", "created_time", "last_edited_time"];

/** The property that places rows on a calendar view: the chosen one, else the first date, created or edited time. */
export function calendarProperty(properties: readonly DatabaseProperty[], config: Pick<ViewConfig, "dateProperty">): DatabaseProperty | undefined {
  return calendarDateProp(properties as DatabaseProperty[], config.dateProperty);
}

const DAY = "\u0001day\u0001";

/** The window key of the rows a calendar shows on one day (YYYY-MM-DD). */
export const calendarDayKey = (day: string) => DAY + day;
export const isCalendarDayKey = (key: string) => key.startsWith(DAY);

/** Days (YYYY-MM-DD) a row covers on the calendar; at most a year, as on the web. */
export const calendarDays = (prop: DatabaseProperty, row: DatabaseRow) => rowDays(prop, row);

/** Only rows of a date property can move to another day; created and edited times can't change (web: `movable`). */
/** Not while a new type of the column waits to be sent: its cells can't be written until then. */
export const canReschedule = (prop: ProjectedProperty | undefined): prop is DatabaseProperty => prop?.type === "date" && !prop.pending;

export const dateOf = (day: string) => new Date(`${day}T00:00:00`);

/** How many days a day is into its week, for weeks starting on Sunday (0) or Monday (1). */
export function daysIntoWeekFrom(date: Date, weekStartsOn: 0 | 1) {
  return (date.getDay() - weekStartsOn + 7) % 7;
}

/** The days a month or week shows: from the first day of the anchor's (first) week, in whole weeks. Web: `useDays`. */
export function calendarRange(anchor: string, mode: CalendarMode, weekStartsOn: 0 | 1): string[] {
  const a = dateOf(anchor);
  const from = mode === "month" ? new Date(a.getFullYear(), a.getMonth(), 1) : new Date(a.getFullYear(), a.getMonth(), a.getDate());
  from.setDate(from.getDate() - daysIntoWeekFrom(from, weekStartsOn));
  let count = 7;
  if (mode === "month") {
    const last = new Date(a.getFullYear(), a.getMonth() + 1, 0);
    const span = Math.round(
      (Date.UTC(last.getFullYear(), last.getMonth(), last.getDate()) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000,
    );
    count = Math.ceil((span + 1) / 7) * 7;
  }
  return Array.from({ length: count }, (_, i) => localDay(new Date(from.getFullYear(), from.getMonth(), from.getDate() + i)));
}

/** The anchor one month or one week earlier (-1) or later (1). */
export function stepAnchor(anchor: string, mode: CalendarMode, step: number): string {
  const a = dateOf(anchor);
  return localDay(mode === "month" ? new Date(a.getFullYear(), a.getMonth() + step, 1) : new Date(a.getFullYear(), a.getMonth(), a.getDate() + 7 * step));
}

/** A date or date range moved by some days, keeping its times. The web's `moveDate`. */
export const moveDate = (value: DateValue, days: number): DateValue => ({
  start: shiftDate(value.start, days),
  end: value.end ? shiftDate(value.end, days) : (value.end ?? null),
});

/** Where a row sits on the calendar: its first and last day, and its start and end when they hold a time. */
export function calendarPlacement(prop: DatabaseProperty, row: DatabaseRow) {
  const days = calendarDays(prop, row);
  const value = prop.type === "date" ? (row.values[prop.id] as DateValue | null | undefined) : null;
  const timed = (iso: string | null | undefined) => (iso && iso.length > 10 && !Number.isNaN(new Date(iso).getTime()) ? iso : null);
  return { first: days[0], last: days[days.length - 1], start: timed(value?.start), end: timed(value?.end) };
}
