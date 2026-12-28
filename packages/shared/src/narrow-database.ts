import { cellHasValue, COMPUTED_TYPES, hasOptions, type CellValue, type DatabaseProperty, type SelectOption } from "./databases.js";
import { FormulaError, formulaReferences, parseFormula } from "./formula.js";
import { canControl, conditionHolds, isKnownSection, type PresentationDocument, type PresentationSection, type ShowWhen } from "./presentation.js";
import type { PropertyMeaningSettings } from "./property-meanings.js";

/**
 * What somebody gets of the columns and the layout of a database when they may read only some of its rows: nothing that
 * tells them of the others. See docs/TRACKER_CONTRACTS.md, "Access to rows". Run it for every database whose columns are in
 * an answer, also for that of a rollup's target.
 *
 * - An option is sent if a row they get uses it, or if they may choose it. To choose it, it must be offered in one of the
 *   rows they may change. Its condition ("offered for") names only what they can read.
 * - A column that the layout limits to rows they can't read is left out, unless a row they get has a value in it, or it is
 *   meant for a row they may change: then it is there to fill in, and only the condition isn't sent.
 * - The layout is sent without conditions, sections and tabs that then depend on nothing they can read.
 *
 * Nothing says that something was left out.
 */

type Cells = Readonly<Record<string, CellValue | undefined>>;

export interface DatabasePart {
  properties: readonly DatabaseProperty[];
  document: PresentationDocument | null;
  /** The cells of the rows they get, already without what they can't read of them. */
  rows: readonly Cells[];
  /** The cells, as they are stored, of the rows in which they may choose options. */
  choosing: readonly Cells[];
}

export interface PartReader {
  /** Whether they can read a row that a condition names. `databaseId`: the one its column points to. */
  row(id: string, databaseId: string | undefined): boolean;
  /** Whether they know a person. */
  person(id: string): boolean;
  /** Whether they can open a database. */
  database(id: string): boolean;
}

/** "Offered for" comes with C21. Until then no option has it. */
type ConditionalOption = SelectOption & { when?: ShowWhen };
const optionsOf = (property: DatabaseProperty): readonly ConditionalOption[] => property.config.options ?? [];

/** The sections of all layouts, without those of a kind this version doesn't know. */
export const sectionsOf = (document: PresentationDocument | null) =>
  (document?.layouts ?? []).flatMap((layout) => layout.tabs.flatMap((tab) => [...tab.main, ...tab.side])).filter(isKnownSection);

/** Every condition in the layout. */
export const conditionsOf = (document: PresentationDocument | null): ShowWhen[] =>
  document
    ? [...Object.values(document.properties), ...document.layouts.map((layout) => layout.when), ...sectionsOf(document).map((section) => section.when)].filter(
        (when) => when !== undefined,
      )
    : [];

/** What `narrowDatabase` will ask the reader about, so that it can be found out for all at once. */
export function namedInPart({ properties, document }: Pick<DatabasePart, "properties" | "document">) {
  const types = new Map(properties.map((property) => [property.id, property.type]));
  const conditions = [...properties.flatMap((property) => optionsOf(property).flatMap(({ when }) => when ?? [])), ...conditionsOf(document)];
  const valuesFor = (type: string) => new Set(conditions.filter((when) => types.get(when.propertyId) === type).flatMap((when) => when.isAnyOf));
  return {
    rows: valuesFor("relation"),
    people: valuesFor("person"),
    databases: new Set(sectionsOf(document).flatMap((section) => (section.kind === "view" ? [section.databaseId] : []))),
  };
}

