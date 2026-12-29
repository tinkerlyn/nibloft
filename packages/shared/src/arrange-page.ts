import { conditionsOf } from "./narrow-database.js";
import { headerOf, isPropertiesSection, layoutSections, STANDARD_HEADER, type PropertiesSection } from "./page-arrangement.js";
import type { LayoutHeader, PresentationDocument, PresentationLayout, PresentationSection, PropertyShow, ShowWhen } from "./presentation.js";
import { canControl, conditionOf } from "./show-when.js";

/**
 * The steps of the editor "Customise page", on the presentation document: each gives a new document and changes nothing else in it,
 * so what this editor doesn't show (other layouts, tabs, kinds of sections, columns deleted since) is saved as it was.
 *
 * It arranges one layout: the one without a condition. Its sections are those with properties, in the order of the page, over
 * all of its tabs. For the web and the iPad (C6.3). Ids of new things are the caller's to make.
 *
 * The iPad's editor shows the sections as one list, without the two columns of the page. The steps it takes name no column:
 * then a section stays in the column it is in as long as its new place touches that, and all others stay where they are.
 */

type Column = { id: string; type: string };
/** The two columns of the page. */
export type PageColumn = "main" | "side";
export const PAGE_COLUMNS = ["main", "side"] as const satisfies readonly PageColumn[];

const newSection = (id: string, title = ""): PropertiesSection => ({ id, kind: "properties", title, folded: false, items: [] });
const newLayout = (ids: () => string, section?: PropertiesSection): PresentationLayout => ({
  id: ids(),
  name: "",
  tabs: [{ id: ids(), name: "", main: section ? [section] : [], side: [] }],
});

export const arrangedLayout = (document: PresentationDocument): PresentationLayout | undefined => document.layouts.find(({ when }) => !when);
export const arrangedSections = (document: PresentationDocument): PropertiesSection[] => {
  const layout = arrangedLayout(document);
  return layout ? layoutSections(layout).filter(isPropertiesSection) : [];
};
/** Those in one of the page's columns. */
export const sectionsIn = (document: PresentationDocument, column: PageColumn): PropertiesSection[] =>
  (arrangedLayout(document)?.tabs ?? []).flatMap((tab) => tab[column].filter(isPropertiesSection));
export const arrangedHeader = (document: PresentationDocument): LayoutHeader => headerOf(arrangedLayout(document));
/** Every column the layout gives a place: in a section, or under the title. */
export const placedColumns = (document: PresentationDocument): string[] => [
  ...arrangedSections(document).flatMap(({ items }) => items.map(({ propertyId }) => propertyId)),
  ...arrangedHeader(document).pinned,
];

/** What the editor starts with: the page as it is, all columns in one section. Those added later stand under "More". */
export function startDocument(properties: readonly Column[], newId: () => string): PresentationDocument {
  const section = newSection(newId());
  const items = properties.filter(({ type }) => type !== "title").map(({ id }) => ({ propertyId: id, show: "always" as const }));
  return { format: 1, layouts: [newLayout(newId, { ...section, items })], properties: {} };
}

/**
 * Without columns that have a place of their own on the page (the links): no section lists them, none is pinned and no condition is on them.
 * What was set for one before it became a link would else hide it in tables for good, as the editor doesn't show it.
 */
export function withoutColumns(document: PresentationDocument, elsewhere: (propertyId: string) => boolean): PresentationDocument {
  const placed = placedColumns(document).some(elsewhere);
  const limited = Object.keys(document.properties).some(elsewhere);
  if (!placed && !limited) return document;
  const properties = Object.fromEntries(Object.entries(document.properties).filter(([id]) => !elsewhere(id)));
  return withSections(
    withHeader({ ...document, properties }, { ...arrangedHeader(document), pinned: arrangedHeader(document).pinned.filter((id) => !elsewhere(id)) }),
    arrangedSections(document).map((section) => ({ ...section, items: section.items.filter(({ propertyId }) => !elsewhere(propertyId)) })),
  );
}

/** The columns in no section, in the database's order. */
export function unplaced<T extends Column>(document: PresentationDocument, properties: readonly T[]): T[] {
  const placed = new Set(arrangedSections(document).flatMap(({ items }) => items.map(({ propertyId }) => propertyId)));
  return properties.filter(({ id, type }) => type !== "title" && !placed.has(id));
}

