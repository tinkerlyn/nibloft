import { z } from "zod";

/** The form of a condition, for the page of a row (presentation.ts) and for the options of a column (databases.ts). */

const id = z.string().min(1).max(64);

/**
 * One condition over one column: it holds when the cell contains at least one of these. Ids of options, rows or people; for a
 * checkbox "true" or "false". An empty cell never meets it.
 */
export const showWhenSchema = z.strictObject({
  propertyId: id,
  isAnyOf: z
    .array(id)
    .min(1)
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type ShowWhen = z.infer<typeof showWhenSchema>;
