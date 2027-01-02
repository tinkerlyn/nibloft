import { z } from "zod";
import type { DatabaseProperty, DatabaseRow, PropertyType, SelectOption } from "./databases.js";
import { isOffered, orderedOptions } from "./offered-options.js";
import { holdsOne } from "./property-meanings.js";

/** Changing many rows at once (`POST /api/databases/:id/rows/bulk`). See docs/TRACKER_CONTRACTS.md, "Changing many rows". */

/** In one request. One operation can have several requests. */
export const BULK_ROWS_MAX = 500;
/** More rows than this, and people are told before they start that automations run for each of them. */
export const BULK_AUTOMATIONS_TOLD = 100;

/**
 * Columns whose cells hold one value that means the same in every row. Lists are added to and taken from, and links change other
 * rows: both are for later. The title and the key of a project are of one row alone.
 */
const ONE_VALUE: readonly PropertyType[] = ["text", "number", "currency", "percent", "date", "select", "status", "checkbox", "url", "email", "phone"];
export const isBulkColumn = (property: Pick<DatabaseProperty, "type" | "config">): boolean =>
  (ONE_VALUE.includes(property.type) || (property.type === "person" && holdsOne(property))) && !property.config.meaning?.includes("number.key");

/** The columns that can be changed in many rows, the status and the person responsible first: those have a button of their own. */
export function bulkColumns({ properties, limits }: { properties: DatabaseProperty[]; limits?: { fixed?: string[] } }) {
  const columns = properties.filter((prop) => isBulkColumn(prop) && !limits?.fixed?.includes(prop.id));
  const first = (type: DatabaseProperty["type"], meaning: "task.status" | "task.assignee") =>
    columns.find((prop) => prop.type === type && prop.config.meaning?.includes(meaning)) ?? columns.find((prop) => prop.type === type);
  const own = [first("status", "task.status"), first("person", "task.assignee")].filter((prop) => prop !== undefined);
  return { own, others: columns.filter((prop) => !own.includes(prop)) };
}

export interface BulkOption extends SelectOption {
  /** What is sent: its name where several have it, as each row then gets the one offered there. */
  value: string;
  /** Rows that no option of this name is offered in. */
  without: number;
}

/** The options offered in any of these rows, those of one name as one. */
export function bulkOptions(prop: DatabaseProperty, properties: DatabaseProperty[], rows: Pick<DatabaseRow, "values">[]): BulkOption[] {
  const named = new Map<string, SelectOption[]>();
  for (const option of orderedOptions(prop)) {
    const name = option.name.toLowerCase();
    named.set(name, [...(named.get(name) ?? []), option]);
  }
  return [...named.values()].flatMap((same) => {
    const without = same.some(({ when }) => !when) ? 0 : rows.filter(({ values }) => !same.some((option) => isOffered(option, { properties, values }))).length;
    const shown = same.find((option) => rows.some(({ values }) => isOffered(option, { properties, values }))) ?? same[0]!;
    return without < rows.length ? [{ ...shown, value: same.length > 1 ? shown.name : shown.id, without }] : [];
  });
}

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

export const bulkEditInput = z.strictObject({
  /**
   * Made by whoever sends it. The same one again, with the same values, goes on where it stopped: a row that it decided about isn't
   * touched again. So more rows than fit into one request are several requests with one id.
   */
  operation: z.string().regex(/^[\w-]{8,64}$/),
  /** Rows by id or key. */
  ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_ROWS_MAX),
  /** As in a change of one row: by column, its value; null empties the cell. */
  values: z.record(z.string(), z.unknown()).refine((values) => Object.keys(values).length > 0),
});
export type BulkEditInput = z.input<typeof bulkEditInput>;

/** What became of one row. `unchanged`: it had these values already. `reason` is the code of the error a change of this row alone gets, `message` its words. */
export type BulkResult = { id: string } & ({ result: "changed" | "unchanged" | "not_found" } | { result: "refused"; reason: string; message: string });
/** One for each id that was sent, in that order, and nothing of any other row. */
export interface BulkEditAnswer {
  rows: BulkResult[];
}
