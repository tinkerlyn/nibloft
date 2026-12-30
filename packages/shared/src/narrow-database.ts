import { cellHasValue, COMPUTED_TYPES, hasOptions, type CellValue, type DatabaseProperty, type OptionInput, type SelectOption } from "./databases.js";
import { FormulaError, formulaReferences, parseFormula } from "./formula.js";
import { canControl, conditionHolds, isKnownSection, type PresentationDocument, type PresentationSection, type ShowWhen } from "./presentation.js";
import { hasConditions } from "./offered-options.js";
import { resolveLayout } from "./page-arrangement.js";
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
 * - Whoever may change none of the rows gets the layouts of those rows only, without their names, and that of a single row
 *   without its rule. Whoever may gets those for the options they are sent. The name of a section for other options isn't sent.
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
  /** Whether they may be told of what a condition names whose column is gone, or can't control anything any more. */
  gone(id: string): boolean;
}

const optionsOf = (property: DatabaseProperty): readonly SelectOption[] => property.config.options ?? [];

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

/**
 * The options of a database for somebody who may read all of its rows, and not every project that an option is offered for. One
 * that is offered only for what they can't read is left out, unless a row has it: then it comes without its condition. Any
 * other names only what they can read. `used`: the options in the cells of all rows they get. `knows`: whether they may be told
 * of a row or person that a condition names; without a column when that is gone or can't control anything any more: the option
 * is offered everywhere then, to those who knew of it before. The same columns are given back when nothing is kept from them.
 */
export function readableOptions(
  properties: DatabaseProperty[],
  knows: (column: DatabaseProperty | null, id: string) => boolean,
  used: (propertyId: string) => ReadonlySet<string>,
): DatabaseProperty[] {
  if (!properties.some(hasConditions)) return properties;
  const byId = new Map(properties.map((property) => [property.id, property]));
  const settled = new Map<string, { sent: SelectOption[]; hidden: Set<string>; changed: boolean }>();
  const settle = (property: DatabaseProperty) => {
    const known = settled.get(property.id);
    if (known) return known;
    const result = { sent: [] as SelectOption[], hidden: new Set<string>(), changed: false };
    // First, so that conditions that lead back to this column come to an end.
    settled.set(property.id, result);
    let inUse: ReadonlySet<string> | undefined;
    for (const option of optionsOf(property)) {
      const { when, ...rest } = option;
      const column = when && byId.get(when.propertyId);
      const ids = when?.isAnyOf.filter((id) => isTold(column, id));
      if (!ids || ids.length === when!.isAnyOf.length) {
        result.sent.push(option);
        continue;
      }
      result.changed = true;
      if (ids.length) result.sent.push({ ...option, when: { ...when!, isAnyOf: ids } });
      else if ((inUse ??= used(property.id)).has(option.id)) result.sent.push(rest);
      else result.hidden.add(option.id);
    }
    return result;
  };
  const isTold = (column: DatabaseProperty | undefined, id: string) => {
    if (!column || !canControl(column.type)) return knows(null, id);
    if (column.type === "relation" || column.type === "person") return knows(column, id);
    return column.type === "checkbox" || !settle(column).hidden.has(id);
  };
  const columns = properties.map((property) => {
    if (!hasConditions(property)) return property;
    const { sent, changed } = settle(property);
    return changed ? { ...property, config: { ...property.config, options: sent } } : property;
  });
  return columns.some((column, at) => column !== properties[at]) ? columns : properties;
}

/** What somebody says they had of an option when they made the list they save. */
export type OptionBefore = Pick<OptionInput, "id" | "when">;

/**
 * A list of options made from an older one, `had`: what they are sent by now and hadn't then counts as not sent, so that
 * saving takes away nothing that they never saw. A condition they had and left alone is no change to the one there is now.
 * `had` is their word, and only ever takes from what they are sent.
 */
