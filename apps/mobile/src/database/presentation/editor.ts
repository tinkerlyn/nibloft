import type { DatabaseProperty, RelatedRow } from "../../reuse/database";
import {
  arrangedHeader,
  arrangedLayout,
  arrangedSections,
  arrangedTabs,
  canControl,
  completeDocument,
  conditionsOf,
  inLayout,
  isLinkColumn,
  isPropertiesSection,
  layoutAlone,
  listedAt,
  moveProperty,
  moveTab,
  PAGE_COLUMNS,
  pinnedColumns,
  placedColumns,
  placeOf,
  placeSection,
  PRESENTATION_MAX_BYTES,
  ruledLayouts,
  startDocument,
  stepInPlaces,
  stepProperty,
  stepTab,
  unplaced,
  withoutColumns,
  type ListedSection,
  type PageColumn,
  type Place,
  type PluginSection,
  type PresentationDocument,
  type PresentationLayout,
  type PropertiesSection,
  type ShowWhen,
  type SingleKind,
  type Step,
  type ViewSection,
} from "../../reuse/presentation";
import type { Translate } from "../../sidebar/model";
import { featureOf } from "../../features/places";
import { drawn } from "../page/contents";
import { optionName } from "../schema/options";
import type { Arrangement } from "./arrangement";

type Column = DatabaseProperty;
export type Names = Pick<Arrangement, "properties" | "related" | "people" | "databases" | "shown">;

/** The columns the editor arranges. Those of links have a place of their own, as in the web's editor. */
export const arranged = (properties: readonly Column[]) => properties.filter((property) => !isLinkColumn(property));

/** What the editor starts with, as on the web: every section of the page is in it, in each layout. Links that were placed before they became links are taken out. */
export function draftOf(document: PresentationDocument | null, properties: readonly Column[], newId: () => string): PresentationDocument {
  if (!document) return startDocument(arranged(properties), newId);
  const links = new Set(properties.filter(isLinkColumn).map(({ id }) => id));
  const complete = (one: PresentationDocument) =>
    completeDocument(
      withoutColumns(one, (id) => links.has(id)),
      newId,
    );
  // It makes the one without a rule, where there is none.
  const whole = complete(document);
  return ruledLayouts(whole).reduce((next, { id }) => inLayout(next, id, complete), whole);
}

/** The links stay on the page, but there is nothing to say of them in a database without a column for them. */
const isShown = (properties: readonly Column[]) => {
  const links = properties.some(isLinkColumn);
  return (section: ListedSection) => section.kind !== "links" || links;
};
/** The sections of a place that the editor lists. */
export const sectionsOn = (document: PresentationDocument, place: Place, properties: readonly Column[]) =>
  listedAt(document, place).filter(isShown(properties));
/** Whether this iPad can draw the section on a page. One that it can't is listed and left as it is. */
export const isDrawn = ({ kind }: { kind: string }) => kind === "properties" || kind === "links" || drawn.includes(kind);

export const placesOf = (document: PresentationDocument): Place[] =>
  arrangedTabs(document).flatMap(({ id: tab }) => PAGE_COLUMNS.map((column): Place => ({ tab, column })));
export const placeKey = ({ tab, column }: Place) => column + " " + tab;
const samePlace = (a: Place, b: Place) => a.tab === b.tab && a.column === b.column;

/** The sections with what they list, and "More" (`section` null) as the last. */
export type EditorList = { section: PropertiesSection | null; ids: string[] };
export function editorLists(document: PresentationDocument, properties: readonly Column[]): EditorList[] {
  const known = new Set(properties.map(({ id }) => id));
  return [
    ...arrangedSections(document).map((section) => ({
      section,
      ids: section.items.flatMap(({ propertyId }) => (known.has(propertyId) ? [propertyId] : [])),
    })),
    { section: null, ids: unplaced(document, arranged(properties)).map(({ id }) => id) },
  ];
}

/** The lines of the editor from top to bottom. */
export type Line =
  /** Only of a page with several. */
  | { kind: "tab"; key: string; id: string }
  | { kind: "column"; key: string; place: Place }
  | { kind: "section"; key: string; section: ListedSection; place: Place }
  | { kind: "property"; key: string; id: string; section: PropertiesSection | null }
  | { kind: "empty"; key: string; section: PropertiesSection | null }
  | { kind: "add"; key: string; place: Place }
  | { kind: "addTab"; key: string }
  | { kind: "more"; key: string };
