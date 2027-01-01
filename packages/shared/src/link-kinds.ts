import { z } from "zod";
import type { CellValue, DatabaseProperty, DatabaseRow, FoundRow, SelectOption } from "./databases.js";
import { offeredOptions } from "./offered-options.js";
import { isClosedCategory, LINK_ROLES, linkRoleSchema, statusGroupOf, type LinkRole } from "./property-meanings.js";
import { rowKeyText } from "./row-keys.js";
import { holdsUp, progressOf, roleProperty, rowState } from "./subitems.js";

/**
 * Kinds of links between the rows of one database: switched on for the whole database, each with its columns. What holds
 * for each role stands in `LINK_ROLES`. See docs/TRACKER_CONTRACTS.md, "Meanings of columns".
 */

/** What the column of each role is called when it is made, by its text. */
export const LINK_COLUMN_NAMES = {
  parent: "subItems.parentColumn",
  children: "subItems.childrenColumn",
  blockedBy: "dependencies.blockedByColumn",
  blocks: "dependencies.blocksColumn",
  duplicates: "duplicates.duplicatesColumn",
  duplicatedBy: "duplicates.duplicatedByColumn",
  related: "related.column",
} as const satisfies Record<LinkRole, string>;

/** The roles of each kind's columns, in the order the columns are made. `related` is one column, its own other side. */
export const LINK_KINDS = {
  subItems: ["parent", "children"],
  dependencies: ["blockedBy", "blocks"],
  duplicates: ["duplicates", "duplicatedBy"],
  related: ["related"],
} as const satisfies Record<string, readonly LinkRole[]>;
export type LinkKind = keyof typeof LINK_KINDS;
const kinds = Object.keys(LINK_KINDS) as LinkKind[];

export const kindOfRole = (role: LinkRole): LinkKind => kinds.find((kind) => (LINK_KINDS[kind] as readonly LinkRole[]).includes(role))!;

type Column = Pick<DatabaseProperty, "id" | "type" | "config">;

/** The columns of a kind that a database has, in the order of `LINK_KINDS`: none when it is off. */
export const columnsOfKind = <P extends Column>(properties: readonly P[], kind: LinkKind): P[] =>
  LINK_KINDS[kind].flatMap((role) => properties.filter((p) => p.type === "relation" && p.config.role === role));

/**
 * Whether a column can become a kind of link: a relation of the database to itself that has no role yet. One that means
 * something else already (a sprint, a project) keeps that.
 */
export function canAdoptLink(databaseId: string, properties: readonly Column[], column: Column): boolean {
  const free = ({ type, config }: Column) => type === "relation" && config.databaseId === databaseId && !config.role && !config.meaning?.length;
  const twin = properties.find((p) => p.id === column.config.twinPropertyId);
  return free(column) && (!twin || free(twin));
}

/** Body of `PUT /api/databases/:id/structure`: kinds switched on or off, then a column that is there made one. */
export const setStructureInput = z.strictObject({
  subItems: z.boolean().optional(),
  dependencies: z.boolean().optional(),
  duplicates: z.boolean().optional(),
  related: z.boolean().optional(),
  adopt: z.strictObject({ propertyId: z.string().min(1).max(64), role: linkRoleSchema }).optional(),
});
export type SetStructure = z.infer<typeof setStructureInput>;

/**
 * Why a column can't become a kind yet: a row linked to itself, several entries where the kind takes one, rows that go
 * round in a circle, or an other side with more than `MAX_LINKED_ROWS` rows.
 */
export type LinkProblem = "self" | "several" | "loop" | "full";
/** The most rows named; `total` counts them all. */
export const LINK_CONFLICTS_MAX = 100;
/** Sent with the 409 `links_conflict`: nothing was changed. `row` is the one the entries of `several` and `full` belong to. */
export interface LinkConflicts {
  total: number;
  rows: { id: string; title: string; problem: LinkProblem; template?: true; trashed?: true }[];
}

/** The same as another program reads it from the answer. */
export const linkConflictsSchema: z.ZodType<LinkConflicts> = z.object({
  total: z.number().int().nonnegative(),
  rows: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        title: z.string(),
        problem: z.enum(["self", "several", "loop", "full"]),
        template: z.literal(true).optional(),
        trashed: z.literal(true).optional(),
      }),
    )
    .max(LINK_CONFLICTS_MAX),
});

// --- The section "Links" of an item's page ---

/** The order in which the section shows the links of an item, and "Link item" offers their kinds. */
export const LINK_SECTION = ["blockedBy", "blocks", "duplicates", "duplicatedBy", "related", "parent", "children"] as const satisfies readonly LinkRole[];

/** Whether a column holds links of a kind: they stand in the section, so the page doesn't list the column as a property. */
export const isLinkColumn = ({ type, config }: Pick<Column, "type" | "config">): boolean => type === "relation" && !!config.role;

/**
 * A row as a link shows it, and as the search for something to link offers it. `status`: its option in the first status
 * column. `done`: null when nothing in the database tells. `cancelled`: closed without being done, so `done` is false.
 * `holdsUp`: while it stands so, the rows it blocks wait for it.
 */
