import type { PresentationDocument } from "./presentation.js";
import type { ShowWhen } from "./when-schema.js";

/** Conditions of the presentation document, for one row. Without a schema, and nothing that databases.ts can't import. */

/** Types of columns a condition may ask about. */
export const CONTROLLING_TYPES = ["select", "status", "multi_select", "relation", "person", "checkbox"] as const;
export const canControl = (type: string) => (CONTROLLING_TYPES as readonly string[]).includes(type);

export type Cells = Readonly<Record<string, unknown>>;

/**
 * Whether a condition holds for a row. `type`: that of its controlling column, undefined when the column is gone. A column that
 * is gone, or whose type can't control anything, gives `gone`: true in the app, so that nothing disappears without a way back,
 * false on public pages. A cell that isn't there is empty.
 */
export function conditionHolds(when: ShowWhen, type: string | undefined, values: Cells, gone: boolean): boolean {
  if (type === undefined || !canControl(type)) return gone;
  const value = values[when.propertyId];
  // A checkbox never touched has no cell: it is not ticked.
  if (type === "checkbox") return when.isAnyOf.includes(String(value === true));
  return (Array.isArray(value) ? value : [value]).some((entry) => typeof entry === "string" && when.isAnyOf.includes(entry));
}

/** The condition of a column, that holds everywhere. */
export const conditionOf = (document: Pick<PresentationDocument, "properties">, id: string) =>
  Object.hasOwn(document.properties, id) ? document.properties[id] : undefined;

/** The columns of a row that their own condition hides, on every page, in tables and in forms. A title is always shown. */
export function hiddenProperties(
  document: Pick<PresentationDocument, "properties"> | null | undefined,
  properties: readonly { id: string; type: string }[],
  values: Cells,
  gone = true,
): Set<string> {
  const hidden = new Set<string>();
  if (!document) return hidden;
  const types = new Map(properties.map((property) => [property.id, property.type]));
  for (const { id, type } of properties) {
    const when = conditionOf(document, id);
    if (when && type !== "title" && !conditionHolds(when, types.get(when.propertyId), values, gone)) hidden.add(id);
  }
  return hidden;
}