export function editorLines(document: PresentationDocument, properties: readonly Column[]): Line[] {
  const lists = new Map(editorLists(document, properties).map(({ section, ids }) => [section?.id ?? null, ids]));
  const listed = (section: PropertiesSection | null): Line[] => {
    const ids = lists.get(section?.id ?? null)!;
    return ids.length
      ? ids.map((id) => ({ kind: "property", key: "property:" + id, id, section }))
      : [{ kind: "empty", key: "empty:" + (section?.id ?? "more"), section }];
  };
  const tabs = arrangedTabs(document);
  return [
    ...tabs.flatMap(({ id }): Line[] => [
      ...(tabs.length > 1 ? [{ kind: "tab" as const, key: "tab:" + id, id }] : []),
      ...PAGE_COLUMNS.flatMap((column): Line[] => {
        const place = { tab: id, column };
        return [
          { kind: "column", key: "column:" + placeKey(place), place },
          ...sectionsOn(document, place, properties).flatMap((section): Line[] => [
            { kind: "section", key: "section:" + section.id, section, place },
            ...(isPropertiesSection(section) ? listed(section) : []),
          ]),
          { kind: "add", key: "add:" + placeKey(place), place },
        ];
      }),
    ]),
    { kind: "addTab", key: "addTab" },
    { kind: "more", key: "more" },
    ...listed(null),
  ];
}

export type Moved = { kind: "property" | "section" | "tab"; id: string };
/** Where something would land: before another one, or last. A property lands in a section, or with `section` null under "More". */
export type Spot =
  | { kind: "property"; section: string | null; before: string | null }
  | { kind: "section"; place: Place; before: string | null }
  | { kind: "tab"; before: string | null };
export const sameSpot = (a: Spot | undefined, b: Spot | undefined) => JSON.stringify(a) === JSON.stringify(b);
export type Extent = { y: number; height: number };

/** The spot under a point of the list. `extents`: where each line stands, by its key. */
export function spotAt(lines: readonly Line[], extents: ReadonlyMap<string, Extent>, moved: Moved, y: number): Spot | undefined {
  const placed = lines.flatMap((line) => {
    const extent = extents.get(line.key);
    return extent ? [{ line, ...extent }] : [];
  });
  if (!placed.length) return;
  /** Between two whole ones: the nearer end of the one under the finger. */
  const nextOf = (tops: readonly { id: string; y: number }[], end: number) =>
    tops.find(({ y: top }, index) => y < (top + (tops[index + 1]?.y ?? end)) / 2)?.id ?? null;
  if (moved.kind === "tab") {
    const tops = placed.flatMap(({ line, y }) => (line.kind === "tab" ? [{ id: line.id, y }] : []));
    return { kind: "tab", before: nextOf(tops, placed.find(({ line }) => line.kind === "addTab")?.y ?? Infinity) };
  }
  if (moved.kind === "section") {
    const columns = placed.flatMap(({ line, y }) => (line.kind === "column" ? [{ place: line.place, y }] : []));
    const place = (columns.findLast(({ y: top }) => top <= y) ?? columns[0])?.place;
    if (!place) return;
    // The text needs the width of a main column.
    if (place.column === "side" && lines.some((line) => line.kind === "section" && line.section.id === moved.id && line.section.kind === "text")) return;
    const own = placed.filter(({ line }) => (line.kind === "section" || line.kind === "add") && samePlace(line.place, place));
    const tops = own.flatMap(({ line, y }) => (line.kind === "section" ? [{ id: line.section.id, y }] : []));
    return { kind: "section", place, before: nextOf(tops, own.find(({ line }) => line.kind === "add")?.y ?? Infinity) };
  }
  const at = Math.max(
    0,
    placed.findLastIndex((entry) => entry.y <= y),
  );
  const { line, y: top, height } = placed[at]!;
  const idOf = (entry: (typeof placed)[number] | undefined) => (entry?.line.kind === "property" ? entry.line.id : null);
  const into = (section: string | null, before: string | null = null): Spot => ({ kind: "property", section, before });
  if (line.kind === "section" && isPropertiesSection(line.section)) return into(line.section.id, idOf(placed[at + 1]));
  if (line.kind === "property" && line.section) return into(line.section.id, y < top + height / 2 ? line.id : idOf(placed[at + 1]));
  if (line.kind === "empty" && line.section) return into(line.section.id);
  // Under "More" they stand in the database's order: no place among them can be chosen.
  if (line.kind === "more" || line.kind === "property" || line.kind === "empty") return into(null);
  // On anything else: the end of the section above it, or the start of the first one.
  const lists = placed.flatMap(({ line }, index) => (line.kind === "section" && isPropertiesSection(line.section) ? [{ id: line.section.id, index }] : []));
  const above = lists.findLast(({ index }) => index < at);
  if (above) return into(above.id);
  const [first] = lists;
  return first && into(first.id, idOf(placed[first.index + 1]));
}

