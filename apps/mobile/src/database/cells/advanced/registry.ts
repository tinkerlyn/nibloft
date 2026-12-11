import type { CellValue, MessageKey } from "../../../reuse/database";

export const advancedCells: ReadonlySet<string> = new Set(["date", "person", "file", "relation"]);

export function scopedCellReason(type: string, scoped: boolean): MessageKey | undefined {
  return scoped && advancedCells.has(type) ? "mobileDatabase.sharedRow" : undefined;
}

export function linkChoice(value: CellValue, id: string, limit: number): string[] | null | undefined {
  const ids = (value as string[] | null) ?? [];
  if (ids.includes(id)) {
    const remaining = ids.filter((entry) => entry !== id);
    return remaining.length ? remaining : null;
  }
  if (limit === 1) return [id];
  if (ids.length >= limit) return;
  return [...ids, id];
}
