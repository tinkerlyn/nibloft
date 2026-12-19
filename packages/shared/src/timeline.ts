import type { DatabaseProperty, DatabaseRow, DateValue } from "./databases.js";
import { rowDays, shiftDate } from "./views.js";

/**
 * The rules of a database's timeline view, shared by the web and the iPad: scales, what moving a bar or one of its
 * ends saves, where a bar is drawn while it is dragged, the days labelled, and the dependency arrows between bars.
 */
export type TimelineScale = "day" | "week" | "month";
export const TIMELINE_SCALES: readonly TimelineScale[] = ["day", "week", "month"];

/** Width of a day (CSS pixels on the web, points on the iPad), and how many days the timeline shows at a time, by scale. */
export const TIMELINE_SCALE: Record<TimelineScale, { px: number; span: number }> = {
  day: { px: 36, span: 42 },
  week: { px: 14, span: 140 },
  month: { px: 4, span: 400 },
};

/** The first day shown when a timeline opens: a little before today. */
export const timelineStart = (today: string) => shiftDate(today, -7);
/** The first day shown after the previous (-1) or next (1) arrow: half a span back or forward. */
export const timelineStep = (from: string, scale: TimelineScale, step: -1 | 1) => shiftDate(from, step * Math.round(TIMELINE_SCALE[scale].span / 2));
/** The first day shown after "Today": today a sixth of the way in. */
export const timelineToday = (today: string, scale: TimelineScale) => shiftDate(today, -Math.round(TIMELINE_SCALE[scale].span / 6));

/** The days shown from `from`, one per day of the scale's span. */
export function timelineDays(from: string, scale: TimelineScale): string[] {
  return Array.from({ length: TIMELINE_SCALE[scale].span }, (_, i) => shiftDate(from, i));
}

/** Labelled days: every day (day scale), the first day of each week (weeks) or the first of each month (months). */
export function isTimelineTick(day: string, scale: TimelineScale, weekStartsOn: number): boolean {
  const d = new Date(`${day}T00:00:00`);
  return scale === "day" ? true : scale === "week" ? d.getDay() === weekStartsOn : d.getDate() === 1;
}

/** The first and last day a row's bar covers, or null without a date. */
export function timelineRange(prop: DatabaseProperty, row: DatabaseRow): [string, string] | null {
  const covered = rowDays(prop, row);
  return covered.length ? [covered[0]!, covered[covered.length - 1]!] : null;
}

/** A bar dragged as a whole ("move"), or by its start or its end. */
export type TimelineEdit = "move" | "start" | "end";

/**
 * The date a row gets once its bar moved by `delta` days, or one of its ends did; null when nothing changes. Times of
 * day are kept. An end moved onto or before the start leaves a one-day date; a start moved past the end is refused.
 */
export function timelineEditValue(value: DateValue | null | undefined, kind: TimelineEdit, delta: number): DateValue | null {
  if (!value || !delta) return null;
  const end = value.end ?? value.start;
  if (kind === "move") return { start: shiftDate(value.start, delta), end: value.end ? shiftDate(value.end, delta) : null };
  if (kind === "end") {
    const newEnd = shiftDate(end, delta);
    return { start: value.start, end: newEnd.slice(0, 10) <= value.start.slice(0, 10) ? null : newEnd };
  }
  const newStart = shiftDate(value.start, delta);
  if (newStart.slice(0, 10) > end.slice(0, 10)) return null;
  return { start: newStart, end: value.end && value.end.slice(0, 10) > newStart.slice(0, 10) ? value.end : null };
}

/** Where a bar covering `range` is drawn while it is dragged by `delta` days. */
export function timelineDragRange(range: [string, string], kind: TimelineEdit, delta: number): [string, string] {
  if (!delta) return range;
  const [first, last] = range;
  if (kind === "move") return [shiftDate(first, delta), shiftDate(last, delta)];
  if (kind === "end") return [first, shiftDate(last, delta) < first ? first : shiftDate(last, delta)];
  return [shiftDate(first, delta) > last ? last : shiftDate(first, delta), last];
}

/** A dependency between two rows shown: `from` blocks `to` (an arrow from the end of `from` to the start of `to`). */
export interface TimelineDependency {
  from: string;
  to: string;
}

/** The dependencies among rows, from the "Blocking" column: each row's arrows to the rows waiting on it. */
export function timelineDependencies(rows: readonly DatabaseRow[], blocksId: string): TimelineDependency[] {
  const out: TimelineDependency[] = [];
  for (const row of rows) {
    const v = row.values[blocksId];
    for (const id of Array.isArray(v) ? (v as string[]) : []) out.push({ from: row.id, to: id });
  }
  return out;
}

/**
 * The route of a dependency arrow from the right end of a bar (x1, y1) to the left end of another (x2, y2), as the
 * corners of a line of horizontal and vertical segments; and whether the row waiting starts before the one it waits
 * on ends (`late`, drawn red).
 */
export function dependencyRoute(x1: number, y1: number, x2: number, y2: number): { points: [number, number][]; late: boolean } {
  const points: [number, number][] =
    x2 - x1 >= 16
      ? [
          [x1, y1],
          [x1 + 8, y1],
          [x1 + 8, y2],
          [x2 - 1, y2],
        ]
      : // Not enough room: round the bars, between the two lines.
        [
          [x1, y1],
          [x1 + 8, y1],
          [x1 + 8, (y1 + y2) / 2],
          [x2 - 10, (y1 + y2) / 2],
          [x2 - 10, y2],
          [x2 - 1, y2],
        ];
  return { points, late: x2 < x1 - 1 };
}

/** The same route as an SVG path ("M x,y H x V y …"): its segments alternate, horizontal first. */
export function dependencyPath(points: readonly [number, number][]): string {
  return points.map(([x, y], i) => (i === 0 ? `M${x},${y}` : i % 2 ? `H${x}` : `V${y}`)).join(" ");
}
