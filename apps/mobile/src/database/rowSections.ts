import { cellHasValue, type CellValue, type DatabaseProperty, type PropertiesView } from "../reuse/database";
import { arrangePage, resolveLayout } from "../reuse/presentation";
import type { SectionFolds } from "./presentation/folds";
import type { RowArrangement } from "./model";

/** The property somebody is at. `hidden`: whether they opened it among the hidden ones. */
export type EditedProperty = { propertyId: string; hidden: boolean };

export type RowSection = {
  /** Under which it is kept as folded. "more": the last one, with the properties that stand in no section. */
  key: string;
  /** "": the name of its kind. */
  title: string;
  headed: boolean;
  folded: boolean;
  properties: DatabaseProperty[];
  /** The first of a tab, on a page with several: its name, which stands above it. This page has them all, one after the other. */
  tab?: { name: string; number: number };
};

type Input = {
  document: RowArrangement["document"];
  folds: SectionFolds;
  /** The columns that came with the row, in the database's order. */
  properties: readonly DatabaseProperty[];
  values: Readonly<Record<string, CellValue | undefined>>;
  /** What this page shows of what the arrangement leaves. */
  view: PropertiesView;
  edited?: EditedProperty;
  /** Columns with another place on the page: neither listed nor counted. */
  elsewhere?: (propertyId: string) => boolean;
};

/**
 * What the page of a row lists of its properties, as on the web (`RowProperties` there): the sections, and the hidden ones for
 * "2 hidden properties · show". Without an arrangement it is one section without a heading, in the database's order. Whoever is
 * at a property finds it where it was until they leave it.
 */
export function rowSections({ document, folds, properties, values, view, edited, elsewhere }: Input) {
  const arranged = arrangePage({ document, properties, values, elsewhere, keep: edited && !edited.hidden ? edited.propertyId : null });
  const byId = new Map(properties.map((property) => [property.id, property]));
  // Filled in among the hidden ones, it stays there until that is done, though it may show above by now.
  const heldBelow = edited?.hidden ? edited.propertyId : undefined;
  let leftOut = 0;
  const tabs = resolveLayout(document, properties, values)?.tabs ?? [];
  const tabOf = (id: string | null) => {
    const has = (tab: (typeof tabs)[number]) =>
      [...tab.main, ...tab.side].some((section) => section.kind === "properties" && (id === null || section.id === id));
    return id === null ? tabs.findLastIndex(has) : tabs.findIndex(has);
  };
  let above = -1;
  const sections = arranged.sections.flatMap(({ id, title, headed, folded, propertyIds }): RowSection[] => {
    const own = propertyIds.filter((propertyId) => propertyId !== heldBelow);
    const shown = own
      .map((propertyId) => byId.get(propertyId)!)
      .filter((property) => view === "all" || edited?.propertyId === property.id || (view === "filled" && cellHasValue(property, values[property.id])));
    leftOut += own.length - shown.length;
    const key = id ?? "more";
    if (!shown.length) return [];
    const at = tabs.length > 1 ? tabOf(id) : -1;
    const tab = at >= 0 && at !== above ? { name: tabs[at]!.name, number: at + 1 } : undefined;
    above = at;
    return [{ key, title, headed, folded: headed && (folds[key] ?? folded), properties: shown, ...(tab && { tab }) }];
  });
  const below = new Set(arranged.hidden.map(({ propertyId }) => propertyId));
  if (heldBelow) below.add(heldBelow);
  // In the database's order, whatever hides them: a field that changes its place loses the focus. "None" leaves nothing.
  const hidden = properties.filter(({ id }) => below.has(id) && (view !== "hidden" || id === heldBelow));
  return { sections, hidden, leftOut };
}
