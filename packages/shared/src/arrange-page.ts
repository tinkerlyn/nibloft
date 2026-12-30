import { hasOptions, type PropertyType } from "./databases.js";
import { conditionsOf } from "./narrow-database.js";
import {
  completeLayout,
  headerOf,
  isPropertiesSection,
  layoutSections,
  STANDARD_HEADER,
  STANDARD_KINDS,
  type LayoutTab,
  type PropertiesSection,
} from "./page-arrangement.js";
import {
  PRESENTATION_MAX_LAYOUTS,
  PRESENTATION_MAX_SECTIONS,
  type KnownSection,
  type LayoutHeader,
  type PresentationDocument,
  type PresentationLayout,
  type PresentationSection,
  type PropertyShow,
  type ShowWhen,
  type ViewSection,
} from "./presentation.js";
import { canControl, conditionOf } from "./show-when.js";

/**
 * The steps of the editor "Customise page", on the presentation document: each gives a new document and changes nothing else in it,
 * so what this editor doesn't show (other layouts, tabs, kinds of sections, columns deleted since) is saved as it was.
 *
 * The steps arrange one layout: the one without a condition. For another one, `inLayout` gives them a document in which it is that.
 * For the web and the iPad (C6.3). Ids of new things are the caller's to make.
 *
 * The web's editor shows the tabs of the page with their two columns, and names a place in its steps (`Place`). The iPad's shows
 * the sections with properties as one list, over all tabs and columns, and names none: then a section stays in the column it is in as
 * long as its new place touches that, and all others stay where they are.
 */

type Column = { id: string; type: string };
/** The two columns of the page. */
export type PageColumn = "main" | "side";
export const PAGE_COLUMNS = ["main", "side"] as const satisfies readonly PageColumn[];
/** A column of one of the page's tabs. */
export type Place = { tab: string; column: PageColumn };

/** The kinds of sections of which a page has one, or none, that the web's editor lists beside those with properties. One more is added here and in `LayoutSlots`. */
export const SINGLE_KINDS = ["text", "links", "comments", "files", "backlinks", "activity"] as const;
export type SingleKind = (typeof SINGLE_KINDS)[number];
export type EditedSection = PropertiesSection | (Exclude<KnownSection, { kind: "properties" | "view" | "plugin" }> & { kind: SingleKind });
/** Whether the editor lists a section. Others stay where they are, and go along with their tab. */
export const isEdited = (section: PresentationSection): section is EditedSection =>
  isPropertiesSection(section) || (SINGLE_KINDS as readonly string[]).includes(section.kind);

export type { ViewSection };
export type PluginSection = Extract<KnownSection, { kind: "plugin" }>;
/** What the web's editor lists: beside those above, views and what plugins show. A page can have several of each. */
export type ListedSection = EditedSection | ViewSection | PluginSection;
export const isListed = (section: PresentationSection): section is ListedSection => isEdited(section) || section.kind === "view" || section.kind === "plugin";

const newSection = (id: string, title = ""): PropertiesSection => ({ id, kind: "properties", title, folded: false, items: [] });
const newSingle = (id: string, kind: SingleKind): EditedSection => ({ id, kind, title: "", folded: false });
/** The standard page: everything on it is named, so that what is missing later was taken away. */
const newLayout = (ids: () => string, section?: PropertiesSection): PresentationLayout => ({
  id: ids(),
  name: "",
  tabs: [{ id: ids(), name: "", main: [...(section ? [section] : []), ...STANDARD_KINDS.map((kind) => newSingle(ids(), kind))], side: [] }],
});

export const arrangedLayout = (document: PresentationDocument): PresentationLayout | undefined => document.layouts.find(({ when }) => !when);
export const arrangedSections = (document: PresentationDocument): PropertiesSection[] => {
  const layout = arrangedLayout(document);
  return layout ? layoutSections(layout).filter(isPropertiesSection) : [];
};
/** Those in one of the page's columns, over all tabs. */
export const sectionsIn = (document: PresentationDocument, column: PageColumn): PropertiesSection[] =>
  arrangedTabs(document).flatMap((tab) => tab[column].filter(isPropertiesSection));