export function dropped(document: PresentationDocument, { id }: Moved, spot: Spot): PresentationDocument {
  if (spot.kind === "tab") return moveTab(document, id, spot.before);
  return spot.kind === "section" ? placeSection(document, id, spot.place, spot.before) : moveProperty(document, id, spot.section, spot.before);
}
export const stepped = (document: PresentationDocument, properties: readonly Column[], { kind, id }: Moved, by: Step): PresentationDocument =>
  kind === "tab"
    ? stepTab(document, id, by)
    : kind === "section"
      ? stepInPlaces(document, id, by, isShown(properties))
      : stepProperty(document, arranged(properties), id, by);
/** Into another place: properties to the others, which are above the text as a rule, the rest as the last. */
export function toPlace(document: PresentationDocument, id: string, place: Place): PresentationDocument {
  const others = listedAt(document, place);
  const moved = placesOf(document)
    .flatMap((one) => listedAt(document, one))
    .find((section) => section.id === id);
  const before = moved && isPropertiesSection(moved) ? others[others.findLastIndex(isPropertiesSection) + 1]?.id : undefined;
  return placeSection(document, id, place, before);
}

const KINDS = {
  text: "arrange.text",
  links: "links.title",
  comments: "comments.title",
  files: "pageFiles.title",
  backlinks: "arrange.backlinks",
  activity: "arrange.activity",
} as const satisfies Record<SingleKind, string>;
export const kindName = (kind: SingleKind, t: Translate) => t(KINDS[kind]);
export function sectionTitle(section: ListedSection | null, t: Translate, databases: Names["databases"] = {}): string {
  if (!section) return t("arrange.more");
  if (isPropertiesSection(section)) return section.title || t("row.properties");
  if (section.kind === "plugin") {
    const feature = featureOf(section as PluginSection);
    return section.title || (feature ? t(feature.title) : (section as PluginSection).pluginId);
  }
  if (section.kind === "view") return section.title || databases[(section as ViewSection).databaseId] || t("arrange.view");
  return kindName(section.kind, t);
}

/** "Tab 2" without a name, by its place. */
export const tabTitle = (document: PresentationDocument, id: string, t: Translate) => {
  const tabs = arrangedTabs(document);
  const at = tabs.findIndex((tab) => tab.id === id);
  return tabs[at]!.name || t("page.tabNumber", { number: at + 1 });
};
export const columnTitle = (column: PageColumn, t: Translate) => t(column === "side" ? "arrange.sideColumn" : "arrange.mainColumn");
export const placeTitle = (document: PresentationDocument, { tab, column }: Place, t: Translate) =>
  (arrangedTabs(document).length > 1 ? tabTitle(document, tab, t) + " · " : "") + columnTitle(column, t);

/** The view and the rows that a section shows, as far as this iPad knows what they are called. */
const shownOf = ({ viewId, within }: ViewSection, { shown }: Names, t: Translate) => [
  shown[viewId],
  within && shown[within] !== undefined && t("arrange.viewWithin", { name: shown[within] }),
];

/** What is said of a section: its condition, how it starts, and for the editor, whether it can be shown here and is kept as it is (`fixed`). */
export const sectionDetails = (section: ListedSection, names: Names, t: Translate, fixed?: boolean): string =>
  [
    conditionText(section.when, names, t),
    section.folded && isPropertiesSection(section) && t("arrange.startsFolded"),
    ...(section.kind === "view" ? shownOf(section as ViewSection, names, t) : []),
    section.kind === "links" &&
      t("links.arranged", {
        names: names.properties
          .filter(isLinkColumn)
          .map(({ name }) => name)
          .join(", "),
      }),
    fixed !== undefined && !isDrawn(section) && t(fixed ? "mobileArrange.webOnly" : "mobileArrange.notShown"),
  ]
    .filter(Boolean)
    .join(" · ");

