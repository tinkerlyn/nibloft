import { dateOf, type CalendarMode } from "../model/calendar";

/** Upper-cases the first letter, as the web's title does (`first-letter:uppercase`). */
const capital = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** The calendar's title: "December 2026" for a month, "14 Dec – 20 Dec 2026" for a week. Web: `CalendarGrid`. */
export function calendarTitle(language: string, mode: CalendarMode, anchor: string, days: readonly string[]) {
  if (mode === "month") return capital(dateOf(anchor).toLocaleDateString(language, { month: "long", year: "numeric" }));
  const first = dateOf(days[0]!).toLocaleDateString(language, { day: "numeric", month: "short" });
  const last = dateOf(days[days.length - 1]!).toLocaleDateString(language, { day: "numeric", month: "short", year: "numeric" });
  return capital(`${first} – ${last}`);
}

export const weekdayNames = (language: string, days: readonly string[]) =>
  days.slice(0, 7).map((day) => dateOf(day).toLocaleDateString(language, { weekday: "short" }));

/** "Saturday, 19 December 2026": how a day is named to VoiceOver, as the web's day cells are. */
export const fullDay = (language: string, day: string) =>
  dateOf(day).toLocaleDateString(language, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** "Dec 19, 2026": a day where the full name would not fit, as the timeline's range and its largest-text list show it. */
export const mediumDay = (language: string, day: string) => dateOf(day).toLocaleDateString(language, { day: "numeric", month: "short", year: "numeric" });

/** "19 December": the day in "Add a row on…" and "Moved to…", as on the web. */
export const shortDay = (language: string, day: string) => dateOf(day).toLocaleDateString(language, { day: "numeric", month: "long" });

/** A stored time (a value with more than a day) as hours and minutes in the language. Web: `timeOf`. */
export function timeText(language: string, iso: string | null | undefined) {
  if (!iso || iso.length <= 10) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
}
