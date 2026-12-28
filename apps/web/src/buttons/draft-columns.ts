import { cellFromText, type DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { canControl, hiddenProperties } from "@nibloft/shared/show-when";

/**
 * The columns that a new row with these texts wouldn't show, by the conditions of its database. The texts are templates: what
 * one that decides will be is known only for plain ones, and a condition on another hides nothing. A column that has a text stays.
 */
export function hiddenInDraft(
  document: Pick<PresentationDocument, "properties"> | null | undefined,
  properties: readonly DatabaseProperty[],
  texts: Readonly<Record<string, string>>,
): Set<string> {
  if (!document) return new Set();
  const cells: Record<string, unknown> = {};
  const unknown = new Set<string>();
  for (const property of properties) {
    const text = texts[property.id]?.trim();
    if (!text || !canControl(property.type)) continue;
    const cell = text.includes("{{") ? undefined : cellFromText(property.type, text, { now: new Date(), userId: "" });
    // People by their name or as "me": who that is, the server finds out.
    if (cell === undefined || property.type === "person") unknown.add(property.id);
    else if (property.type === "checkbox" || property.type === "relation") cells[property.id] = cell;
    else {
      const ids = [cell].flat().map((name) => {
        const option = String(name).toLowerCase();
        return property.config.options?.find((entry) => entry.id === name || entry.name.toLowerCase() === option)?.id;
      });
      if (ids.includes(undefined)) unknown.add(property.id);
      else cells[property.id] = ids;
    }
  }
  const known = Object.fromEntries(Object.entries(document.properties).filter(([id, when]) => !unknown.has(when.propertyId) && !texts[id]?.trim()));
  return hiddenProperties({ properties: known }, properties, cells);
}