/** Changes every list of sections in the layout. */
function inLists(document: PresentationDocument, next: (sections: PresentationSection[]) => PresentationSection[]): PresentationDocument {
  const layouts = document.layouts.map((layout) =>
    layout.when ? layout : { ...layout, tabs: layout.tabs.map((tab) => ({ ...tab, main: next(tab.main), side: next(tab.side) })) },
  );
  return { ...document, layouts };
}

/** Puts as many sections, in this order, where the layout's sections with properties stand. */
function withSections(document: PresentationDocument, sections: readonly PropertiesSection[]): PresentationDocument {
  const queue = [...sections];
  return inLists(document, (list) => list.map((section) => (isPropertiesSection(section) ? queue.shift()! : section)));
}

const change = (document: PresentationDocument, id: string, next: (section: PropertiesSection) => PropertiesSection) =>
  withSections(
    document,
    arrangedSections(document).map((section) => (section.id === id ? next(section) : section)),
  );

/** The layout's lists of sections, tab by tab, the main column before the side one. */
const listsOf = (layout: PresentationLayout) => layout.tabs.flatMap(({ main, side }) => [main, side]);
const withLists = (document: PresentationDocument, lists: readonly PresentationSection[][]): PresentationDocument => {
  const next = lists[Symbol.iterator]();
  return inLists(document, () => next.next().value!);
};
const inserted = <T>(list: readonly T[], at: number, entry: T): T[] => [...list.slice(0, at), entry, ...list.slice(at)];
const replaced = <T>(list: readonly T[], at: number, entry: T): T[] => list.map((one, index) => (index === at ? entry : one));
/** -1: none. */
const lastAt = <T>(list: readonly T[], test: (entry: T, at: number) => boolean) => list.reduce((found, entry, at) => (test(entry, at) ? at : found), -1);
const hasProperties = (list: readonly PresentationSection[]) => list.some(isPropertiesSection);
/** After the last section with properties, or first where there is none. */
const appended = (list: readonly PresentationSection[], section: PropertiesSection) => inserted(list, lastAt(list, isPropertiesSection) + 1, section);
/** Which of the lists is meant by a column: the last of them that has a section with properties, else that of the first tab. */
const listFor = (lists: readonly PresentationSection[][], column: PageColumn) => {
  const side = column === "side" ? 1 : 0;
  return Math.max(
    lastAt(lists, (list, at) => at % 2 === side && hasProperties(list)),
    side,
  );
};
const withLayout = (document: PresentationDocument, newId: () => string) =>
  arrangedLayout(document) ? document : { ...document, layouts: [...document.layouts, newLayout(newId)] };

/** After the last one, or the last one of a column. */
export function addSection(document: PresentationDocument, newId: () => string, title = "", column?: PageColumn): PresentationDocument {
  const section = newSection(newId(), title);
  const from = withLayout(document, newId);
  const lists = listsOf(arrangedLayout(from)!);
  const at = column ? listFor(lists, column) : Math.max(lastAt(lists, hasProperties), 0);
  return withLists(from, replaced(lists, at, appended(lists[at]!, section)));
}
export const renameSection = (document: PresentationDocument, id: string, title: string) => change(document, id, (section) => ({ ...section, title }));
export const foldSection = (document: PresentationDocument, id: string, folded: boolean) => change(document, id, (section) => ({ ...section, folded }));
/** Its properties are then under "More". */
export const deleteSection = (document: PresentationDocument, id: string) =>
  inLists(document, (list) => list.filter((section) => !isPropertiesSection(section) || section.id !== id));
