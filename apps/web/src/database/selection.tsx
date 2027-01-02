import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { t, type DatabaseRow } from "@nibloft/shared";

/**
 * What is selected in a view of a database and which row has the focus: one model for tables, lists, boards and the cards of
 * phones, for changing many rows and for the keyboard.
 */

/** A row where a view shows it: with several values, one row is in several groups. */
export interface Spot {
  id: string;
  group?: string;
}
export interface Picked {
  selected: ReadonlySet<string>;
  /** The last one picked: a range goes from there. */
  focus: Spot | null;
}
export const NOTHING_PICKED: Picked = { selected: new Set(), focus: null };

/**
 * A row is picked, or let go if it was. As a range, all from the one picked before it follow: those `spots` has in between,
 * the rows of the view in the order they are shown.
 */
export function pick({ selected, focus }: Picked, spot: Spot, spots: () => Spot[], range: boolean): Picked {
  const takes = !selected.has(spot.id);
  let among = [spot];
  if (range && focus) {
    const shown = spots();
    const at = ({ id, group }: Spot) => shown.findIndex((other) => other.id === id && other.group === group);
    const [from, to] = [at(focus), at(spot)].sort((a, b) => a - b) as [number, number];
    if (from >= 0) among = shown.slice(from, to + 1);
  }
  const next = new Set(selected);
  for (const { id } of among) {
    if (takes) next.add(id);
    else next.delete(id);
  }
  return { selected: next, focus: spot };
}

const NO_ROWS: DatabaseRow[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

/**
 * The selection of a view. Only rows that the view has (`rows`) count, and that can be changed (`can`): one that a filter
 * leaves out after a change is nobody's to change unseen. `of` is the view: another one starts with nothing selected.
 */
export function useRowSelection(of: string, rows: DatabaseRow[], can: (row: DatabaseRow) => boolean, spots: () => Spot[]) {
  const [state, setState] = useState({ of, picked: NOTHING_PICKED });
  // While a change of them is under way, or its result is shown: rows can leave the view by it.
  const [held, hold] = useState(false);
  const { picked } = state.of === of ? state : { picked: NOTHING_PICKED };
  const set = (change: (now: Picked) => Picked) => setState((now) => ({ of, picked: change(now.of === of ? now.picked : NOTHING_PICKED) }));
  const chosen = useMemo(() => (picked.selected.size ? rows.filter((row) => picked.selected.has(row.id)) : NO_ROWS), [picked.selected, rows]).filter(can);
  const key = chosen.map(({ id }) => id).join();
  const ids = useMemo(() => (key ? new Set(key.split(",")) : NO_IDS), [key]);
  return {
    /** In the order of the view. */
    rows: chosen,
    ids,
    spots,
    held,
    hold,
    pick: (spot: Spot, range = false) => set((now) => pick({ ...now, selected: ids }, spot, spots, range)),
    all: () => set(({ focus }) => ({ selected: new Set(spots().map(({ id }) => id)), focus })),
    clear: () => set(() => NOTHING_PICKED),
  };
}
export type RowSelection = ReturnType<typeof useRowSelection>;

/** From a box to the bar with what can be done: on the keyboard, all the rows after it would be on the way. */
const toBar = (from: HTMLElement) => from.closest("[data-selectable]")?.querySelector<HTMLElement>("[data-selection-bar] button")?.focus();
/** And back, when the bar goes: to where the focus was, or if that is gone to the first box of the view, not to the top of the page. */
export const backToBox = (from: HTMLElement, before: HTMLElement | null) =>
  (before?.isConnected ? before : from.closest("[data-selectable]")?.querySelector<HTMLElement>("input[data-select-row]"))?.focus({ preventScroll: true });

/** The box that selects a row. Shift and a click, or Shift and Space, take all rows since the last one. Enter goes to the bar, Escape lets go of all. */
export function SelectBox({
  title,
  checked,
  onPick,
  onClear,
  className = "",
}: {
  title: string;
  checked: boolean;
  onPick: (range: boolean) => void;
  onClear: () => void;
  className?: string;
}) {
  return (
    <label
      data-print-hide
      // The card or line around it opens its row.
      onClick={(e) => e.stopPropagation()}
      // Shift and a click would select the texts in between.
      onMouseDown={(e: MouseEvent) => e.shiftKey && e.preventDefault()}
      className={`flex shrink-0 items-center justify-center ${className}`}
    >
      <input
        type="checkbox"
        data-select-row
        aria-label={t("table.selectRow", { title: title || t("common.untitled") })}
        className={`h-3.5 w-3.5 accent-blue-600 focus-visible:opacity-100 pointer-coarse:h-4 pointer-coarse:w-4 ${checked ? "" : "opacity-0 group-hover:opacity-60 group-hover/card:opacity-60 group-hover/line:opacity-60 pointer-coarse:opacity-50"}`}
        checked={checked}
        onChange={(e) => onPick(!!(e.nativeEvent as unknown as MouseEvent | undefined)?.shiftKey)}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === "Enter") toBar(e.currentTarget);
          else if (e.key === "Escape") onClear();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
    </label>
  );
}
