import { featuresUsing, type DatabaseProperty, type MessageKey, type PropertyType, type SeveralEntries } from "../../reuse/database";
import type { Translate } from "../../sidebar/model";

export const typeLabel = (type: PropertyType, t: Translate) => t(`type.${type}` as MessageKey);

/** A question about a column, followed by what else ends with it: its settings, and the features that use it. As on the web. */
export function withUse(property: DatabaseProperty, question: string, t: Translate, ...ends: string[]) {
  const features = featuresUsing(property).map((feature) => t(`property.usedBy.${feature}`));
  return [question, ...ends, features.length ? t("property.usedBy", { features: features.join(", ") }) : ""].filter(Boolean).join("\n\n");
}

/** A row's title, marked if it is a template or in the trash. */
export function severalEntriesTitle({ title, template, trashed }: SeveralEntries["rows"][number], t: Translate) {
  const marks = [template && t("template.mark"), trashed && t("trash.title")].filter(Boolean).join(", ");
  return (title.trim() || t("common.untitled")) + (marks && ` (${marks})`);
}

/** The rows with more than one entry, one a line. */
export function severalEntriesLines({ total, rows }: SeveralEntries, t: Translate) {
  const lines = rows.map((row) => `${severalEntriesTitle(row, t)}: ${row.entries}`);
  return total > rows.length ? [...lines, t("property.oneEntryMore", { count: total - rows.length })] : lines;
}