/** Before the section `before`, or last. `column`: in that column of the page, where it is last if `before` isn't there. */
export function moveSection(document: PresentationDocument, id: string, before: string | null, column?: PageColumn): PresentationDocument {
  const layout = arrangedLayout(document);
  const lists = layout ? listsOf(layout) : [];
  const from = lists.findIndex((list) => list.some((section) => isPropertiesSection(section) && section.id === id));
  if (from < 0 || id === before) return document;
  const all = lists.flatMap((list, at) => list.filter(isPropertiesSection).map((section) => ({ section, at })));
  const moved = all.find(({ section }) => section.id === id)!.section;
  const others = all.filter(({ section }) => section !== moved);
  const found = others.findIndex(({ section }) => section.id === before);
  const next = found < 0 ? others.length : found;
  const beside = [others[next], others[next - 1]].flatMap((entry) => (entry ? [entry.at] : []));
  const to = column ? listFor(lists, column) : beside.includes(from) ? from : (beside[0] ?? from);

  const order = others.flatMap(({ section, at }) => (at === to ? [section] : []));
  const place = order.findIndex((section) => section.id === before);
  order.splice(place < 0 ? order.length : place, 0, moved);
  // Sections of other kinds keep their places among them.
  if (to === from) {
    const queue = [...order];
    return withLists(
      document,
      replaced(
        lists,
        to,
        lists[to]!.map((section) => (isPropertiesSection(section) ? queue.shift()! : section)),
      ),
    );
  }
  const at = lists[to]!.findIndex((section) => section.id === before);
  const target = at < 0 ? appended(lists[to]!, moved) : inserted(lists[to]!, at, moved);
  const source = lists[from]!.filter((section) => section !== moved);
  return withLists(document, replaced(replaced(lists, from, source), to, target));
}

const withHeader = (document: PresentationDocument, header: LayoutHeader): PresentationDocument => {
  const standard = !header.pinned.length && header.icon === STANDARD_HEADER.icon && header.cover === STANDARD_HEADER.cover;
  const layouts = document.layouts.map((layout) => {
    if (layout.when) return layout;
    const { header: _former, ...rest } = layout;
    return standard ? rest : { ...rest, header };
  });
  return { ...document, layouts };
};
/** The icon and the cover. A header like the standard one isn't stored. */
export const setHeader = (document: PresentationDocument, header: Partial<LayoutHeader>, newId: () => string) =>
  withHeader(withLayout(document, newId), { ...arrangedHeader(document), ...header });

/** The pinned columns that are still there: what somebody sees and orders. Changing them leaves out those deleted since. */
export const pinnedColumns = (document: PresentationDocument, properties: readonly Column[]): string[] =>
  arrangedHeader(document).pinned.filter((id) => properties.some((property) => property.id === id));
/** Under the title, before the property `before` or last; also one that is there already. `max`: how many fit. */
export function pinProperty(
  document: PresentationDocument,
  properties: readonly Column[],
  propertyId: string,
  before: string | null,
  { max, newId }: { max: number; newId: () => string },
): PresentationDocument {
  const pinned = pinnedColumns(document, properties).filter((id) => id !== propertyId);
  if (propertyId === before || pinned.length >= max) return document;
  const at = pinned.indexOf(before ?? "");
  return setHeader(document, { pinned: inserted(pinned, at < 0 ? pinned.length : at, propertyId) }, newId);
}
export const unpinProperty = (document: PresentationDocument, properties: readonly Column[], propertyId: string) =>
  withHeader(document, { ...arrangedHeader(document), pinned: pinnedColumns(document, properties).filter((id) => id !== propertyId) });
export function stepPinned(document: PresentationDocument, properties: readonly Column[], propertyId: string, step: Step): PresentationDocument {
  const pinned = pinnedColumns(document, properties);
  const at = pinned.indexOf(propertyId);
  const other = pinned[at + step];
  if (at < 0 || !other) return document;
  return withHeader(document, { ...arrangedHeader(document), pinned: replaced(replaced(pinned, at, other), at + step, propertyId) });
}

const isLinks = ({ kind }: PresentationSection) => kind === "links";
/** The column with the row's links. A layout that doesn't name them has them under the properties of the main one. */
export const linksColumn = (document: PresentationDocument): PageColumn =>
  arrangedLayout(document)?.tabs.some(({ side }) => side.some(isLinks)) ? "side" : "main";
/** Moves the links to a column, where they stand last. In the main one they need no section of their own. */
export function placeLinks(document: PresentationDocument, column: PageColumn, newId: () => string): PresentationDocument {
  if (linksColumn(document) === column) return document;
  const from = withLayout(document, newId);
  const lists = listsOf(arrangedLayout(from)!).map((list) => list.filter((section) => !isLinks(section)));
  if (column === "main") return withLists(from, lists);
  return withLists(from, replaced(lists, 1, [...lists[1]!, { id: newId(), kind: "links" as const, title: "", folded: false }]));
}