export function fromOlderOptions(sent: readonly SelectOption[], saved: readonly OptionInput[], had: readonly OptionBefore[]) {
  const older = new Map(had.map((option) => [option.id, option]));
  return {
    sent: sent.flatMap(({ when, ...option }): SelectOption[] => {
      const was = older.get(option.id);
      if (!was) return [];
      const isAnyOf = when && was.when?.propertyId === when.propertyId ? when.isAnyOf.filter((id) => was.when!.isAnyOf.includes(id)) : [];
      return [{ ...option, ...(when && isAnyOf.length && { when: { ...when, isAnyOf } }) }];
    }),
    saved: saved.map(({ when, ...option }): OptionInput => {
      const untouched = !when ? when === undefined : sameCondition(older.get(option.id)?.when, when);
      return untouched ? option : { ...option, when };
    }),
  };
}

/**
 * Options as somebody saved them who was sent `sent` of the `stored` ones: what they weren't told of stays. An option they
 * didn't get stays as it is, in its place. One saved without a condition, or with the one they got, keeps the one it has, and
 * in one they changed the values stay that they can't read. An option that is gone from their list was deleted, except one that
 * is offered only for what they can't read.
 */
export function withUnsentOptions(stored: readonly SelectOption[], sent: readonly SelectOption[], saved: readonly OptionInput[]): SelectOption[] {
  const before = new Map(stored.map((option) => [option.id, option]));
  const got = new Map(sent.map((option) => [option.id, option]));
  const list = saved.map(({ when, ...option }): SelectOption => {
    const was = before.get(option.id);
    const shown = got.get(option.id);
    // They don't have it, and name it all the same: from an earlier list, or by a guess.
    if (was && !shown) return was;
    if (!was?.when) return when ? { ...option, when } : option;
    if (when === undefined || sameCondition(shown!.when, when)) return { ...option, when: was.when };
    if (!when) return option;
    if (when.propertyId !== was.when.propertyId) return { ...option, when };
    const told = new Set(shown!.when?.isAnyOf);
    const kept = was.when.isAnyOf.filter((id) => !told.has(id) && !when.isAnyOf.includes(id));
    return { ...option, when: { ...when, isAnyOf: [...when.isAnyOf, ...kept] } };
  });
  let next = 0;
  for (const option of stored) {
    const at = list.findIndex(({ id }) => id === option.id);
    if (at >= 0) next = at + 1;
    else if (!got.has(option.id) || (option.when && !got.get(option.id)!.when)) list.splice(next++, 0, option);
  }
  return list;
}

const sameCondition = (a: ShowWhen | null | undefined, b: ShowWhen | null | undefined) =>
  !a || !b ? !a && !b : a.propertyId === b.propertyId && a.isAnyOf.length === b.isAnyOf.length && a.isAnyOf.every((id) => b.isAnyOf.includes(id));

