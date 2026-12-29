import { placeBeside, placeInGap } from "../ordering";
import type { RowPlace } from "../../reuse/database";
import type { makeLayout, WindowRow } from "../table/window";

type Source = ReturnType<typeof makeLayout>;
/** Where a dragged row is among the lines of a table or a list. */
export type RowSpot = {
  /** The line under the finger, and whether the finger is on its upper half. */
  slot: number;
  before: boolean;
  /** The group it is over; undefined without groups. */
  group?: string;
  /** Whether it is on a row, and not on the title of a group. */
  row: boolean;
};

/** The line under a point of the content. Above the first line and below the last one it is those. */
export function rowSpotAt(source: Source, y: number, rowHeight: number): RowSpot | undefined {
  if (!source.count) return;
  let slot = Math.max(0, Math.min(source.count - 1, Math.floor(y / rowHeight)));
  let before = y < (slot + 0.5) * rowHeight;
  // The sums of a table, or of a group, are below its last row.
  if (source.slotAt(slot)?.kind === "summary") {
    slot--;
    before = false;
  }
  const at = source.slotAt(slot);
  if (!at || at.kind === "summary") return;
  return at.kind === "group" ? { slot, before: false, group: at.group.key, row: false } : { slot, before, group: at.group, row: true };
}

/** The lines a group takes, with its title. */
export function groupLines(source: Source, key: string): { start: number; end: number } | undefined {
  const title = source.segments.findIndex(({ supplement }) => supplement?.kind === "group" && supplement.group.key === key);
  if (title < 0) return;
  const rest = source.segments.slice(title + 1).findIndex(({ supplement }) => supplement?.kind === "group");
  const last = source.segments[rest < 0 ? source.segments.length - 1 : title + rest]!;
  return { start: source.segments[title]!.start, end: last.end };
}

/**
 * The place for a row let go there. A table puts it beside the row under the finger, as on the web, and so does a list with
 * sub-items; other lists put it in the gap. `missing`: the row it would go beside isn't loaded.
 */
export function rowDropPlace(
  source: Source,
  rows: ReadonlyMap<number, WindowRow>,
  spot: RowSpot,
  dragged: { id: string; slot: number; group?: string },
  beside: boolean,
): { place?: RowPlace } | "missing" | undefined {
  const moves = spot.group !== dragged.group;
  const at = source.slotAt(spot.slot);
  const offset = at?.kind === "row" ? at.offset + (spot.before ? 0 : 1) : 0;
  const from = source.slotAt(dragged.slot);
  const own = !moves && from?.kind === "row" ? from.offset : undefined;
  const id = (index: number) => {
    const line = source.positionOf(index, spot.group);
    return line < 0 ? undefined : rows.get(line)?.row.row.id;
  };
  const gap = placeInGap({ rows: id, index: offset }, own, moves);
  const target = rows.get(spot.slot);
  if (!beside || !spot.row) return gap;
  if (!target) return "missing";
  // In a tree the lines above and below can be of other parents: only the row itself says where it goes.
  const tree = target.row.depth > 0 || target.row.childCount > 0;
  if (!tree && !gap) return;
  const place = placeBeside(dragged.id, target.row, spot.before);
  return place && { place };
}
