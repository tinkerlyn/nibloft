import { dependencyRoute, type TimelineDependency } from "../../reuse/database";

/** A bar on screen: its line (slot index) and its ends, in the timeline's content coordinates. */
export type BarSpot = { index: number; left: number; right: number };

/** One straight piece of an arrow, as a box in the coordinates of the line of the row it starts from. */
export type ArrowSegment = { left: number; top: number; width: number; height: number };

export type TimelineArrow = {
  key: string;
  late: boolean;
  segments: ArrowSegment[];
  /** The tip, where the arrow meets the start of the bar of the row waiting. */
  tip: { x: number; y: number };
};

export const ARROW_STROKE = 1.5;

/**
 * Dependency arrows between the bars on screen, grouped by the row they start from: drawn as native lines by that
 * row's line, offset by its position. Only bars both shown are joined, as on the web.
 */
export function timelineArrows(dependencies: readonly TimelineDependency[], bars: ReadonlyMap<string, BarSpot>, rowHeight: number) {
  const out = new Map<string, TimelineArrow[]>();
  for (const { from, to } of dependencies) {
    const a = bars.get(from);
    const b = bars.get(to);
    if (!a || !b || from === to) continue;
    const top = a.index * rowHeight;
    const route = dependencyRoute(a.right, top + rowHeight / 2, b.left, b.index * rowHeight + rowHeight / 2);
    const segments: ArrowSegment[] = [];
    for (let i = 1; i < route.points.length; i++) {
      const [x1, y1] = route.points[i - 1]!;
      const [x2, y2] = route.points[i]!;
      if (y1 === y2)
        segments.push({ left: Math.min(x1, x2), top: y1 - top - ARROW_STROKE / 2, width: Math.abs(x2 - x1) + ARROW_STROKE / 2, height: ARROW_STROKE });
      else segments.push({ left: x1 - ARROW_STROKE / 2, top: Math.min(y1, y2) - top, width: ARROW_STROKE, height: Math.abs(y2 - y1) });
    }
    const [x, y] = route.points[route.points.length - 1]!;
    const list = out.get(from) ?? [];
    list.push({ key: `${from}>${to}`, late: route.late, segments, tip: { x, y: y - top } });
    out.set(from, list);
  }
  return out;
}