export interface LinkedRow extends FoundRow {
  status?: SelectOption;
  done: boolean | null;
  cancelled?: true;
  holdsUp?: true;
}

/** An option where it is only shown: in which rows it is offered is for those who read the column's settings. */
const optionAsShown = ({ when: _, ...option }: SelectOption): SelectOption => option;

/** `properties`: the columns the reader is sent of this row's database, so that nothing is told of any other. */
export function linkedRowOf(properties: DatabaseProperty[], row: DatabaseRow): LinkedRow {
  const idColumn = properties.find((p) => p.type === "unique_id");
  const key = idColumn && rowKeyText(idColumn.config, row.values[idColumn.id], row.keys?.[idColumn.id]);
  const column = statusColumn(properties);
  const option = column?.config.options?.find(({ id }) => id === row.values[column.id]);
  const status = option && optionAsShown(option);
  const state = rowState(properties, row);
  return {
    id: row.id,
    title: row.title,
    icon: row.icon,
    pageType: row.pageType,
    ...(key && { key }),
    ...(status && { status }),
    done: state && state === "done",
    ...(state === "cancelled" && { cancelled: true as const }),
    ...(holdsUp(properties, row) && { holdsUp: true as const }),
  };
}

/** How many of these rows are done, as `progressOf` counts. */
export const linkProgress = (rows: readonly Pick<LinkedRow, "done" | "cancelled">[]): { done: number | null; total: number } =>
  progressOf(rows.map(({ done, cancelled }) => (done === null ? null : done ? "done" : cancelled ? "cancelled" : "open")));

/**
 * What a link in a text shows of an item beside its title. Texts store the item's id alone, so this comes beside the text, in
 * `items` of an answer, and only for items with a key that the reader may read.
 */
export interface ItemMark {
  key: string;
  status?: SelectOption;
}
/** By the items' ids. An id that isn't in it is a page like any other, or nothing this reader may know of. */
export type ItemMarks = Record<string, ItemMark>;

/** None for a row without a key: a bare number names nothing. `properties`: the columns the reader is sent. */
export function itemMarkOf(properties: DatabaseProperty[], row: DatabaseRow): ItemMark | undefined {
  const { key, status } = linkedRowOf(properties, row);
  return key && /\D/.test(key) ? { key, ...(status && { status }) } : undefined;
}

/**
 * Beside a row in the answer that opens its page, where a kind of link is switched on: the rows in the cells of its link
 * columns that the reader may read, in the order of the database, and whether they may write links. Nothing says that
 * there are others.
 */
export interface RowLinks {
  rows: LinkedRow[];
  editable: boolean;
}

/** The ids in the link columns of a row, each once. */
export const linkedIds = (properties: readonly Column[], values: DatabaseRow["values"]): string[] => [
  ...new Set(properties.filter(isLinkColumn).flatMap(({ id }) => (values[id] as string[] | null | undefined) ?? [])),
];

export interface LinkGroup {
  role: LinkRole;
  column: DatabaseProperty;
  /** Sub-items in the order of the database, the others as they were linked. */
  rows: LinkedRow[];
}

/** One group for each kind the database has, also without links, in the order of the section. Rows that aren't in `rows` are left out. */
export function linkGroups(properties: DatabaseProperty[], values: DatabaseRow["values"], rows: readonly LinkedRow[]): LinkGroup[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return LINK_SECTION.flatMap((role) => {
    const column = roleProperty(properties, role);
    if (!column) return [];
    const ids = (values[column.id] as string[] | null | undefined) ?? [];
    const named = new Set(ids);
    return [{ role, column, rows: role === "children" ? rows.filter(({ id }) => named.has(id)) : ids.flatMap((id) => byId.get(id) ?? []) }];
  });
}

/**
 * The cells of an item made with "New item" from another one: the link, written from its own side so that both come into
 * being in one step or not at all, and the same project, if an ID column counts by one. Null: that kind is switched off.
 */
export function newLinkedValues(properties: DatabaseProperty[], from: Pick<DatabaseRow, "id" | "values">, role: LinkRole): Record<string, CellValue> | null {
  const otherSide = roleProperty(properties, LINK_ROLES[role].twin);
  if (!otherSide) return null;
  const values: Record<string, CellValue> = {};
  for (const { config } of properties) {
    const project = config.numberBy && from.values[config.numberBy.relationPropertyId];
    if (project && Array.isArray(project) && project.length) values[config.numberBy!.relationPropertyId] = project;
  }
  return { ...values, [otherSide.id]: [from.id] };
}

/** The column whose option a link shows. */
export const statusColumn = <P extends Column>(properties: readonly P[]): P | undefined => properties.find(({ type }) => type === "status");
/** What the status of a duplicate can be set to when it is marked as one: the options offered in that row that close it, as done or as cancelled. */
export const closingOptions = (properties: readonly Column[], values: DatabaseRow["values"]): SelectOption[] => {
  const column = statusColumn(properties);
  return column ? offeredOptions(column, { properties, values }).filter((option) => isClosedCategory(statusGroupOf(option))) : [];
};
