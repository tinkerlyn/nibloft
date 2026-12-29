import { cellHasValue, type CellValue, type PropertyType } from "./databases.js";
import type { LayoutHeader, PresentationDocument, PresentationLayout, PresentationSection, PropertyShow, ShowWhen } from "./presentation.js";
import { conditionHolds, hiddenProperties, type Cells } from "./show-when.js";

export { canControl, conditionHolds, CONTROLLING_TYPES, hiddenProperties } from "./show-when.js";

/**
 * What the page of a row shows of its columns: the presentation document evaluated for the cells of one row. The one place
 * that knows it, for the web's row page, tables and forms, the server's public pages and the iPad. No schema is loaded here
 * (that is presentation.ts), so it costs the start of an app little.
 *
 * The cells are those the reader gets: a link to a row they can't read isn't among them, and counts for nothing.
 */

type Column = { id: string; type: PropertyType };

export type PropertiesSection = Extract<PresentationSection, { kind: "properties"; items: unknown }>;
export const isPropertiesSection = (section: PresentationSection): section is PropertiesSection => section.kind === "properties";
export const layoutSections = (layout: PresentationLayout): PresentationSection[] => layout.tabs.flatMap((tab) => [...tab.main, ...tab.side]);

/** The header of a page whose layout says nothing of it. */
export const STANDARD_HEADER: LayoutHeader = { icon: "above", cover: true, pinned: [] };
export const headerOf = (layout: PresentationLayout | null | undefined): LayoutHeader => layout?.header ?? STANDARD_HEADER;

/** The layout of a row: the first whose condition holds, else the one without a condition. Null: the standard page. */
export function resolveLayout(
  document: PresentationDocument | null | undefined,
  properties: readonly { id: string; type: string }[],
  values: Cells,
  gone = true,
): PresentationLayout | null {
  const layouts = document?.layouts ?? [];
  const holds = (when: ShowWhen) => conditionHolds(when, properties.find(({ id }) => id === when.propertyId)?.type, values, gone);
  return layouts.find(({ when }) => when && holds(when)) ?? layouts.find(({ when }) => !when) ?? null;
}

/**
 * Why a column isn't among those shown. "condition": its own one doesn't hold. "section": that of its section doesn't.
 * "never" and "empty": how its section shows it (never, or only with a value).
 */
export type HiddenReason = "condition" | "section" | "never" | "empty";

export interface ArrangedSection {
  /** Null: the last section, "More", with the columns that stand in no section. */
  id: string | null;
  /** "": the name of its kind, in the reader's language. */
  title: string;
  folded: boolean;
  /** Whether a line with its title stands above it. A single section without a title is a plain list. */
  headed: boolean;
  propertyIds: string[];
}
export interface PageArrangement {
  /** Those with something to show. */
  sections: ArrangedSection[];
  /** The columns shown under the title, in the order of the header. They stand in their section too, and are hidden with it. */
  pinned: string[];
  /** In the order of `properties`: for the line "n hidden properties" and what it opens. */
  hidden: { propertyId: string; reason: HiddenReason }[];
}

export interface ArrangeInput {
  document: PresentationDocument | null | undefined;
  /** The layout of the document to use, if it isn't the one that `resolveLayout` finds now: while somebody edits, the page keeps it. */
  layout?: PresentationLayout | null;
  /** The columns the reader gets, in the database's order. */
  properties: readonly Column[];
  /** Columns that aren't listed here, nor counted as hidden: they have another place on the page. Conditions still ask about them. */
  elsewhere?: (propertyId: string) => boolean;
  /** The cells of the row, by column. */
  values: Cells;
  /** What a condition gives whose column is gone (`conditionHolds`). */
  gone?: boolean;
  /** Whether a column is filled, if the cells don't say it. */
  hasValue?: (property: Column) => boolean;
  /** A column that is being edited: it stays where it is until the edit has ended, whatever would hide it. */
  keep?: string | null;
}

export function arrangePage(input: ArrangeInput): PageArrangement {
  const { document, properties, elsewhere, values, gone = true, keep } = input;
  const hasValue = input.hasValue ?? ((property: Column) => cellHasValue(property, values[property.id] as CellValue | undefined));
  const columns = new Map(properties.filter(({ id, type }) => type !== "title" && !elsewhere?.(id)).map((property) => [property.id, property]));
  const types = new Map(properties.map(({ id, type }) => [id, type]));
  const holds = (when: ShowWhen | undefined) => !when || conditionHolds(when, types.get(when.propertyId), values, gone);
  const conditional = hiddenProperties(document, properties, values, gone);
  const layout = input.layout === undefined ? resolveLayout(document, properties, values, gone) : input.layout;

  const reasons = new Map<string, HiddenReason>();
  const placed = new Set<string>();
  const reasonFor = (property: Column, section: boolean, show: PropertyShow): HiddenReason | null => {
    if (property.id === keep) return null;
    if (conditional.has(property.id)) return "condition";
    if (!section) return "section";
    if (show === "never") return "never";
    return show === "filled" && !hasValue(property) ? "empty" : null;
  };
  /** Those of `ids` that show; the others go to the hidden ones. */
  const showing = (items: { propertyId: string; show: PropertyShow }[], section = true) =>
    items.flatMap(({ propertyId, show }) => {
      const property = columns.get(propertyId);
      // Deleted, or not for this reader.
      if (!property || placed.has(propertyId)) return [];
      placed.add(propertyId);
      const reason = reasonFor(property, section, show);
      if (reason) reasons.set(propertyId, reason);
      return reason ? [] : [propertyId];
    });

  const shown: Omit<ArrangedSection, "headed">[] = [];
  for (const section of layout ? layoutSections(layout) : [])
    if (isPropertiesSection(section))
      shown.push({ id: section.id, title: section.title, folded: section.folded, propertyIds: showing(section.items, holds(section.when)) });
  const rest = [...columns.keys()].filter((id) => !placed.has(id)).map((propertyId) => ({ propertyId, show: "always" as const }));
  shown.push({ id: null, title: "", folded: false, propertyIds: showing(rest) });

  const sections = shown.filter(({ propertyIds }) => propertyIds.length);
  return {
    sections: sections.map((section) => ({ ...section, headed: sections.length > 1 || section.folded || !!section.title })),
    pinned: headerOf(layout).pinned.filter((id) => columns.has(id) && !reasons.has(id)),
    hidden: properties.flatMap(({ id }) => {
      const reason = reasons.get(id);
      return reason ? [{ propertyId: id, reason }] : [];
    }),
  };
}