export function narrowDatabase({ properties, document, rows, choosing }: DatabasePart, reader: PartReader) {
  const byId = new Map(properties.map((property) => [property.id, property]));
  const sent = new Map<string, ConditionalOption[]>();
  /** Options they get no trace of, by column. Others that aren't sent may still be named in a condition: only their names are missing. */
  const concealed = new Map<string, Set<string>>();

  /** The condition as they get it; undefined when its column can't control anything (it then counts as met), null when they can't read any of it. */
  const visible = (when: ShowWhen): ShowWhen | undefined | null => {
    const column = byId.get(when.propertyId);
    if (!column || !canControl(column.type)) return undefined;
    if (hasOptions(column.type)) narrowOptions(column);
    const isAnyOf = when.isAnyOf.filter((id) => {
      if (column.type === "relation") return reader.row(id, column.config.databaseId);
      if (column.type === "person") return reader.person(id);
      return !concealed.get(column.id)?.has(id);
    });
    return isAnyOf.length ? { ...when, isAnyOf } : null;
  };

  const holds = (when: ShowWhen | undefined, cells: Cells) => !when || conditionHolds(when, byId.get(when.propertyId)?.type, cells, true);
  /** The rows they may change for which something with this condition is meant. */
  const meantFor = (when: ShowWhen | undefined) => choosing.filter((cells) => holds(when, cells));
  /** Meant for something they can't read, it has no condition for them: they would not find it otherwise. */
  const findable = (when: ShowWhen, seen: ShowWhen) => meantFor(when).every((cells) => holds(seen, cells));

  function narrowOptions(property: DatabaseProperty) {
    const known = sent.get(property.id);
    if (known) return known;
    const kept: ConditionalOption[] = [];
    const hidden = new Set<string>();
    // First, so that conditions that lead back to this column come to an end.
    sent.set(property.id, kept);
    concealed.set(property.id, hidden);
    const used = new Set(rows.flatMap((cells) => cells[property.id] as string | string[] | null | undefined));
    for (const option of optionsOf(property)) {
      const { when, ...rest } = option;
      const seen = when && visible(when);
      if (!used.has(option.id) && !meantFor(when).length) {
        if (seen === null) hidden.add(option.id);
        continue;
      }
      const conditional = when && seen && findable(when, seen);
      kept.push(conditional ? { ...rest, when: seen } : when ? rest : option);
    }
    return kept;
  }

  const conditions = document?.properties ?? {};
  const conditionOf = (id: string) => (Object.hasOwn(conditions, id) ? conditions[id] : undefined);
  const hasValue = (property: DatabaseProperty) => !COMPUTED_TYPES.includes(property.type) && rows.some((cells) => cellHasValue(property, cells[property.id]));
  const leftOut = new Set<string>();
  /** As `visible`; a column that is left out can't be named either. */
  const seenOf = (when: ShowWhen) => (leftOut.has(when.propertyId) ? null : visible(when));
  for (let before = -1; before < leftOut.size;) {
    before = leftOut.size;
    for (const property of properties) {
      const when = conditionOf(property.id);
      if (when && property.type !== "title" && seenOf(when) === null && !hasValue(property) && !meantFor(when).length) leftOut.add(property.id);
    }
  }
  // One that is worked out from a relation left out has nothing to show, and would name it.
  for (const { id, type, config } of properties) if (type === "rollup" && leftOut.has(config.relationPropertyId ?? "")) leftOut.add(id);
  const hiddenNames = new Set(properties.filter(({ id }) => leftOut.has(id)).map(({ name }) => name));
  const namesHidden = (expression: string) => {
    try {
      return formulaReferences(parseFormula(expression)).some((name) => hiddenNames.has(name));
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      return true;
    }
  };

  const columns = properties
    .filter(({ id }) => !leftOut.has(id))
    // Their place says nothing of those left out.
    .map((property, position): DatabaseProperty => {
      const config: DatabaseProperty["config"] & Pick<PropertyMeaningSettings, "numberBy"> = { ...property.config };
      if (config.options)
        config.options = narrowOptions(property).map(({ when, ...option }) => ({ ...option, ...(when && !leftOut.has(when.propertyId) && { when }) }));
      if (config.numberBy) {
        // Its prefix is for rows without a project, or without one they know of: the key of a row they get comes with it.
        const { prefix: _prefix, ...numberBy } = config.numberBy;
        if (leftOut.has(numberBy.relationPropertyId)) delete config.numberBy;
        else config.numberBy = numberBy;
        // The prefix from before: a row without its key would show a made-up one.
        delete config.prefix;
      }
      // The result is sent, not how it is worked out.
      if (hiddenNames.size && config.expression && namesHidden(config.expression)) delete config.expression;
      return { ...property, config, position };
    });
  const shown = (id: string) => byId.has(id) && !leftOut.has(id);
  const shownWhen = Object.fromEntries(
    Object.entries(conditions).flatMap(([id, when]) => {
      const seen = shown(id) && seenOf(when);
      return seen && findable(when, seen) ? [[id, seen]] : [];
    }),
  );
  return { properties: columns, document: document && narrowDocument({ ...document, properties: shownWhen }, shown, seenOf, reader) };
}

/** The layouts for them; the conditions of the columns are narrowed already. A document of which nothing remains is none. */
function narrowDocument(
  document: PresentationDocument,
  shown: (propertyId: string) => boolean,
  visible: (when: ShowWhen) => ShowWhen | undefined | null,
  reader: PartReader,
): PresentationDocument | null {
  /** The same thing with its narrowed condition, or nothing. */
  const conditioned = <T extends { when?: ShowWhen }>({ when, ...rest }: T): T[] => {
    const seen = when && visible(when);
    return seen === null ? [] : [{ ...rest, ...(seen && { when: seen }) } as T];
  };
  const narrowSection = (section: PresentationSection): PresentationSection[] => {
    if (!isKnownSection(section)) return [];
    if (section.kind === "view" && !reader.database(section.databaseId)) return [];
    if (section.kind === "properties") {
      const items = section.items.filter((item) => shown(item.propertyId));
      if (section.items.length && !items.length) return [];
      return conditioned({ ...section, items });
    }
    return conditioned(section);
  };

  const layouts: PresentationDocument["layouts"] = [];
  let always = false;
  for (const layout of document.layouts) {
    // A layout whose column is gone is used for every row: the ones after it never are.
    if (always) break;
    const tabs = layout.tabs.flatMap((tab) => {
      const main = tab.main.flatMap(narrowSection);
      const side = tab.side.flatMap(narrowSection);
      return tab.main.length + tab.side.length && !(main.length + side.length) ? [] : [{ ...tab, main, side }];
    });
    if (!tabs.length) continue;
    const [kept] = conditioned({ ...layout, tabs, ...(layout.header && { header: { ...layout.header, pinned: layout.header.pinned.filter(shown) } }) });
    if (!kept) continue;
    if (layout.when && !kept.when) {
      always = true;
      const other = layouts.findIndex((earlier) => !earlier.when);
      if (other >= 0) layouts.splice(other, 1);
    }
    layouts.push(kept);
  }
  return layouts.length || Object.keys(document.properties).length ? { ...document, layouts } : null;
}