export const arrangedTabs = (document: PresentationDocument): LayoutTab[] => arrangedLayout(document)?.tabs ?? [];
const allAt = (document: PresentationDocument, { tab, column }: Place): PresentationSection[] =>
  arrangedTabs(document).find(({ id }) => id === tab)?.[column] ?? [];
export const sectionsAt = (document: PresentationDocument, place: Place): EditedSection[] => allAt(document, place).filter(isEdited);
/** What the web's editor lists in a place. */
export const listedAt = (document: PresentationDocument, place: Place): ListedSection[] => allAt(document, place).filter(isListed);
/** Where a section stands. */
export function placeOf(document: PresentationDocument, id: string): Place | undefined {
  for (const tab of arrangedTabs(document))
    for (const column of PAGE_COLUMNS) if (tab[column].some((section) => section.id === id)) return { tab: tab.id, column };
}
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

/** With every section of the page in it: what an editor of the whole page starts with. */
export function completeDocument(document: PresentationDocument, newId: () => string): PresentationDocument {
  const from = withLayout(document, newId);
  return { ...from, layouts: from.layouts.map((layout) => (layout.when ? layout : completeLayout(layout))) };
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

/** The same for a section of any kind. */
const changeAny = (document: PresentationDocument, id: string, next: (section: ListedSection) => PresentationSection) =>
  inLists(document, (list) => list.map((section) => (section.id === id && isListed(section) ? next(section) : section)));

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
/** Which of the lists a place is. -1: its tab is gone. */
const listAt = (layout: PresentationLayout, { tab, column }: Place) => {
  const at = layout.tabs.findIndex(({ id }) => id === tab);
  return at < 0 ? -1 : at * 2 + (column === "side" ? 1 : 0);
};
const withLayout = (document: PresentationDocument, newId: () => string) =>
  arrangedLayout(document) ? document : { ...document, layouts: [...document.layouts, newLayout(newId)] };

/** After the last one, on the page or in a place; first in a place without one. */
export function addSection(document: PresentationDocument, newId: () => string, title = "", place?: Place): PresentationDocument {
  const section = newSection(newId(), title);
  if (place) return addAt(document, place, (list) => appended(list, section));
  const from = withLayout(document, newId);
  const lists = listsOf(arrangedLayout(from)!);
  const at = Math.max(lastAt(lists, hasProperties), 0);
  return withLists(from, replaced(lists, at, appended(lists[at]!, section)));
}
function addAt(document: PresentationDocument, place: Place, next: (list: readonly PresentationSection[]) => PresentationSection[]): PresentationDocument {
  const layout = arrangedLayout(document);
  const at = layout ? listAt(layout, place) : -1;
  if (at < 0) return document;
  const lists = listsOf(layout!);
  return withLists(document, replaced(lists, at, next(lists[at]!)));
}
/** A section of a kind that the page has once. Nothing is added where it is there already. */
export function addSingle(document: PresentationDocument, newId: () => string, kind: SingleKind, place: Place): PresentationDocument {
  const layout = arrangedLayout(document);
  return !layout || layoutSections(layout).some((section) => section.kind === kind)
    ? document
    : addAt(document, place, (list) => [...list, newSingle(newId(), kind)]);
}
/** A view of a database, last in a place. */
export const addView = (document: PresentationDocument, place: Place, view: Pick<ViewSection, "id" | "databaseId" | "viewId" | "within">) =>
  addAt(document, place, (list) => [...list, { kind: "view", title: "", folded: false, ...view }]);
/** Which of the view's rows a section shows: those that name the page in this column, or all (null). */
export const setWithin = (document: PresentationDocument, id: string, propertyId: string | null) =>
  changeAny(document, id, (section) => {
    if (section.kind !== "view") return section;
    const { within: _former, ...rest } = section as ViewSection;
    return { ...rest, ...(propertyId && { within: propertyId }) };
  });
/** The kinds that aren't on the page. */
export const missingKinds = (document: PresentationDocument): SingleKind[] => {
  const layout = arrangedLayout(document);
  return SINGLE_KINDS.filter((kind) => !layout || !layoutSections(layout).some((section) => section.kind === kind));
};
export const renameSection = (document: PresentationDocument, id: string, title: string) => changeAny(document, id, (section) => ({ ...section, title }));
export const foldSection = (document: PresentationDocument, id: string, folded: boolean) => change(document, id, (section) => ({ ...section, folded }));
/** Its properties are then under "More". The text always stays. */
export const deleteSection = (document: PresentationDocument, id: string) =>
  inLists(document, (list) => list.filter((section) => !isListed(section) || section.kind === "text" || section.id !== id));

/** Any section into a place, before the section `before` or last. The text needs the width of a main column. */
export function placeSection(document: PresentationDocument, id: string, place: Place, before: string | null = null): PresentationDocument {
  const layout = arrangedLayout(document);
  const to = layout ? listAt(layout, place) : -1;
  const lists = layout ? listsOf(layout) : [];
  const from = lists.findIndex((list) => list.some((section) => section.id === id));
  if (to < 0 || from < 0 || id === before) return document;
  if (from !== to && lists[to]!.length >= PRESENTATION_MAX_SECTIONS) return document;
  const moved = lists[from]!.find((section) => section.id === id)!;
  if (moved.kind === "text" && place.column === "side") return document;
  const left = lists.map((list) => list.filter((section) => section !== moved));
  const at = left[to]!.findIndex((section) => section.id === before);
  return withLists(document, replaced(left, to, inserted(left[to]!, at < 0 ? left[to]!.length : at, moved)));
}

/** Before the section `before`, or last, in the list of all sections with properties. */
export function moveSection(document: PresentationDocument, id: string, before: string | null): PresentationDocument {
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
  const to = beside.includes(from) ? from : (beside[0] ?? from);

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

const withTabs = (document: PresentationDocument, tabs: LayoutTab[]): PresentationDocument => ({
  ...document,
  layouts: document.layouts.map((layout) => (layout.when ? layout : { ...layout, tabs })),
});
/** As the last one, without a section. */
export const addTab = (document: PresentationDocument, newId: () => string, name = "") =>
  withTabs(document, [...arrangedTabs(document), { id: newId(), name, main: [], side: [] }]);
export const renameTab = (document: PresentationDocument, id: string, name: string) =>
  withTabs(
    document,
    arrangedTabs(document).map((tab) => (tab.id === id ? { ...tab, name } : tab)),
  );
/** Before the tab `before`, or last. */
export function moveTab(document: PresentationDocument, id: string, before: string | null): PresentationDocument {
  const tabs = arrangedTabs(document);
  const moved = tabs.find((tab) => tab.id === id);
  if (!moved || id === before) return document;
  const others = tabs.filter((tab) => tab !== moved);
  const at = others.findIndex((tab) => tab.id === before);
  return withTabs(document, inserted(others, at < 0 ? others.length : at, moved));
}
export function stepTab(document: PresentationDocument, id: string, step: Step): PresentationDocument {
  const ids = arrangedTabs(document).map((tab) => tab.id);
  const to = ids.indexOf(id) + step;
  if (!ids.includes(id) || to < 0 || to >= ids.length) return document;
  return moveTab(document, id, step < 0 ? ids[to]! : (ids[to + 1] ?? null));
}
/** The tab that takes the sections of one that is deleted: the one before it, or that after the first. Undefined: it is the only one. */
export function heirOf(document: PresentationDocument, id: string): LayoutTab | undefined {
  const tabs = arrangedTabs(document);
  const at = tabs.findIndex((tab) => tab.id === id);
  return at < 0 ? undefined : tabs[at ? at - 1 : 1];
}
/** Its sections go to the end of the neighbouring one: nothing leaves the page with a tab. The last tab stays, and so does one whose sections don't fit there. */
export function deleteTab(document: PresentationDocument, id: string): PresentationDocument {
  const heir = heirOf(document, id);
  if (!heir) return document;
  const gone = arrangedTabs(document).find((tab) => tab.id === id)!;
  const taken = { ...heir, main: [...heir.main, ...gone.main], side: [...heir.side, ...gone.side] };
  if (PAGE_COLUMNS.some((column) => taken[column].length > PRESENTATION_MAX_SECTIONS)) return document;
  return withTabs(
    document,
    arrangedTabs(document).flatMap((tab) => (tab === gone ? [] : [tab === heir ? taken : tab])),
  );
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

/**
 * One place up or down where the editor shows places: from the end of the main column to the start of the side one, and on to the next
 * tab. `listed`: which sections the editor shows, so that no step is one that nobody sees.
 */
export function stepInPlaces(
  document: PresentationDocument,
  id: string,
  step: Step,
  listed: (section: ListedSection) => boolean = () => true,
): PresentationDocument {
  const text = arrangedTabs(document).some(({ main, side }) => [...main, ...side].some((section) => section.id === id && section.kind === "text"));
  const columns = text ? (["main"] as const) : PAGE_COLUMNS;
  const places = arrangedTabs(document).flatMap(({ id: tab }) => columns.map((column): Place => ({ tab, column })));
  const lists = places.map((place) => listedAt(document, place).flatMap((section) => (listed(section) ? [section.id] : [])));
  const at = lists.findIndex((ids) => ids.includes(id));
  if (at < 0) return document;
  const ids = lists[at]!;
  const to = ids.indexOf(id) + step;
  if (to >= 0 && to < ids.length) return placeSection(document, id, places[at]!, step < 0 ? ids[to]! : (ids[to + 1] ?? null));
  const next = places[at + step];
  return next ? placeSection(document, id, next, step > 0 ? (lists[at + step]![0] ?? null) : null) : document;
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
  changeAny(document, id, ({ when: _former, ...section }) => ({ ...section, ...(when && { when }) }));

/** Whether something in the document depends on this column: it can then have no condition itself. */
export const controlsSomething = (document: PresentationDocument, propertyId: string) => conditionsOf(document).some((when) => when.propertyId === propertyId);
/** The columns that a condition can ask about. `forProperty`: the column it is for. */
export const controllingColumns = <T extends Column>(document: PresentationDocument, properties: readonly T[], forProperty?: string): T[] =>
  properties.filter(({ id, type }) => canControl(type) && id !== forProperty && !conditionOf(document, id));

/** A document with this layout alone, as the one the steps of this file change. The conditions of the columns belong to all of them. */
export function layoutAlone(document: PresentationDocument, id: string): PresentationDocument {
  return {
    ...document,
    layouts: document.layouts.flatMap((layout) => {
      const { when: _rule, ...rest } = layout;
      return layout.id === id ? [rest] : [];
    }),
  };
}
/** The document with what steps made of `layoutAlone`. The rule, the other layouts and their order stay. */
export function withLayoutAlone(document: PresentationDocument, id: string, alone: PresentationDocument): PresentationDocument {
  const [next] = alone.layouts;
  return {
    ...document,
    properties: alone.properties,
    layouts: document.layouts.map((layout) => (layout.id === id && next ? { ...next, ...(layout.when && { when: layout.when }) } : layout)),
  };
}
/** A step in one of the layouts. */
export const inLayout = (document: PresentationDocument, id: string, step: (alone: PresentationDocument) => PresentationDocument) =>
  withLayoutAlone(document, id, step(layoutAlone(document, id)));

/** Those with a rule, in the order they are asked in: the first that holds is used. The one without comes last, wherever it is stored. */
export const ruledLayouts = (document: PresentationDocument) => document.layouts.filter(({ when }) => when);
const withRuled = (document: PresentationDocument, ruled: PresentationLayout[]): PresentationDocument => ({
  ...document,
  layouts: [...ruled, ...document.layouts.filter(({ when }) => !when)],
});
/** A copy with ids of its own: those of tabs stand in addresses, and are remembered for the database. */
const copied = ({ tabs, ...layout }: PresentationLayout, newId: () => string): PresentationLayout => {
  const renewed = (sections: PresentationSection[]) => sections.map((section): PresentationSection => ({ ...section, id: newId() }));
  return { ...layout, id: newId(), tabs: tabs.map((tab) => ({ ...tab, id: newId(), main: renewed(tab.main), side: renewed(tab.side) })) };
};
/**
 * A layout with a rule that looks like the layout `from` until it is changed: after that one, or as the last one asked where
 * `from` has no rule itself. The copy of one with a rule never shows until one of the two rules is changed.
 */
export function addLayout(document: PresentationDocument, from: string, when: ShowWhen, name: string, newId: () => string): PresentationDocument {
  const source = document.layouts.find(({ id }) => id === from);
  if (!source || document.layouts.length >= PRESENTATION_MAX_LAYOUTS) return document;
  const ruled = ruledLayouts(document);
  const at = source.when ? ruled.indexOf(source) + 1 : ruled.length;
  return withRuled(document, inserted(ruled, at, { ...copied(source, newId), name, when }));
}
const changeLayout = (document: PresentationDocument, id: string, next: (layout: PresentationLayout) => PresentationLayout): PresentationDocument => ({
  ...document,
  layouts: document.layouts.map((layout) => (layout.id === id ? next(layout) : layout)),
});
export const renameLayout = (document: PresentationDocument, id: string, name: string) => changeLayout(document, id, (layout) => ({ ...layout, name }));
/** Another rule. The layout without one has none to change. */
export const limitLayout = (document: PresentationDocument, id: string, when: ShowWhen) =>
  changeLayout(document, id, (layout) => (layout.when ? { ...layout, when } : layout));
/** The one without a rule always stays: it is for all rows that no other is for. */
export const deleteLayout = (document: PresentationDocument, id: string): PresentationDocument => ({
  ...document,
  layouts: document.layouts.filter((layout) => layout.id !== id || !layout.when),
});
/** Asked before the layout `before`, or as the last one with a rule. */
export function moveLayout(document: PresentationDocument, id: string, before: string | null): PresentationDocument {
  const ruled = ruledLayouts(document);
  const moved = ruled.find((layout) => layout.id === id);
  if (!moved || id === before) return document;
  const others = ruled.filter((layout) => layout !== moved);
  const at = others.findIndex((layout) => layout.id === before);
  return withRuled(document, inserted(others, at < 0 ? others.length : at, moved));
}
export function stepLayout(document: PresentationDocument, id: string, step: Step): PresentationDocument {
  const ids = ruledLayouts(document).map((layout) => layout.id);
  const to = ids.indexOf(id) + step;
  if (!ids.includes(id) || to < 0 || to >= ids.length) return document;
  return moveLayout(document, id, step < 0 ? ids[to]! : (ids[to + 1] ?? null));
}
/**
 * Whether a rule can hold for a row: its column is there and can control something, and one of its values still exists. Of rows and
 * people that isn't known here, so they count as there.
 */
export function ruleCanHold(when: ShowWhen, properties: readonly (Column & { config: { options?: { id: string }[] } })[]): boolean {
  const column = properties.find(({ id }) => id === when.propertyId);
  if (!column || !canControl(column.type)) return false;
  if (!hasOptions(column.type as PropertyType)) return true;
  return !when.isAnyOf.length || when.isAnyOf.some((value) => column.config.options?.some(({ id }) => id === value));
}
/** Whether the layouts before it are for all the values of its rule: then it is never used. */
export function ruleIsTaken(document: PresentationDocument, id: string): boolean {
  const ruled = ruledLayouts(document);
  const at = ruled.findIndex((layout) => layout.id === id);
  const when = ruled[at]?.when;
  if (!when?.isAnyOf.length) return false;
  const taken = new Set(ruled.slice(0, at).flatMap(({ when: earlier }) => (earlier!.propertyId === when.propertyId ? earlier!.isAnyOf : [])));
  return when.isAnyOf.every((value) => taken.has(value));
}
