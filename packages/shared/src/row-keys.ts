import { z } from "zod";

/**
 * Keys of rows (WEB-12). The ID cell holds the number, which is what is sorted and compared; the key is written by the server
 * alone and travels beside the cells, in `keys`. See docs/TRACKER_CONTRACTS.md, "Row keys".
 */

const PROJECT_KEY = "[A-Z][A-Z0-9]{0,9}";

/** What a project gives its rows as prefix: 1 to 10 letters (A to Z) and digits, a letter first. Typed in any case. */
export const projectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(new RegExp(`^${PROJECT_KEY}$`));

export const rowKeySchema = z
  .string()
  .regex(new RegExp(`^${PROJECT_KEY}-[1-9]\\d{0,15}$`))
  .refine((key) => Number.isSafeInteger(Number(key.slice(key.indexOf("-") + 1))));

/** A row's present keys by the id of the ID column. Only columns with `numberBy`; absent when there is none. */
export const rowKeysSchema = z.record(z.string().min(1).max(64), rowKeySchema);
export type RowKeys = z.infer<typeof rowKeysSchema>;

/**
 * The text people see for an ID cell, everywhere. A key is shown whatever the settings say: public pages have the key and
 * not `numberBy`. Without one, a column that numbers its rows by project shows the bare number, never a made-up key, and any
 * other column its number after its own prefix. A text is finished already: rollups list the texts of keys.
 */
export function rowKeyText(config: { prefix?: string; numberBy?: unknown }, value: unknown, key?: string): string {
  if (key) return key;
  if (typeof value === "string") return value;
  if (typeof value !== "number") return "";
  return config.prefix && !config.numberBy ? `${config.prefix}-${value}` : String(value);
}
