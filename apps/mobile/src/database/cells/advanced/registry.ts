import { holdsOne, type CellValue, type DatabaseProperty, type LinkChange, type MessageKey } from "../../../reuse/database";

export const advancedCells: ReadonlySet<string> = new Set(["date", "person", "file", "relation"]);

export function scopedCellReason(type: string, scoped: boolean): MessageKey | undefined {
  return scoped && advancedCells.has(type) ? "mobileDatabase.sharedRow" : undefined;
}

/** The most entries a person or relation cell takes. */
export const linkLimit = (prop: Pick<DatabaseProperty, "type" | "config">) => (holdsOne(prop) ? 1 : prop.type === "relation" ? 500 : 100);

/**
 * What an edit of a relation changes, for the queue to send in place of the list: nobody undoes a link made elsewhere in the
 * meantime, or one to a row that isn't shown. A cell with room for one entry is written whole when it gets another one.
 */
export function linkChange(prop: Pick<DatabaseProperty, "type" | "config">, before: CellValue, after: CellValue): LinkChange | undefined {
  if (prop.type !== "relation") return;
  const [had, has] = [before, after].map((value) => (Array.isArray(value) ? (value as string[]) : []));
  const add = has!.filter((id) => !had!.includes(id));
  const remove = had!.filter((id) => !has!.includes(id));
  if (holdsOne(prop) ? add.length : !add.length && !remove.length) return;
  return { ...(add.length && { add }), ...(remove.length && { remove }) };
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