export const ICON_NAMES = { above: "arrange.iconAbove", beside: "arrange.iconBeside", none: "arrange.iconNone" } as const;
/** What differs from the standard header: a line for each. */
export function headerLines(document: PresentationDocument, properties: readonly Column[], t: Translate): string[] {
  const { icon, cover } = arrangedHeader(document);
  const pinned = pinnedColumns(document, properties).map((id) => properties.find((property) => property.id === id)!.name || t("common.untitled"));
  const line = (name: string, value: string) => name + ": " + value;
  return [
    ...(icon === "above" ? [] : [line(t("arrange.icon"), t(ICON_NAMES[icon]))]),
    ...(cover ? [] : [line(t("arrange.cover"), t("arrange.never"))]),
    ...(pinned.length ? [line(t("arrange.pinned"), pinned.join(", "))] : []),
  ];
}

/** What a layout is called: as somebody named it, else by the values it is for. */
export function layoutName(document: PresentationDocument, { name, when }: PresentationLayout, names: Names, t: Translate): string {
  if (name) return name;
  if (!when) return t(ruledLayouts(document).length ? "arrange.otherItems" : "arrange.allItems");
  const property = names.properties.find(({ id }) => id === when.propertyId);
  if (!property || !canControl(property.type)) return t("arrange.goneColumn");
  return when.isAnyOf.map((value) => valueName(property, value, names, t)).join(", ") || property.name;
}

/** An arrangement as it is compared with another one: every layout, each with its tabs and what stands where. */
export type Outline = {
  id: string;
  /** Its name and rule, where there are several. */
  title?: string;
  rule?: string;
  header: string[];
  parts: { key: string; tab?: string; column?: string; sections: { section: ListedSection | null; ids: string[] }[] }[];
}[];
export function outlineOf(document: PresentationDocument, names: Names, t: Translate): Outline {
  const ruled = ruledLayouts(document);
  const others = arrangedLayout(document);
  return [...ruled, ...(others ? [others] : [])].map((layout) => {
    const alone = layoutAlone(document, layout.id);
    const lists = editorLists(alone, names.properties);
    const several = layout.tabs.length > 1;
    const parts = placesOf(alone).flatMap((place) => {
      const sections = sectionsOn(alone, place, names.properties).map((section) => ({
        section,
        ids: lists.find((list) => list.section?.id === section.id)?.ids ?? [],
      }));
      const main = place.column === "main";
      if (!sections.length && !(main && several)) return [];
      return [
        {
          key: placeKey(place),
          ...(several && main && { tab: tabTitle(alone, place.tab, t) }),
          ...(!main && { column: columnTitle(place.column, t) }),
          sections,
        },
      ];
    });
    const more = lists.at(-1)!.ids;
    return {
      id: layout.id,
      ...(ruled.length && {
        title: layoutName(document, layout, names, t),
        rule: layout.when ? conditionText(layout.when, names, t) : t("arrange.otherItemsHelp"),
      }),
      header: headerLines(alone, names.properties, t),
      parts: more.length ? [...parts, { key: "more", sections: [{ section: null, ids: more }] }] : parts,
    };
  });
}

/** "Status: Planning, 2 of 4", for what is read out after a move. */
export function placeText(document: PresentationDocument, names: Names, moved: Moved, t: Translate): string {
  if (moved.kind === "tab") {
    const all = arrangedTabs(document);
    const position = all.findIndex(({ id }) => id === moved.id) + 1;
    return t("arrange.moved", { name: tabTitle(document, moved.id, t), section: t("page.tabs"), position, count: all.length });
  }
  if (moved.kind === "section") {
    const place = placeOf(document, moved.id)!;
    const all = sectionsOn(document, place, names.properties);
    const at = all.findIndex(({ id }) => id === moved.id);
    return t("arrange.moved", {
      name: sectionTitle(all[at]!, t, names.databases),
      section: placeTitle(document, place, t),
      position: at + 1,
      count: all.length,
    });
  }
  const list = editorLists(document, names.properties).find(({ ids }) => ids.includes(moved.id))!;
  const name = names.properties.find(({ id }) => id === moved.id)!.name;
  return t("arrange.moved", { name, section: sectionTitle(list.section, t), position: list.ids.indexOf(moved.id) + 1, count: list.ids.length });
}

/** "Web, Nibloft or Docs". Hermes has no `Intl.ListFormat`. */
export const anyOf = (values: readonly string[], t: Translate) =>
  values.length > 1 ? t("mobileArrange.or", { values: values.slice(0, -1).join(", "), last: values.at(-1)! }) : values.join("");

