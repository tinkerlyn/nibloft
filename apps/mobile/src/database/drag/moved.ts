import { useState } from "react";
import type { CellValue } from "../../reuse/database";
import type { WindowRow } from "../table/window";

/*
 * A row that was let go somewhere stays there: until the copy on this iPad has been written and read again, what is on
 * screen is what was read before, with the row where it was dropped.
 */

/** The rows of each list on screen (a column of a board, a group of a table), by their place in it. */
export type Lists<K> = ReadonlyMap<K, ReadonlyMap<number, WindowRow>>;
export type Moved<K> = {
  item: WindowRow;
  /** The cells that take it to another list, as they are written. */
  values?: Record<string, CellValue>;
  from: K;
  to: K;
  /** Its place in the list it leaves, for when it has been scrolled away. */
  at?: number;
  /** Its place among the others in the list it goes to, and the one right above, which still tells when others come or go. */
  index: number;
  above?: string;
  /** With its sub-items, which go along. */
  length: number;
};

const placeOf = (list: ReadonlyMap<number, WindowRow> | undefined, id: string | undefined) => {
  for (const [index, { row }] of list ?? []) if (row.row.id === id) return index;
};

/** Where a row let go in a gap of a list is among the others there. None in the gaps on its own two sides. */
export function placeAmong(
  list: ReadonlyMap<number, WindowRow> | undefined,
  gap: number,
  id: string,
  own: { at?: number; length: number } | undefined,
): Pick<Moved<unknown>, "index" | "above"> | undefined {
  const length = own?.length ?? 1;
  const at = placeOf(list, id) ?? own?.at;
  const inside = at !== undefined && gap >= at && gap <= at + length;
  if (own && inside) return;
  const start = inside ? at : gap;
  return { index: at !== undefined && start > at ? start - length : start, above: list?.get(start - 1)?.row.row.id };
}

/** The lists with the row where it was let go. None once the copy has it in the other list: there, a sort can have its say. */
export function withMoved<K>(lists: Lists<K>, moved: Moved<K>): { lists: Lists<K>; joins: boolean } | undefined {
  const { item, from, to, length } = moved;
  const id = item.row.row.id;
  const other = from !== to;
  const [found, there] = [placeOf(lists.get(from), id), other ? placeOf(lists.get(to), id) : undefined];
  if (other && found === undefined && there !== undefined) return;
  const at = found ?? moved.at;
  const live = (at !== undefined && found === at && lists.get(from)?.get(at)) || item;
  const without = (list: ReadonlyMap<number, WindowRow> | undefined, start: number | undefined, length: number) => {
    const rest = new Map<number, WindowRow>();
    for (const [index, row] of list ?? []) {
      if (start === undefined || index < start) rest.set(index, row);
      else if (index >= start + length) rest.set(index - length, row);
    }
    return rest;
  };
  const next = new Map(lists);
  next.set(from, without(lists.get(from), at, length));
  const rest = other ? without(lists.get(to), there, 1) : next.get(from)!;
  const above = moved.above === undefined ? undefined : placeOf(rest, moved.above);
  const index = above === undefined ? moved.index : above + 1;
  const target = new Map<number, WindowRow>();
  for (const [place, row] of rest) target.set(place < index ? place : place + length, row);
  target.set(index, moved.values ? { ...live, row: { ...live.row, row: { ...live.row.row, values: { ...live.row.row.values, ...moved.values } } } } : live);
  for (let step = 1; step < length; step++) {
    const along = at === undefined ? undefined : lists.get(from)?.get(at + step);
    if (along) target.set(index + step, along);
  }
  next.set(to, target);
  return { lists: next, joins: there === undefined };
}

/** Groups with one row less in the one it left, and one more in the one it joined. */
export const recount = <G extends { key: string; count: number }>(groups: G[], from: string | undefined, to: string | undefined): G[] =>
  groups.map((group) =>
    group.key === from ? { ...group, count: Math.max(0, group.count - 1) } : group.key === to ? { ...group, count: group.count + 1 } : group,
  );

/** The rows let go that the copy doesn't have in their new place yet, and how to add one. What comes back takes it out. */
export function useMoved<K>() {
  const [moves, setMoves] = useState<readonly Moved<K>[]>([]);
  const show = (moved: Moved<K>) => {
    setMoves((moves) => [...moves, moved]);
    return () => setMoves((moves) => moves.filter((move) => move !== moved));
  };
  return [moves, show] as const;
}
