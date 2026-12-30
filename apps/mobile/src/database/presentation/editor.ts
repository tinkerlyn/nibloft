import type { DatabaseProperty, RelatedRow } from "../../reuse/database";
import {
  arrangedHeader,
  arrangedSections,
  arrangedTabs,
  canControl,
  conditionsOf,
  isLinkColumn,
  moveProperty,
  moveSection,
  pinnedColumns,
  placedColumns,
  placeOf,
  PRESENTATION_MAX_BYTES,
  sectionsAt,
  SINGLE_KINDS,
  startDocument,
  unplaced,
  withoutColumns,
  type PresentationDocument,
  type PropertiesSection,
  type ShowWhen,
} from "../../reuse/presentation";
import type { Translate } from "../../sidebar/model";
import { optionName } from "../schema/options";
import type { Arrangement } from "./arrangement";

type Column = DatabaseProperty;
export type Names = Pick<Arrangement, "properties" | "related" | "people">;

/** The columns the editor arranges. Those of links have a place of their own, as in the web's editor. */
export const arranged = (properties: readonly Column[]) => properties.filter((property) => !isLinkColumn(property));

/** What the editor starts with. Links that were placed before they became links are taken out, as on the web. */
export function draftOf(document: PresentationDocument | null, properties: readonly Column[], newId: () => string): PresentationDocument {
  const links = new Set(properties.filter(isLinkColumn).map(({ id }) => id));
  return document ? withoutColumns(document, (id) => links.has(id)) : startDocument(arranged(properties), newId);
}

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
  | { kind: "section"; key: string; section: PropertiesSection }
  | { kind: "property"; key: string; id: string; section: PropertiesSection | null }
  | { kind: "empty"; key: string; section: PropertiesSection | null }
  | { kind: "add"; key: string }
  | { kind: "more"; key: string };
export function editorLines(lists: readonly EditorList[]): Line[] {
  return lists.flatMap(({ section, ids }): Line[] => {
    const own = section?.id ?? "more";
    return [
      ...(section
        ? [{ kind: "section" as const, key: "section:" + own, section }]
        : [
            { kind: "add" as const, key: "add" },
            { kind: "more" as const, key: "more" },
          ]),
      ...ids.map((id) => ({ kind: "property" as const, key: "property:" + id, id, section })),
      ...(ids.length ? [] : [{ kind: "empty" as const, key: "empty:" + own, section }]),
    ];
  });
}

export type Moved = { kind: "property" | "section"; id: string };
/** Where something would land: before another one, or last. A property lands in a section, or with `section` null under "More". */
export type Spot = { section: string | null; before: string | null };
export const sameSpot = (a: Spot | undefined, b: Spot | undefined) => a?.section === b?.section && a?.before === b?.before;
export type Place = { y: number; height: number };

/** The spot under a point of the list. `places`: where each line stands, by its key. */
export function spotAt(lines: readonly Line[], places: ReadonlyMap<string, Place>, kind: Moved["kind"], y: number): Spot | undefined {
  const placed = lines.flatMap((line) => {
    const place = places.get(line.key);
    return place ? [{ line, ...place }] : [];
  });
  if (!placed.length) return;
  if (kind === "section") {
    // Between two whole sections: the nearer end of the one under the finger.
    const tops = placed.flatMap(({ line, y }) => (line.kind === "section" ? [{ id: line.section.id, y }] : []));
    const end = placed.find(({ line }) => line.kind === "add")?.y ?? Infinity;
    const next = tops.find(({ y: top }, index) => y < (top + (tops[index + 1]?.y ?? end)) / 2);
    return { section: null, before: next?.id ?? null };
  }
  const sections = lines.flatMap((line) => (line.kind === "section" ? [line.section] : []));
  const at = Math.max(
    0,
    placed.findLastIndex((entry) => entry.y <= y),
  );
  const { line, y: top, height } = placed[at]!;
  const idOf = (entry: (typeof placed)[number] | undefined) => (entry?.line.kind === "property" ? entry.line.id : null);
  if (line.kind === "section") return { section: line.section.id, before: idOf(placed[at + 1]) };
  if (line.kind === "add") return { section: sections.at(-1)?.id ?? null, before: null };
  // Under "More" they stand in the database's order: no place among them can be chosen.
  if (line.kind === "more" || !line.section) return { section: null, before: null };
  if (line.kind === "empty") return { section: line.section.id, before: null };
  return { section: line.section.id, before: y < top + height / 2 ? line.id : idOf(placed[at + 1]) };
}

