import { hitTarget, typography } from "../../design/tokens";
import { daysBetween, TIMELINE_SCALE, type TimelineScale } from "../../reuse/database";
import { AGENDA_SCALE } from "../calendar/layout";

export type TimelineMetrics = {
  /** Width of a day. */
  px: number;
  /** Days shown at a time. */
  span: number;
  /** The row list beside the bars. */
  titleWidth: number;
  rowHeight: number;
  barHeight: number;
  headerHeight: number;
  /** Text inside the timeline, already sized for the text size setting (up to what a bar can hold). */
  font: number;
  /** At the largest text sizes: rows as full lines with their dates, no bars. */
  agenda: boolean;
};

/** Below this width a bar shows its title after it, as on the web; below `RESIZABLE` it has no ends to drag. */
export const WIDE_BAR = 72;
export const RESIZABLE_BAR = 28;

/** Sizes of a timeline in a pane `width` wide, for a scale and a text size. */
export function timelineLayout(width: number, scale: TimelineScale, fontScale: number): TimelineMetrics {
  const { px, span } = TIMELINE_SCALE[scale];
  const grown = Math.min(Math.max(fontScale, 1), 1.5);
  const font = Math.round(typography.cardMeta.size * grown);
  const rowHeight = Math.max(hitTarget.min, Math.round(font * 1.35 + 20));
  const titleWidth = Math.round(Math.min(Math.max(width * 0.3, 120), 220 * grown));
  return {
    px,
    span,
    titleWidth,
    rowHeight,
    barHeight: rowHeight - 12,
    headerHeight: Math.round(2 * (font * 1.3) + 12),
    font,
    agenda: fontScale >= AGENDA_SCALE,
  };
}

/** A bar's left edge and width from the first day shown, for the days it covers. */
export function barBox(from: string, range: readonly [string, string], px: number) {
  return { left: daysBetween(from, range[0]) * px, width: Math.max(px, (daysBetween(range[0], range[1]) + 1) * px) };
}
