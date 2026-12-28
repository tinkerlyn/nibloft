import { refusedKeySchema, type RefusedKey } from "@nibloft/shared/row-keys";

/** The keys of a file that can't be kept, as far as they are listed. */
export type RefusedKeys = { total: number; rows: RefusedKey[] };
export type { RefusedKey } from "@nibloft/shared/row-keys";
export { keyImportPreviewSchema, keyProblemText, type KeyImportPreview } from "@nibloft/shared/row-keys";

/** So many are listed; the count says how many there are. */
export const refusedKeysShown = 100;

export function refusedKeysOf(value: unknown): RefusedKeys {
  const rows = Array.isArray(value) ? value.flatMap((entry) => refusedKeySchema.safeParse(entry).data ?? []) : [];
  return { total: rows.length, rows: rows.slice(0, refusedKeysShown) };
}
