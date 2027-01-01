import { cellHasValue, COMPUTED_TYPES, type CellValue, type DatabaseProperty, type DatabaseSummary, type RelatedRow } from "./databases.js";
import { isLinkColumn } from "./link-kinds.js";
import { hasConditions, offeredOptions, withStartingStatus } from "./offered-options.js";
import { arrangePage, layoutSections, resolveLayout, sectionApplies, type PageArrangement } from "./page-arrangement.js";
import type { PresentationDocument, ShowWhen } from "./presentation.js";
import { rolesOf, type SpaceOf } from "./property-meanings.js";

/**
 * "New item": one window that makes a row of any database. Here: which of its columns are the "project" and the "type",
 * which template fits what was chosen, what the window shows and what it sends. The web uses it, and so can the iPad.
 * See docs/DATABASES.md, "New item from anywhere".
 */

/** The columns that are asked for first, and that "Create another" keeps. Neither has to be there. */
export interface LeadingColumns {
  project?: string;
  type?: string;
}

/** A row template of a database as the window needs it: what it fills in. */
export interface NewItemTemplate {
  id: string;
  title: string;
  icon: string | null;
  pageType: string;
  /** The cells it starts a row with, as far as this person could write them. */
  values: Record<string, CellValue>;
}

/** What the window needs of a database, without any of its rows. */
export interface NewItemSettings {
  id: string;
  title: string;
  icon: string | null;
  workspaceId: string;
  /** The columns this person gets. */
  properties: DatabaseProperty[];
  presentation: PresentationDocument | null;
  templates: NewItemTemplate[];
  /** The template a new row gets where none is chosen. */
  defaultTemplateId: string | null;
  /** Titles and keys of the rows that templates and conditions name, by id. */
  related: Record<string, RelatedRow>;
  /** Names for the ids in templates' person cells, by id. */
  people: Record<string, string>;
  leading: LeadingColumns;
  /** They may make rows in these projects only: a project has to be chosen. */
  createIn?: string[];
  /** The column that names a row's project, in a database whose projects are shared one by one. */
  accessPropertyId?: string;
}

/**
 * Whether the page of an item with these cells has the section "Files": its own layout has it, for a row like this. A file
 * shows there, and needs no line in the text. A layout of other items says nothing of this one, and the standard page has none.
 */
export function listsFiles(document: PresentationDocument | null | undefined, properties: readonly DatabaseProperty[], values: Readonly<Record<string, CellValue>>): boolean {
  const layout = resolveLayout(document, properties, values);
  return !!layout && layoutSections(layout).some((section) => section.kind === "files" && sectionApplies(section, properties, values));
}

/** A database in the window's list. */
export type NewItemDatabase = DatabaseSummary;

/** A row that already exists and reads like the one being written. */
export interface SimilarItem {
  id: string;
  title: string;
  icon: string | null;
  pageType: string;
  /** Its key (WEB-12), if the database has keys. */
  key?: string;
}

export const SIMILAR_MAX = 3;

const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string" && !!id);

/**
 * The project and the type of a database's rows. What the columns are said to mean goes first; else what the database does
 * with them: a project numbers the items or decides what is offered, a type decides how the page looks.
 */
export function leadingColumns(
  database: { workspaceId: string; properties: readonly DatabaseProperty[] },
  document: PresentationDocument | null | undefined,
  spaceOf: SpaceOf,
  accessPropertyId?: string | null,
): LeadingColumns {
  const { properties } = database;
  const { columns } = rolesOf(database, spaceOf);
  const byId = new Map(properties.map((property) => [property.id, property]));
  const of = (id: string | null | undefined, type: DatabaseProperty["type"]) => {
    const property = id ? byId.get(id) : undefined;
    return property?.type === type && !isLinkColumn(property) ? property.id : undefined;
  };
  const conditions = (list: readonly (ShowWhen | undefined)[]) => list.flatMap((when) => (when ? [when.propertyId] : []));
  const layouts = conditions((document?.layouts ?? []).map(({ when }) => when));
  const deciding = [
    ...layouts,
    ...conditions(properties.flatMap((property) => (property.config.options ?? []).map(({ when }) => when))),
    ...conditions(Object.values(document?.properties ?? {})),
  ];
  const first = (ids: readonly (string | undefined)[], type: DatabaseProperty["type"]) => ids.map((id) => of(id, type)).find(Boolean);

  const project =
    of(columns["tracker.project"]?.id, "relation") ??
    first(
      properties.map((property) => (property.type === "unique_id" ? property.config.numberBy?.relationPropertyId : undefined)),
      "relation",
    ) ??
    of(accessPropertyId, "relation") ??
    first(deciding, "relation");
  const type = of(columns["tracker.type"]?.id, "select") ?? first(deciding, "select");
  return { ...(project && { project }), ...(type && { type }) };
}

/**
 * The template for what was chosen. `chosen`: the project and the type the person picked themselves. A template that says
 * something else for one of them is out. Of the rest, the one that presets most of what was chosen, then one that presets
 * nothing else of the two, the type counting more than the project. If none presets anything that was chosen, the
 * database's default. Null: a blank row.
 */
