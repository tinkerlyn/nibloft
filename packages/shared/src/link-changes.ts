import { z } from "zod";
import type { CellValue } from "./databases.js";

/** The most entries somebody can give a relation cell. */
export const MAX_LINKED_ROWS = 500;

/**
 * A change of a relation cell: the rows to link and those to unlink, in place of the whole list. Whoever writes a list
 * writes it as they last saw it, so two people who link at the same moment lose one link. Two changes both apply. See
 * docs/TRACKER_CONTRACTS.md, "Writing links".
 */
export interface LinkChange {
  /** Linked at the end, those that aren't there yet. Named under `remove` too: linked anew, at the end. */
  add?: string[];
  /** Those that aren't there are no error. */
  remove?: string[];
}

const ids = z.array(z.string().min(1).max(64));
/** A cell can have more than `MAX_LINKED_ROWS` entries through its other side, and all of them can be taken out at once. */
export const linkChangeSchema = z.strictObject({ add: ids.max(MAX_LINKED_ROWS).optional(), remove: ids.max(MAX_LINKED_ROWS * 10).optional() });

/** What a cell is written with: a value, or for a relation the entries that change. */
export type CellInput = CellValue | LinkChange;

export const isLinkChange = (value: unknown): value is LinkChange =>
  typeof value === "object" && value !== null && !Array.isArray(value) && ("add" in value || "remove" in value);

/** The entries once these are added and removed: the others keep their places, new ones come last. */
export function changedLinks(entries: readonly string[], { add = [], remove = [] }: LinkChange): string[] {
  const gone = new Set(remove);
  return [...new Set([...entries.filter((id) => !gone.has(id)), ...add])];
}

/** The value of a cell once this is written into it. */
export function writtenCell(value: CellValue | undefined, input: CellInput): CellValue {
  if (!isLinkChange(input)) return input;
  const entries = changedLinks((value as string[] | null | undefined) ?? [], input);
  return entries.length ? entries : null;
}

/** Two inputs for the same cell as one, the second made after the first. */
export function joinedInput(first: CellInput | undefined, second: CellInput): CellInput {
  if (first === undefined || !isLinkChange(second)) return second;
  if (!isLinkChange(first)) return writtenCell(first, second);
  return {
    add: changedLinks(first.add ?? [], second),
    remove: [...new Set([...(first.remove ?? []), ...(second.remove ?? [])])],
  };
}

/** What of a change isn't touched by a later one, or null when nothing is. A later list replaces all of it. */
export function changeWithout(change: LinkChange, later: CellInput): LinkChange | null {
  if (!isLinkChange(later)) return null;
  const touched = new Set([...(later.add ?? []), ...(later.remove ?? [])]);
  const [add, remove] = [change.add, change.remove].map((list) => (list ?? []).filter((id) => !touched.has(id)));
  return add!.length || remove!.length ? { add, remove } : null;
}
