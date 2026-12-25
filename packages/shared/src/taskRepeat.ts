import { currentLocale, intlLocale, tIn } from "./i18n/index.js";

/**
 * Repeating to-dos. A repeating to-do is checked like any other and stays checked until the next time it is due,
 * when it unchecks by itself and its date (the first date written in it) moves to that day.
 *
 * The rule is kept on the to-do as text: "2d" every two days, "1w" every week, "1w:1,4" every week on Monday and
 * Thursday (0 = Sunday), "1m" every month, "1m:10" every month on the 10th, "1y" every year.
 */
export const TASK_REPEAT_UNITS = ["d", "w", "m", "y"] as const;
export type TaskRepeatUnit = (typeof TASK_REPEAT_UNITS)[number];

export interface TaskRepeat {
  every: number;
  unit: TaskRepeatUnit;
  /** Weekly: the days it is due, 0 = Sunday … 6 = Saturday; empty for "a week after". */
  weekdays: number[];
  /** Monthly: the day of the month it is due (the last day for shorter months); null for "a month after". */
  monthDay: number | null;
}

/** The choices offered first in a to-do's menu; others are made in its "Custom" dialog. */
export const TASK_REPEAT_CHOICES = ["1d", "1w", "1m", "1y"] as const;

/** The rule a to-do's `repeat` attribute holds, or null when it doesn't repeat (or holds something else). */
export function parseTaskRepeat(value: unknown): TaskRepeat | null {
  if (typeof value !== "string") return null;
  const m = /^([1-9]\d?)([dwmy])(?::(\d{1,2}(?:,\d{1,2}){0,6}))?$/.exec(value);
  if (!m) return null;
  const unit = m[2] as TaskRepeatUnit;
  const list = m[3] ? m[3].split(",").map(Number) : [];
  if (list.length && unit !== "w" && unit !== "m") return null;
  if (unit === "w" && list.some((d) => d > 6)) return null;
  if (unit === "m" && (list.length > 1 || list.some((d) => d < 1 || d > 31))) return null;
  return {
    every: Number(m[1]),
    unit,
    weekdays: unit === "w" ? [...new Set(list)].sort((a, b) => a - b) : [],
    monthDay: unit === "m" && list.length ? list[0]! : null,
  };
}

/** The text kept on the to-do for a rule. */
export function taskRepeatString(r: TaskRepeat): string {
  const every = Math.min(99, Math.max(1, Math.round(r.every)));
  if (r.unit === "w" && r.weekdays.length) return `${every}w:${[...new Set(r.weekdays)].sort((a, b) => a - b).join(",")}`;
  if (r.unit === "m" && r.monthDay) return `${every}m:${r.monthDay}`;
  return `${every}${r.unit}`;
}

const DAY_MS = 86_400_000;
/** Days as numbers, counted from 1970-01-01. In UTC, where every day is as long as any other. */
const dayNumber = (year: number, month: number, day: number) => new Date(0).setUTCFullYear(year, month - 1, day) / DAY_MS;
/** To-dos know the days of the years 1 to 9999: "0001-01-01" to "9999-12-31". */
const FIRST_DAY = dayNumber(1, 1, 1);
const LAST_DAY = dayNumber(9999, 12, 31);
const dayText = (day: number) => (day >= FIRST_DAY && day <= LAST_DAY ? new Date(day * DAY_MS).toISOString().slice(0, 10) : null);

const STORED_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d)?$/;

/**
 * The day of a date as a page stores it, "2026-11-20" or "2026-11-20T09:00"; null for anything else, and for a day the
 * calendar doesn't have. Two such days compare as text as they do in the calendar.
 */
export function storedDay(date: unknown): string | null {
  const [, year, month, day] = (typeof date === "string" && STORED_DATE.exec(date)) || [];
  const text = `${year}-${month}-${day}`;
  return dayText(dayNumber(Number(year), Number(month), Number(day))) === text ? text : null;
}

/**
 * The day a to-do checked on `from` unchecks: the next day it is due, strictly after `from` (a day, "2026-11-11").
 * `from` is the day it was checked, or its date when that is later (checked early, it waits for the time after).
 * Null when there is none: `from` is no day of the calendar, or the next day would be after the year 9999.
 */
export function nextTaskDay(repeat: TaskRepeat, from: string): string | null {
  const day = storedDay(from);
  if (!day) return null;
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const start = dayNumber(y, m, d);
  const n = repeat.every;
  /** A day some months on: on `dayOfMonth`, or the last day of a shorter month. */
  const monthsOn = (months: number, dayOfMonth: number) => Math.min(dayNumber(y, m + months, dayOfMonth), dayNumber(y, m + months + 1, 0));
  switch (repeat.unit) {
    case "d":
      return dayText(start + n);
    case "w": {
      if (!repeat.weekdays.length) return dayText(start + 7 * n);
      // Weeks start on Monday. What is left of the week of `from`, then the week n weeks on, which has every weekday.
      const monday = start - ((new Date(start * DAY_MS).getUTCDay() + 6) % 7);
      for (const week of [0, n]) {
        for (let i = 0; i < 7; i++) {
          const next = monday + week * 7 + i;
          if (next > start && repeat.weekdays.includes((i + 1) % 7)) return dayText(next);
        }
      }
      return null;
    }
    case "m": {
      if (!repeat.monthDay) return dayText(monthsOn(n, d));
      // Later in the month of `from`, or else n months on.
      const inMonth = monthsOn(0, repeat.monthDay);
      return dayText(inMonth > start ? inMonth : monthsOn(n, repeat.monthDay));
    }
    case "y":
      return dayText(monthsOn(12 * n, d));
  }
}

/** A weekday's name, 0 = Sunday, in the interface language. */
export function weekdayName(day: number, width: "long" | "short" = "long", locale = currentLocale()) {
  // 2023-01-01 was a Sunday.
  return new Date(Date.UTC(2023, 0, 1 + day)).toLocaleDateString(intlLocale(locale), { weekday: width, timeZone: "UTC" });
}

/** "Every week", "Every 2 weeks on Monday and Thursday", "Every month on the 10th": how a to-do repeats, in words. */
export function taskRepeatLabel(repeat: TaskRepeat, locale = currentLocale()): string {
  const key = { d: "task.repeatDays", w: "task.repeatWeeks", m: "task.repeatMonths", y: "task.repeatYears" } as const;
  const every = tIn(locale, key[repeat.unit], { count: repeat.every });
  if (repeat.unit === "w" && repeat.weekdays.length) {
    // Monday first.
    const days = [...repeat.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => weekdayName(d, "long", locale));
    const labels = typeof Intl.ListFormat === "function" ? new Intl.ListFormat(intlLocale(locale), { type: "conjunction" }).format(days) : days.join(", ");
    return tIn(locale, "task.repeatOnDays", { every, days: labels });
  }
  if (repeat.unit === "m" && repeat.monthDay) return tIn(locale, "task.repeatOnMonthDay", { every, day: repeat.monthDay });
  return every;
}