/** What a value of a condition is called: never its id. */
export function valueName(property: Column, value: string, { related, people }: Pick<Names, "related" | "people">, t: Translate): string {
  switch (property.type) {
    case "relation": {
      const row = related[value] as RelatedRow | undefined;
      return row ? row.title.trim() || t("common.untitled") : t("filter.hiddenRow");
    }
    case "person":
      return people[value] ?? t("cell.unknownUser");
    case "checkbox":
      return t(value === "true" ? "arrange.checked" : "arrange.unchecked");
    default: {
      const option = property.config.options?.find(({ id }) => id === value);
      return option ? optionName(option, t) : t("arrange.goneValue");
    }
  }
}

/** "when Project is Web or Nibloft". Nothing while no value is chosen. */
export function conditionText(when: ShowWhen | undefined, names: Names, t: Translate): string | undefined {
  if (!when?.isAnyOf.length) return;
  const property = names.properties.find(({ id }) => id === when.propertyId);
  if (!property || !canControl(property.type)) return t("arrange.whenGone");
  return t("arrange.when", {
    name: property.name,
    values: anyOf(
      when.isAnyOf.map((value) => valueName(property, value, names, t)),
      t,
    ),
  });
}

/** Columns whose condition is new or another one. */
export const newConditions = (draft: PresentationDocument, first: PresentationDocument) =>
  Object.entries(draft.properties).filter(([id, when]) => JSON.stringify(when) !== JSON.stringify(first.properties[id]));

/** Why it can't be saved yet. */
export function draftProblem(draft: PresentationDocument): "arrange.chooseValue" | "arrange.tooLarge" | undefined {
  if (conditionsOf(draft).some(({ isAnyOf }) => !isAnyOf.length)) return "arrange.chooseValue";
  if (new TextEncoder().encode(JSON.stringify(draft)).length > PRESENTATION_MAX_BYTES) return "arrange.tooLarge";
}

/** The layout that keeps an arrangement from being saved, if that isn't `open`: what is wrong can't be seen then. */
export const elsewhereIn = (document: PresentationDocument, open: string, wrong: (alone: PresentationDocument) => boolean): PresentationLayout | undefined => {
  const alone = (layout: PresentationLayout) => wrong({ ...document, layouts: [layout] });
  return alone(document.layouts.find(({ id }) => id === open)!) ? undefined : document.layouts.find(alone);
};

/** Every column that some layout gives a place. */
const placedAnywhere = (document: PresentationDocument) => document.layouts.flatMap(({ id }) => placedColumns(layoutAlone(document, id)));
/** What the database's present arrangement names stays allowed, also when it is gone since: the server judges only what is new. */
function namedNow(current: PresentationDocument | null) {
  const placed = new Set(current ? placedAnywhere(current) : []);
  const values = new Set(conditionsOf(current).flatMap(({ propertyId, isAnyOf }) => isAnyOf.map((value) => propertyId + ":" + value)));
  return {
    placed,
    limited: new Set(Object.keys(current?.properties ?? {})),
    values,
    asked: new Set(conditionsOf(current).map(({ propertyId }) => propertyId)),
  };
}

/**
 * An arrangement made on top of an older one, to be saved over the present one. Columns that were deleted since are taken
 * out where the editor shows nothing of them: the server would refuse the whole for a name that nobody can see or remove.
 */
export function onTopOf(document: PresentationDocument, current: PresentationDocument | null, properties: readonly Column[]): PresentationDocument {
  const known = new Set(properties.map(({ id }) => id));
  const now = namedNow(current);
  const gone = new Set(
    [...placedAnywhere(document).filter((id) => !now.placed.has(id)), ...Object.keys(document.properties).filter((id) => !now.limited.has(id))].filter(
      (id) => !known.has(id),
    ),
  );
  const without = (one: PresentationDocument) => withoutColumns(one, (id) => gone.has(id));
  return ruledLayouts(document).reduce((next, { id }) => inLayout(next, id, without), without(document));
}

/** Whether a condition asks for something deleted since, which the server refuses: it needs the person's hand first. */
export function needsRepair(document: PresentationDocument, current: PresentationDocument | null, properties: readonly Column[]): boolean {
  const now = namedNow(current);
  return conditionsOf(document).some(({ propertyId, isAnyOf }) => {
    const property = properties.find(({ id }) => id === propertyId);
    if (!property || !canControl(property.type)) return !now.asked.has(propertyId) || isAnyOf.some((value) => !now.values.has(propertyId + ":" + value));
    if (property.type === "relation" || property.type === "person" || property.type === "checkbox") return false;
    return isAnyOf.some((value) => !now.values.has(propertyId + ":" + value) && !property.config.options?.some(({ id }) => id === value));
  });
}