/** Into a section, before the property `before` or last. `sectionId` null: under "More", in the database's order. */
export function moveProperty(document: PresentationDocument, propertyId: string, sectionId: string | null, before: string | null = null): PresentationDocument {
  if (propertyId === before) return document;
  const sections = arrangedSections(document);
  const item = sections.flatMap(({ items }) => items).find((entry) => entry.propertyId === propertyId) ?? { propertyId, show: "always" as const };
  return withSections(
    document,
    sections.map((section) => {
      const items = section.items.filter((entry) => entry.propertyId !== propertyId);
      if (section.id === sectionId) {
        const at = items.findIndex((entry) => entry.propertyId === before);
        items.splice(at < 0 ? items.length : at, 0, item);
      }
      return { ...section, items };
    }),
  );
}

/** Whether there is a place one step up (-1) or down (1). */
export type Step = -1 | 1;

export function stepSection(document: PresentationDocument, id: string, step: Step): PresentationDocument {
  const ids = arrangedSections(document).map((section) => section.id);
  const to = ids.indexOf(id) + step;
  if (!ids.includes(id) || to < 0 || to >= ids.length) return document;
  return moveSection(document, id, step < 0 ? ids[to]! : (ids[to + 1] ?? null));
}

/** One place up or down where the editor shows both columns: from the end of the main one to the start of the side one, and back. */
export function stepSectionInColumns(document: PresentationDocument, id: string, step: Step): PresentationDocument {
  const [main, side] = PAGE_COLUMNS.map((column) => sectionsIn(document, column).map((section) => section.id)) as [string[], string[]];
  const column = side.includes(id) ? "side" : "main";
  const ids = column === "side" ? side : main;
  const to = ids.indexOf(id) + step;
  if (!ids.includes(id)) return document;
  if (to >= 0 && to < ids.length) return moveSection(document, id, step < 0 ? ids[to]! : (ids[to + 1] ?? null), column);
  if (step > 0) return column === "main" ? moveSection(document, id, side[0] ?? null, "side") : document;
  return column === "side" ? moveSection(document, id, null, "main") : document;
}

/**
 * One place up or down as the editor lists them, from one section into the next. "More" is the last; there a property has no
 * place of its own, so that down leads into it and up out of it.
 */
export function stepProperty(document: PresentationDocument, properties: readonly Column[], propertyId: string, step: Step): PresentationDocument {
  const known = new Set(properties.map(({ id }) => id));
  const lists = arrangedSections(document).map(({ id, items }) => ({
    id,
    ids: items.flatMap((item) => (known.has(item.propertyId) ? [item.propertyId] : [])),
  }));
  const at = lists.findIndex(({ ids }) => ids.includes(propertyId));
  if (at < 0) {
    const last = lists.at(-1);
    return step < 0 && last ? moveProperty(document, propertyId, last.id) : document;
  }
  const { id, ids } = lists[at]!;
  const from = ids.indexOf(propertyId);
  const to = from + step;
  if (to >= 0 && to < ids.length) return moveProperty(document, propertyId, id, step < 0 ? ids[to]! : (ids[to + 1] ?? null));
  if (step < 0) return at > 0 ? moveProperty(document, propertyId, lists[at - 1]!.id) : document;
  const next = lists[at + 1];
  return next ? moveProperty(document, propertyId, next.id, next.ids[0] ?? null) : moveProperty(document, propertyId, null);
}

export const showProperty = (document: PresentationDocument, propertyId: string, show: PropertyShow) =>
  withSections(
    document,
    arrangedSections(document).map((section) => ({
      ...section,
      items: section.items.map((item) => (item.propertyId === propertyId ? { ...item, show } : item)),
    })),
  );

/** The condition of a column, everywhere. Null: none. */
export function limitProperty(document: PresentationDocument, propertyId: string, when: ShowWhen | null): PresentationDocument {
  const { [propertyId]: _former, ...others } = document.properties;
  return { ...document, properties: when ? { ...others, [propertyId]: when } : others };
}
export const limitSection = (document: PresentationDocument, id: string, when: ShowWhen | null) =>
  change(document, id, ({ when: _former, ...section }) => ({ ...section, ...(when && { when }) }));

/** Whether something in the document depends on this column: it can then have no condition itself. */
export const controlsSomething = (document: PresentationDocument, propertyId: string) => conditionsOf(document).some((when) => when.propertyId === propertyId);
/** The columns that a condition can ask about. `forProperty`: the column it is for. */
export const controllingColumns = <T extends Column>(document: PresentationDocument, properties: readonly T[], forProperty?: string): T[] =>
  properties.filter(({ id, type }) => canControl(type) && id !== forProperty && !conditionOf(document, id));