export function narrowDatabase({ properties, document, rows, choosing }: DatabasePart, reader: PartReader) {
  const byId = new Map(properties.map((property) => [property.id, property]));
  const sent = new Map<string, SelectOption[]>();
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
  /** An option whose limit ended with its column is for every row, but not for those who couldn't be told of it before. */
  const endedUnseen = (when: ShowWhen | undefined) => {
    const type = when && byId.get(when.propertyId)?.type;
    return !!when && !(type && canControl(type)) && !when.isAnyOf.some((id) => reader.gone(id));
  };
  /** The rows they may change for which something with this condition is meant. */
  const meantFor = (when: ShowWhen | undefined) => choosing.filter((cells) => holds(when, cells));
  /** Meant for something they can't read, it has no condition for them: they would not find it otherwise. */
  const findable = (when: ShowWhen, seen: ShowWhen) => meantFor(when).every((cells) => holds(seen, cells));

  function narrowOptions(property: DatabaseProperty) {
    const known = sent.get(property.id);
    if (known) return known;
    const kept: SelectOption[] = [];
    const hidden = new Set<string>();
    // First, so that conditions that lead back to this column come to an end.
    sent.set(property.id, kept);
    concealed.set(property.id, hidden);
    const used = new Set(rows.flatMap((cells) => cells[property.id] as string | string[] | null | undefined));
    for (const option of optionsOf(property)) {
      const { when, ...rest } = option;
      const seen = when && visible(when);
      const unseen = endedUnseen(when);
      if (!used.has(option.id) && (unseen || !meantFor(when).length)) {
        if (seen === null || unseen) hidden.add(option.id);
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
  // Without its status it is no task list for them: what else is declared would tell of a status that they don't get.
  const listless = properties.some(({ id, config }) => leftOut.has(id) && config.meaning?.includes("task.status"));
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
      if (listless && config.meaning) {
        const meaning = config.meaning.filter((name) => !name.startsWith("task."));
        if (meaning.length) config.meaning = meaning;
        else delete config.meaning;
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
  /** For options they aren't sent, and what it is called may tell of them. */
  const untold = ({ propertyId, isAnyOf }: ShowWhen) => {
    const column = byId.get(propertyId);
    return !!column && canControl(column.type) && hasOptions(column.type) && !narrowOptions(column).some(({ id }) => isAnyOf.includes(id));
  };
  const theirs = document && narrowDocument({ ...document, properties: shownWhen }, shown, seenOf, untold, reader);
  if (!theirs || choosing.length) return { properties: columns, document: theirs };
  // They can't bring about another layout than the rows have.
  const used = new Set(rows.map((cells) => resolveLayout(theirs, properties, cells)));
  const layouts = theirs.layouts.flatMap((layout) => {
    const { when, ...rest } = { ...layout, name: "" };
    return used.has(layout) ? [when && rows.length > 1 ? { ...rest, when } : rest] : [];
  });
  return { properties: columns, document: withLayouts(theirs, layouts) };
}

/** A document of which nothing remains is none. */
const withLayouts = (document: PresentationDocument, layouts: PresentationDocument["layouts"]) =>
  layouts.length || Object.keys(document.properties).length ? { ...document, layouts } : null;

/** The layouts for them; the conditions of the columns are narrowed already. */
function narrowDocument(
  document: PresentationDocument,
  shown: (propertyId: string) => boolean,
  visible: (when: ShowWhen) => ShowWhen | undefined | null,
  untold: (when: ShowWhen) => boolean,
  reader: PartReader,
): PresentationDocument | null {
  /** The same thing with its narrowed condition, or nothing. */
  const conditioned = <T extends { when?: ShowWhen }>({ when, ...rest }: T): T[] => {
    const seen = when && visible(when);
    return seen === null ? [] : [{ ...rest, ...(seen && { when: seen }) } as T];
  };
  const unnamed = (section: PresentationSection) => isKnownSection(section) && "when" in section && !!section.when && untold(section.when);
  const narrowSection = (section: PresentationSection): PresentationSection[] => {
    if (!isKnownSection(section)) return [];
    if (section.kind === "view" && !reader.database(section.databaseId)) return [];
    if (section.kind === "properties") {
      const items = section.items.filter((item) => shown(item.propertyId));
      if (section.items.length && !items.length) return [];
      // It keeps its columns, which would stand under "More" without it.
      return conditioned({ ...section, items, ...(unnamed(section) && { title: "" }) });
    }
    return unnamed(section) ? [] : conditioned(section);
  };

  const layouts: PresentationDocument["layouts"] = [];
  for (const layout of document.layouts) {
    if (layout.when && untold(layout.when)) continue;
    const tabs = layout.tabs.flatMap((tab) => {
      const main = tab.main.flatMap(narrowSection);
      const side = tab.side.flatMap(narrowSection);
      if (!(main.length + side.length)) return tab.main.length + tab.side.length ? [] : [{ ...tab, main, side }];
      // One with only such sections isn't offered to them.
      return [{ ...tab, ...([...main, ...side].every(unnamed) && { name: "" }), main, side }];
    });
    if (!tabs.length) {
      // Its header still holds for them. It is then as if somebody had deleted its sections.
      if (!layout.header) continue;
      tabs.push({ id: layout.tabs[0]!.id, name: "", main: [], side: [] });
    }
    const [kept] = conditioned({ ...layout, tabs, ...(layout.header && { header: { ...layout.header, pinned: layout.header.pinned.filter(shown) } }) });
    // One whose column is gone is never used (`resolveLayout`). Without its rule it would be the page of all rows.
    if (!kept || (layout.when && !kept.when)) continue;
    layouts.push(kept);
  }
  return withLayouts(document, layouts);
}