export function bestTemplate(
  templates: readonly NewItemTemplate[],
  defaultTemplateId: string | null,
  leading: LeadingColumns,
  chosen: Readonly<Record<string, CellValue>>,
): string | null {
  const columns = [leading.type, leading.project].filter((id): id is string => !!id);
  let best: { id: string; score: number[] } | null = null;
  for (const [at, template] of templates.entries()) {
    const matches: number[] = [];
    let unasked = 0;
    let conflict = false;
    for (const column of columns) {
      const preset = idsOf(template.values[column]);
      const wanted = idsOf(chosen[column]);
      if (!preset.length) matches.push(0);
      else if (!wanted.length) {
        matches.push(0);
        unasked++;
      } else if (preset.some((id) => wanted.includes(id))) matches.push(1);
      else conflict = true;
    }
    const count = matches.reduce((total, one) => total + one, 0);
    if (conflict || !count) continue;
    // Compared from the left, larger is better.
    const score = [count, -unasked, ...matches, Number(template.id === defaultTemplateId), -at];
    if (!best || compare(score, best.score) > 0) best = { id: template.id, score };
  }
  return best?.id ?? (templates.some(({ id }) => id === defaultTemplateId) ? defaultTemplateId : null);
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** The templates that can be used with what was chosen: whoever makes rows in some projects only has those of the chosen one. */
export function templatesFor(
  { templates, leading, createIn }: Pick<NewItemSettings, "templates" | "leading" | "createIn">,
  chosen: Readonly<Record<string, CellValue>>,
): NewItemTemplate[] {
  const { project } = leading;
  if (!createIn || !project) return templates;
  const wanted = idsOf(chosen[project]);
  return templates.filter(({ values }) => idsOf(values[project]).some((id) => wanted.includes(id)));
}

/** The template for what was chosen, of those that can be used with it (`bestTemplate`). */
export const templateFor = (
  settings: Pick<NewItemSettings, "templates" | "defaultTemplateId" | "leading" | "createIn">,
  chosen: Readonly<Record<string, CellValue>>,
): string | null => bestTemplate(templatesFor(settings, chosen), settings.defaultTemplateId, settings.leading, chosen);

/** Columns that a new row has no field for: the title has its own, the others are computed, or are links that are added on the item. */
export const hasNoField = (property: DatabaseProperty): boolean =>
  property.type === "title" || COMPUTED_TYPES.includes(property.type) || isLinkColumn(property);

export interface NewItemCells {
  /** The cells as the row will have them: those of the template, and over them what was typed and still fits. */
  values: Record<string, CellValue>;
  /** The columns that the window shows, as the page of an item does. Without those asked for first. */
  arranged: PageArrangement;
  /** What to send beside the template: what was typed, as far as it still fits. Null: the template's preset taken out. */
  send: Record<string, CellValue>;
}

/**
 * The cells of the row being written. `typed`: what the person entered, by column; null for a cell they emptied. What no
 * longer fits (an option that this project doesn't offer, a property that isn't there for this type) is left out here and
 * stays in `typed`, so that it returns with the project or type it fits.
 */
export function newItemCells(
  settings: Pick<NewItemSettings, "properties" | "presentation" | "templates" | "leading">,
  templateId: string | null,
  typed: Readonly<Record<string, CellValue>>,
): NewItemCells {
  const { properties, presentation, leading } = settings;
  const preset = settings.templates.find(({ id }) => id === templateId)?.values ?? {};
  const byId = new Map(properties.map((property) => [property.id, property]));
  const fitting = new Map(Object.entries(typed).filter(([id]) => byId.has(id)));
  const merged = () => {
    const values: Record<string, CellValue> = { ...preset };
    for (const [id, value] of fitting) {
      if (value === null) delete values[id];
      else values[id] = value;
    }
    return values;
  };

  // An option that is taken out can be what another column's options depend on: until nothing changes.
  let values = merged();
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, value] of fitting) {
      const property = byId.get(id)!;
      if (value === null || !hasConditions(property)) continue;
      const offered = new Set(offeredOptions(property, { properties, values }).map((option) => option.id));
      const kept = idsOf(value).filter((option) => offered.has(option));
      if (kept.length === idsOf(value).length) continue;
      if (kept.length) fitting.set(id, kept);
      else fitting.delete(id);
      changed = true;
      values = merged();
    }
  }
  values = withStartingStatus(properties, values, new Set(Object.keys(values)));

  const first = new Set([leading.project, leading.type]);
  const arranged = arrangePage({
    document: presentation,
    properties,
    values,
    elsewhere: (id) => first.has(id) || hasNoField(byId.get(id)!),
    // "Only with a value" goes by what the template fills in: a field doesn't move while somebody fills it in.
    hasValue: (property) => cellHasValue(property, preset[property.id]),
  });
  // Without a field here because of a condition: nothing of it is sent.
  const away = new Set(arranged.hidden.filter(({ reason }) => reason === "condition" || reason === "section").map(({ propertyId }) => propertyId));
  const send: Record<string, CellValue> = {};
  for (const [id, value] of fitting) {
    const property = byId.get(id)!;
    if (hasNoField(property) || (away.has(id) && !first.has(id))) continue;
    if (value !== null || preset[id] !== undefined) send[id] = value;
  }
  return { values, arranged, send };
}
