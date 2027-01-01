import { cellHasValue, type CellValue, type PropertyType } from "./databases.js";
import type { KnownSection, LayoutHeader, PresentationDocument, PresentationLayout, PresentationSection, PropertyShow, ShowWhen } from "./presentation.js";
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

export type LayoutTab = PresentationLayout["tabs"][number];
const tabSections = ({ main, side }: LayoutTab) => [...main, ...side];
/** The tab with the page's text. A complete layout has one. */
export const textTab = (layout: PresentationLayout): LayoutTab =>
  layout.tabs.find((tab) => tabSections(tab).some(({ kind }) => kind === "text")) ?? layout.tabs[0]!;

/** The sections of the standard page that a layout stored for its properties alone doesn't name, in their order. */
export const STANDARD_KINDS = ["links", "text", "backlinks", "activity"] as const;

/**
 * A stored layout as the page shows it. One that names the text says what is on the page: what it leaves out is left out. One that
 * doesn't was made for the properties alone (all before C4.3, and those that an iPad of then still sends): the other sections
 * have their usual place, after what it has on its first tab.
 *
 * Properties that no section lists, and the hidden ones, stand with the last section of properties. So there is always one: above
 * the text, where a layout has none, or a reader gets none of them.
 */
export function completeLayout(layout: PresentationLayout): PresentationLayout {
  const sections = layoutSections(layout);
  const has = (kind: string) => sections.some((section) => section.kind === kind);
  const taken = new Set(sections.map(({ id }) => id));
  const idFor = (kind: string): string => (taken.has(kind) ? idFor(`${kind}-`) : kind);
  const missing = has("text") ? [] : STANDARD_KINDS.filter((kind) => !has(kind));
  if (!missing.length && has("properties")) return layout;
  const added = missing.map((kind): KnownSection => ({ id: idFor(kind), kind, title: "", folded: false }));
  const tabs = layout.tabs.map((tab, at) => (at ? tab : { ...tab, main: [...tab.main, ...added] }));
  if (!has("properties")) {
    const home = textTab({ ...layout, tabs });
    const properties: KnownSection = { id: idFor("properties"), kind: "properties", title: "", folded: false, items: [] };
    tabs[tabs.indexOf(home)] = { ...home, main: [properties, ...home.main] };
  }
  return { ...layout, tabs };
}

/** Whether a section is for a row: it has no condition, or that holds. The text has none. */
export const sectionApplies = (section: PresentationSection, properties: readonly { id: string; type: string }[], values: Cells, gone = true): boolean => {
  const when = (section as { when?: ShowWhen }).when;
  return !when || section.kind === "text" || conditionHolds(when, properties.find(({ id }) => id === when.propertyId)?.type, values, gone);
};

/**
 * The tabs a page offers: those with something to show for this row. `keep`: the open one, which stays until it is left, also when
 * its last value was just emptied. There is always the one with the text.
 */
export const shownTabs = (layout: PresentationLayout, shows: (section: PresentationSection) => boolean, keep?: string | null): LayoutTab[] =>
  layout.tabs.filter((tab) => tab.id === keep || tab === textTab(layout) || tabSections(tab).some(shows));

/** The header of a page whose layout says nothing of it. */
export const STANDARD_HEADER: LayoutHeader = { icon: "above", cover: true, pinned: [] };
export const headerOf = (layout: PresentationLayout | null | undefined): LayoutHeader => layout?.header ?? STANDARD_HEADER;

/**
 * The layout of a row: the first whose condition holds, else the one without a condition. Null: the standard page.
 *
 * A rule whose column is gone never holds, unlike other conditions: they show more then, but it would take all rows.
 */
export function resolveLayout(
  document: PresentationDocument | null | undefined,
  properties: readonly { id: string; type: string }[],
  values: Cells,
): PresentationLayout | null {
  const layouts = document?.layouts ?? [];
  const holds = (when: ShowWhen) => conditionHolds(when, properties.find(({ id }) => id === when.propertyId)?.type, values, false);
  return layouts.find(({ when }) => when && holds(when)) ?? layouts.find(({ when }) => !when) ?? null;
}

/**
 * Why a column isn't among those shown. "condition": its own one doesn't hold. "section": that of its section doesn't.
 * "never" and "empty": how its section shows it (never, or only with a value).
 */
export type HiddenReason = "condition" | "section" | "never" | "empty";

export interface ArrangedSection {
  /** Null: the last section, "More", with the columns that stand neither in a section nor in the header. */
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
  /** The columns shown under the title, in the order of the header. One that has a section stands there too, and is hidden with it. */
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
  const layout = input.layout === undefined ? resolveLayout(document, properties, values) : input.layout;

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
  const { pinned } = headerOf(layout);
  const rest = [...columns.keys()].filter((id) => !placed.has(id)).map((propertyId) => ({ propertyId, show: "always" as const }));
  // One that stands in the header and in no section has its place.
  shown.push({ id: null, title: "", folded: false, propertyIds: showing(rest).filter((id) => !pinned.includes(id)) });

  const sections = shown.filter(({ propertyIds }) => propertyIds.length);
  return {
    sections: sections.map((section) => ({ ...section, headed: sections.length > 1 || section.folded || !!section.title })),
    pinned: pinned.filter((id) => columns.has(id) && !reasons.has(id)),
    hidden: properties.flatMap(({ id }) => {
      const reason = reasons.get(id);
      return reason ? [{ propertyId: id, reason }] : [];
    }),
  };
}
