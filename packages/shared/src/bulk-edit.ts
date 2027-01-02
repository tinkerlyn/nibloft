import { z } from "zod";
import type { DatabaseProperty, PropertyType } from "./databases.js";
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
