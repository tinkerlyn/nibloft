import type { Slot } from "./window";

export type GridKey = "up" | "down" | "left" | "right" | "tab" | "backtab" | "return" | "escape";
export type GridPosition = { slot: number; column: number };

export function nextCell(from: GridPosition, key: GridKey, slots: number, columns: number, slotAt: (i: number) => Slot | undefined): GridPosition {
  if (!columns || !slots || key === "escape") return from;
  const delta = key === "left" || key === "backtab" ? -1 : key === "right" || key === "tab" ? 1 : 0;
  const vertical = key === "up" ? -1 : key === "down" || key === "return" ? 1 : 0;
  let slot = from.slot + vertical;
  let column = from.column + delta;
  let step = vertical;
  if (key === "tab" && column === columns) {
    column = 0;
    slot++;
    step = 1;
  }
  if (key === "backtab" && column === -1) {
    column = columns - 1;
    slot--;
    step = -1;
  }
  if (column < 0 || column >= columns) return from;
  while (slot >= 0 && slot < slots) {
    if (slotAt(slot)?.kind === "row") return { slot, column };
    if (!step) break;
    slot += step;
  }
  return from;
}
