import { space, typography } from "../../design/tokens";
import type { CalendarMode } from "../model/calendar";

export type CalendarMetrics = {
  cellWidth: number;
  /** A week's height in the month grid. */
  rowHeight: number;
  headerHeight: number;
  entryHeight: number;
  entryFont: number;
  /** Days as a list (largest text sizes, narrow panes): a grid cell would be too small to read. */
  agenda: boolean;
  /** The month's weeks don't fit the pane: the grid scrolls. */
  scrolls: boolean;
};

const ENTRY_GAP = 2;
const CELL_PADDING = space[1];
/** Narrower days than this become a list: a title no longer fits next to a time. */
const MIN_CELL_WIDTH = 88;
/** Text this large (iOS accessibility sizes) lists the days. */
export const AGENDA_SCALE = 1.6;

/** The sizes of the calendar's grid in a pane, at a text size; the grid starts `gridTop` below the pane's top. */
export function calendarLayout(size: { width: number; height: number }, gridTop: number, weeks: number, scale: number, mode: CalendarMode): CalendarMetrics {
  const grown = Math.min(Math.max(scale, 1), 1.5);
  const entryFont = Math.round(typography.cardMeta.size * grown);
  const entryHeight = Math.max(28, Math.round(entryFont * 1.35 + 10));
  const headerHeight = Math.max(28, Math.round(entryFont + 14));
  const cellWidth = size.width / 7;
  const agenda = scale >= AGENDA_SCALE || cellWidth < MIN_CELL_WIDTH;
  const weekdays = Math.round(typography.cardMeta.size * grown * 1.3 + 2 * space[1]);
  const available = Math.max(0, size.height - gridTop - weekdays);
  // A week shows at least its day, one row and "+N more".
  const least = 2 * CELL_PADDING + headerHeight + 2 * (entryHeight + ENTRY_GAP);
  const rowHeight = mode === "week" ? available : Math.max(least, Math.floor(available / Math.max(1, weeks)));
  return { cellWidth, rowHeight, headerHeight, entryHeight, entryFont, agenda, scrolls: mode === "month" && rowHeight * weeks > available + 1 };
}

/** How many rows a day of the month grid shows before "+N more". */
export function cellCapacity({ rowHeight, headerHeight, entryHeight }: Pick<CalendarMetrics, "rowHeight" | "headerHeight" | "entryHeight">) {
  return Math.max(1, Math.floor((rowHeight - 2 * CELL_PADDING - headerHeight) / (entryHeight + ENTRY_GAP)));
}

/** The rows a day shows: all of them when they fit, else one place fewer, for "+N more". */
export function shownInCell(count: number, capacity: number) {
  return count <= capacity ? count : Math.max(0, capacity - 1);
}