export const dropped = (document: PresentationDocument, moved: Moved, { section, before }: Spot) =>
  moved.kind === "section" ? moveSection(document, moved.id, before) : moveProperty(document, moved.id, section, before);

export const sectionTitle = (section: PropertiesSection | null, t: Translate) => (section ? section.title || t("row.properties") : t("arrange.more"));

/** "Tab 2" without a name, by its place. */
const tabTitle = (document: PresentationDocument, id: string, t: Translate) => {
  const tabs = arrangedTabs(document);
  const at = tabs.findIndex((tab) => tab.id === id);
  return tabs[at]!.name || t("page.tabNumber", { number: at + 1 });
};
/** Where the web has a section, if that isn't the main column of a page with one tab: this list has neither. */
const placeDetails = (document: PresentationDocument, id: string, t: Translate): string[] => {
  const { tab, column } = placeOf(document, id)!;
  return [...(arrangedTabs(document).length > 1 ? [tabTitle(document, tab, t)] : []), ...(column === "side" ? [t("arrange.sideColumn")] : [])];
};

/** What is said of a section: its condition, how it starts, and where the web has it. */
export const sectionDetails = (document: PresentationDocument, section: PropertiesSection, names: Names, t: Translate): string =>
  [conditionText(section.when, names, t), section.folded && t("arrange.startsFolded"), ...placeDetails(document, section.id, t)].filter(Boolean).join(" · ");

const ICONS = { above: "arrange.iconAbove", beside: "arrange.iconBeside", none: "arrange.iconNone" } as const;
const KINDS = {
  text: "arrange.text",
  links: "links.title",
  comments: "comments.title",
  files: "pageFiles.title",
  backlinks: "arrange.backlinks",
  activity: "arrange.activity",
} as const;
/** What differs from the standard page in the header, the tabs and the place of what isn't properties, which only the web can change: a line for each. */
export function headerLines(document: PresentationDocument, properties: readonly Column[], t: Translate): string[] {
  const { icon, cover } = arrangedHeader(document);
  const pinned = pinnedColumns(document, properties).map((id) => properties.find((property) => property.id === id)!.name || t("common.untitled"));
  const line = (name: string, value: string) => name + ": " + value;
  const tabs = arrangedTabs(document);
  const singles = tabs
    .flatMap(({ id: tab }) => [...sectionsAt(document, { tab, column: "main" }), ...sectionsAt(document, { tab, column: "side" })])
    .flatMap(({ id, kind }) => (kind === "properties" ? [] : [{ id, kind }]))
    .sort((a, b) => SINGLE_KINDS.indexOf(a.kind) - SINGLE_KINDS.indexOf(b.kind));
  return [
    ...(icon === "above" ? [] : [line(t("arrange.icon"), t(ICONS[icon]))]),
    ...(cover ? [] : [line(t("arrange.cover"), t("arrange.never"))]),
    ...(pinned.length ? [line(t("arrange.pinned"), pinned.join(", "))] : []),
    ...(tabs.length > 1 ? [line(t("page.tabs"), tabs.map(({ id }) => tabTitle(document, id, t)).join(", "))] : []),
    ...singles.flatMap(({ id, kind }) => {
      const place = placeDetails(document, id, t);
      return place.length ? [line(t(KINDS[kind]), place.join(" · "))] : [];
    }),
  ];
}

/** "Status: Planning, 2 of 4", for what is read out after a move. */
export function placeText(document: PresentationDocument, properties: readonly Column[], moved: Moved, t: Translate): string {
  if (moved.kind === "section") {
    const all = arrangedSections(document);
    const at = all.findIndex(({ id }) => id === moved.id);
    return t("arrange.moved", { name: sectionTitle(all[at]!, t), section: t("arrange.section"), position: at + 1, count: all.length });
  }
  const list = editorLists(document, properties).find(({ ids }) => ids.includes(moved.id))!;
  const name = properties.find(({ id }) => id === moved.id)!.name;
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

/** What the database's present arrangement names stays allowed, also when it is gone since: the server judges only what is new. */
function namedNow(current: PresentationDocument | null) {
  const placed = new Set(current ? placedColumns(current) : []);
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
    [...placedColumns(document).filter((id) => !now.placed.has(id)), ...Object.keys(document.properties).filter((id) => !now.limited.has(id))].filter(
      (id) => !known.has(id),
    ),
  );
  return withoutColumns(document, (id) => gone.has(id));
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
