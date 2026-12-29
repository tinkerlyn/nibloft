import { conditionsOf } from "./narrow-database.js";
import { isPropertiesSection, layoutSections, type PropertiesSection } from "./page-arrangement.js";
import type { PresentationDocument, PresentationLayout, PresentationSection, PropertyShow, ShowWhen } from "./presentation.js";
import { canControl, conditionOf } from "./show-when.js";

/**
 * The steps of the editor "Customise page", on the presentation document: each gives a new document and changes nothing else in it,
 * so what this editor doesn't show (other layouts, tabs, kinds of sections, columns deleted since) is saved as it was.
 *
 * Stage 1 arranges one layout: the one without a condition. Its sections are those with properties, in the order of the page,
 * over all of its tabs. For the web and the iPad (C6.3). Ids of new things are the caller's to make.
 */

type Column = { id: string; type: string };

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

/** What the editor starts with: the page as it is, all columns in one section. Those added later stand under "More". */
export function startDocument(properties: readonly Column[], newId: () => string): PresentationDocument {
  const section = newSection(newId());
  const items = properties.filter(({ type }) => type !== "title").map(({ id }) => ({ propertyId: id, show: "always" as const }));
  return { format: 1, layouts: [newLayout(newId, { ...section, items })], properties: {} };
}

/**
 * Without columns that have a place of their own on the page (the links): no section lists them and no condition is on them.
 * What was set for one before it became a link would else hide it in tables for good, as the editor doesn't show it.
 */
export function withoutColumns(document: PresentationDocument, elsewhere: (propertyId: string) => boolean): PresentationDocument {
  const placed = arrangedSections(document).some(({ items }) => items.some(({ propertyId }) => elsewhere(propertyId)));
  const limited = Object.keys(document.properties).some(elsewhere);
  if (!placed && !limited) return document;
  const properties = Object.fromEntries(Object.entries(document.properties).filter(([id]) => !elsewhere(id)));
  return withSections(
    { ...document, properties },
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

/** After the last one. */
export function addSection(document: PresentationDocument, newId: () => string, title = ""): PresentationDocument {
  const section = newSection(newId(), title);
  if (!arrangedLayout(document)) return { ...document, layouts: [...document.layouts, newLayout(newId, section)] };
  const last = arrangedSections(document).at(-1);
  if (last) return inLists(document, (list) => list.flatMap((entry) => (entry === last ? [entry, section] : [entry])));
  let added = false;
  return inLists(document, (list) => {
    if (added) return list;
    added = true;
    return [section, ...list];
  });
}
export const renameSection = (document: PresentationDocument, id: string, title: string) => change(document, id, (section) => ({ ...section, title }));
export const foldSection = (document: PresentationDocument, id: string, folded: boolean) => change(document, id, (section) => ({ ...section, folded }));
/** Its properties are then under "More". */
export const deleteSection = (document: PresentationDocument, id: string) =>
  inLists(document, (list) => list.filter((section) => !isPropertiesSection(section) || section.id !== id));
/** Before the section `before`, or last. */
export function moveSection(document: PresentationDocument, id: string, before: string | null): PresentationDocument {
  const sections = arrangedSections(document);
  const moved = sections.find((section) => section.id === id);
  if (!moved || id === before) return document;
  const others = sections.filter((section) => section !== moved);
  const at = others.findIndex((section) => section.id === before);
  others.splice(at < 0 ? others.length : at, 0, moved);
  return withSections(document, others);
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
