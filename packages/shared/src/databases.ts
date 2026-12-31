import { jsonPageTypeSchema } from "./page-types.js";
import { z } from "zod";
import type { PageRole } from "./pages.js";
import { CALC_FUNCTIONS, type CalcFunction, type CalcResult } from "./calculations.js";
import type { FormulaResult } from "./formula.js";
import { relatedGroupsSchema, VIEW_FILTER_MAX_ROWS, VIEW_TYPES, viewFilters, viewFilterSchema, viewSortSchema, type GroupAxis, type RelatedGroups, type ViewFilter, type ViewSort, type ViewType } from "./views.js";
import { t } from "./i18n/index.js";
import { buttonConfigSchema } from "./buttons.js";
import { MAX_LINKED_ROWS } from "./link-changes.js";
import { propertyMeaningSettingsSchema, STATUS_CATEGORIES, statusGroupOf, type StatusCategory } from "./property-meanings.js";
import type { RowKeys } from "./row-keys.js";
import { showWhenSchema } from "./when-schema.js";
export { statusGroupOf };

export const PROPERTY_TYPES = [
  "title",
  "text",
  "number",
  "currency",
  "percent",
  "date",
  "select",
  "multi_select",
  "status",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "file",
  "created_time",
  "last_edited_time",
  "created_by",
  "last_edited_by",
  "unique_id",
  "relation",
  "rollup",
  "formula",
  "button",
  "plugin",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Types computed by the server; their cells cannot be edited. */
export const COMPUTED_TYPES: readonly PropertyType[] = ["created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id", "rollup", "formula", "button"];
/** Types whose cells hold user ids. */
export const PEOPLE_TYPES: readonly PropertyType[] = ["person", "created_by", "last_edited_by"];
/** Types that need their own settings: a column can't be converted to or from them. */
export const STRUCTURAL_TYPES: readonly PropertyType[] = ["relation", "rollup", "formula", "button", "plugin"];
/** Types that can be created by users (the title column always exists, exactly once). */
export const CREATABLE_TYPES = PROPERTY_TYPES.filter((t) => t !== "title");

/** Offered for amounts. */
export const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "CAD", "JPY"];

export const OPTION_COLORS = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

/** Categories of a status column's options, in workflow order (Backlog, To do, In progress, Done, Cancelled). */
export const STATUS_GROUPS = STATUS_CATEGORIES;
export type StatusGroup = StatusCategory;

export const selectOptionSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  color: z.enum(OPTION_COLORS).default("gray"),
  /** status: the category the option belongs to. */
  group: z.enum(STATUS_GROUPS).optional(),
  /** Offered only in rows that meet this condition. Absent: in all. A cell may hold the option all the same (offered-options.ts). */
  when: showWhenSchema.optional(),
});
export type SelectOption = z.infer<typeof selectOptionSchema>;

/** The category of an option for a reader that may be older than whoever sends it, as an iPad app is. `statusGroupOf` reads it. */
export const anyStatusGroup = z.custom<StatusGroup>((group) => typeof group === "string" && group.length > 0 && group.length <= 64).optional();

/** Types whose cells hold one option id. */
export const SINGLE_OPTION_TYPES: readonly PropertyType[] = ["select", "status"];
/** Types whose settings hold a list of options. */
export const OPTION_TYPES: readonly PropertyType[] = ["select", "multi_select", "status"];
export const hasOptions = (type: PropertyType) => OPTION_TYPES.includes(type);
export const isSingleOption = (type: PropertyType) => SINGLE_OPTION_TYPES.includes(type);

/**
 * Options as stored for a column type: a status column's options all have a category and are
 * sorted by category (keeping their order inside each one); other columns' have none. A category this version doesn't know
 * stays as it is.
 */
export function normalizeOptions(type: PropertyType, options: SelectOption[]): SelectOption[] {
  if (type !== "status") return options.map(({ group: _g, ...o }) => o);
  return STATUS_GROUPS.flatMap((g) => options.filter((o) => statusGroupOf(o) === g).map((o) => ({ ...o, group: o.group ?? g })));
}

/** Address a phone number calls (tel:), or null when it has no digit. */
export function phoneHref(value: string): string | null {
  const n = value.replace(/[^\d+]/g, "");
  return /\d/.test(n) ? `tel:${n}` : null;
}

/** Options a new status column starts with. "Backlog" and "Cancelled" are for those who add options to them. */
export function defaultStatusOptions(): SelectOption[] {
  return [
    { id: "not_started", name: t("status.notStarted"), color: "gray", group: "todo" },
    { id: "in_progress", name: t("status.inProgress"), color: "blue", group: "in_progress" },
    { id: "done", name: t("status.done"), color: "green", group: "done" },
  ];
}

/** Of the values in all conditions of a column's options together: a device's command holds the whole list. */
export const OPTION_CONDITIONS_MAX = 3000;

const options = <T extends z.ZodType<{ when?: z.infer<typeof showWhenSchema> | null }>>(option: T) =>
  z
    .array(option)
    .max(500)
    .refine((list) => list.reduce((total, { when }) => total + (when?.isAnyOf.length ?? 0), 0) <= OPTION_CONDITIONS_MAX)
    .optional();

export const propertyConfigSchema = z
  .object({
    /** select / multi_select / status */
    options: options(selectOptionSchema),
    /** currency: ISO 4217 code */
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    /** number / currency / percent */
    decimals: z.number().int().min(0).max(8).optional(),
    /** date */
    includeTime: z.boolean().optional(),
    /** percent: shown as a number (default) or as a progress bar */
    showAs: z.enum(["number", "bar"]).optional(),
    /** unique_id: written before the number, e.g. TASK for TASK-12 */
    prefix: z
      .string()
      .trim()
      .regex(/^[\p{L}\p{N}_]{0,20}$/u)
      .optional(),
    /** relation: the related database. Set at creation. */
    databaseId: z.string().min(1).optional(),
    /** relation: the matching property in the related database, for two-way relations. Managed by the server. */
    twinPropertyId: z.string().min(1).nullable().optional(),
    /**
     * relation of a database to itself: which side of which kind of link it is (`LINK_ROLES`). Set by the server when the
     * kind is switched on or the column is made one (link-kinds.ts); fixed afterwards.
     */
    role: propertyMeaningSettingsSchema.shape.role,
    /** relation with the "blocks" role: moving a row's dates moves the rows it blocks by as many days. */
    shiftDependents: z.boolean().optional(),
    /** relation, person: one entry only. With `meaning`, set in a way of its own, see property-meanings.ts. */
    single: propertyMeaningSettingsSchema.shape.single,
    /** What the column is for Nibloft, whatever its name. Read it with `rolesOf` only. */
    meaning: propertyMeaningSettingsSchema.shape.meaning,
    /** unique_id: each project counts for itself. Set in the same way. */
    numberBy: propertyMeaningSettingsSchema.shape.numberBy,
    /** rollup: relation of this database to follow */
    relationPropertyId: z.string().min(1).optional(),
    /** rollup: property of the related database to compute */
    targetPropertyId: z.string().min(1).optional(),
    /** rollup: what to compute */
    rollupFunction: z.enum(["show_original", ...CALC_FUNCTIONS] as [string, ...string[]]).optional(),
    /** formula: the expression, e.g. prop("Montant") * 1.2 */
    expression: z.string().max(5000).optional(),
    /** formula: how a number result is shown (with currency / decimals above) */
    formulaFormat: z.enum(["number", "currency", "percent"]).optional(),
    /** button: what it does when clicked */
    button: buttonConfigSchema.optional(),
    /** plugin: the plugin and which of its column types draws and edits the cells. Set at creation. */
    plugin: z.object({ id: z.string().regex(/^[a-z0-9_]{2,40}$/), type: z.string().regex(/^[a-z0-9_]{2,40}$/) }).optional(),
  })
  .strict();
export type PropertyConfig = z.infer<typeof propertyConfigSchema>;

/** The settings a new column of a type starts with, and one that changes to it. */
export function defaultPropertyConfig(type: PropertyType): PropertyConfig {
  switch (type) {
    case "select":
    case "multi_select":
      return { options: [] };
    case "status":
      return { options: defaultStatusOptions() };
    case "currency":
      return { currency: "EUR", decimals: 2 };
    case "percent":
      return { decimals: 0 };
    default:
      return {};
  }
}

export interface DatabaseProperty {
  id: string;
  name: string;
  type: PropertyType;
  config: PropertyConfig;
  position: number;
}

export interface DateValue {
  start: string;
  end?: string | null;
}
export interface FileValue {
  id: string;
  name: string;
}

/** Computed value of a rollup cell. */
export type RollupValue =
  | { kind: "list"; values: CellValue[] }
  | CalcResult;

/** Value stored in a cell, by property type. `null` means empty. Relations hold row ids. */
export type CellValue = string | number | boolean | string[] | DateValue | FileValue[] | RollupValue | FormulaResult | null;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/, { error: () => t("validation.invalidDate") });

/**
 * Whether a cell has something to show, for "only properties with a value" on an opened row. An unchecked box, an empty
 * list and a formula or rollup without a result count as empty; a button is an action, never empty.
 */
export function cellHasValue(prop: Pick<DatabaseProperty, "type">, v: CellValue | undefined): boolean {
  return prop.type === "button" || filled(v);
}

function filled(v: CellValue | undefined): boolean {
  if (v === null || v === undefined || v === "" || v === false) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v !== "object" || !("kind" in v)) return true;
  // A rollup listing the cells it gathers, or a formula's list.
  if (v.kind === "list") return "values" in v ? v.values.some(filled) : v.value.length > 0;
  if (v.kind === "text") return v.value !== "";
  if (v.kind === "boolean") return v.value;
  return true;
}

/** Validation of a value written by a user, per property type. */
export function valueSchema(type: PropertyType): z.ZodType<CellValue> {
  switch (type) {
    // A plugin column keeps a text, which the plugin reads and writes as it likes (a number, JSON…).
    case "title":
    case "text":
    case "plugin":
      return z.string().max(20000).nullable() as z.ZodType<CellValue>;
    case "number":
    case "currency":
    case "percent":
      return z.number().finite().nullable() as z.ZodType<CellValue>;
    case "date":
      return z.object({ start: isoDate, end: isoDate.nullable().optional() }).nullable() as z.ZodType<CellValue>;
    case "select":
    case "status":
      return z.string().min(1).max(64).nullable() as z.ZodType<CellValue>;
    case "relation":
      return z.array(z.string().min(1).max(64)).max(MAX_LINKED_ROWS).nullable() as z.ZodType<CellValue>;
    case "multi_select":
    case "person":
      return z.array(z.string().min(1).max(64)).max(100).nullable() as z.ZodType<CellValue>;
    case "checkbox":
      return z.boolean().nullable() as z.ZodType<CellValue>;
    case "url":
      // Addresses that run code when clicked are refused; the interface only links the kinds it knows (see linkHref).
      return z
        .string()
        .trim()
        .max(2000)
        .refine((v) => !UNSAFE_URL.test(v.replace(/[\u0000-\u0020]/g, "")))
        .nullable() as z.ZodType<CellValue>;
    case "email":
      return z.string().trim().max(254).nullable() as z.ZodType<CellValue>;
    case "phone":
      return z.string().trim().max(50).nullable() as z.ZodType<CellValue>;
    case "file":
      return z.array(z.object({ id: z.string().uuid(), name: z.string().max(255) })).max(50).nullable() as z.ZodType<CellValue>;
    default:
      return z.never() as unknown as z.ZodType<CellValue>;
  }
}

export interface ViewColumn {
  propertyId: string;
  width?: number;
  hidden?: boolean;
  /**
   * The column has a condition ("show when Project is Web"), and the server says whether the view shows it. Only the server
   * sets this. It drops it when a person shows, hides or resizes the column: it is theirs from then on. Clients
   * may send it back or leave it out; false says that the entry is somebody's choice.
   */
  auto?: boolean;
  /** Beside `auto`: the column has this place in the view, and keeps it. Without, it stands where one stands that isn't listed. */
  placed?: boolean;
}

/** Orders the properties by the view settings; properties missing from the view come last. */
export function orderedColumns(properties: readonly DatabaseProperty[], columns: readonly ViewColumn[] = []) {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const out: { prop: DatabaseProperty; col: ViewColumn }[] = [];
  const unplaced = new Map<string, ViewColumn>();
  for (const c of columns) {
    const p = byId.get(c.propertyId);
    if (p && c.auto && c.hidden && !c.placed) unplaced.set(p.id, c);
    else if (p) {
      out.push({ prop: p, col: c });
      byId.delete(p.id);
    }
  }
  for (const p of byId.values()) out.push({ prop: p, col: unplaced.get(p.id) ?? { propertyId: p.id } });
  // The title column always comes first.
  return out.sort((a, b) => Number(b.prop.type === "title") - Number(a.prop.type === "title"));
}

export interface ViewConfig {
  /** Column order and display settings. Properties missing from the list are shown at the end. */
  columns?: ViewColumn[];
  /** Calculation shown under each column, by property id. */
  calculations?: Record<string, CalcFunction>;
  filters?: ViewFilter[];
  /** "and" (default): rows match every filter. "or": rows match at least one. */
  filterMode?: "and" | "or";
  /** Filters shown as chips above the rows, one per column: rows match all of them, and the (advanced) filters above. */
  simpleFilters?: ViewFilter[];
  /** Applied in order: the first sort decides, the next ones break ties. */
  sorts?: ViewSort[];
  /** Property whose values split the rows into groups (board columns). */
  groupBy?: string | null;
  /** Grouped by a status column: by the categories of its options, not by the options (`groupsByCategory`). */
  groupCategories?: boolean;
  /** Groups folded away (table, list, gallery, timeline) or hidden (board), by group key. */
  collapsedGroups?: string[];
  /** Groups (board columns) put in order by hand, by group key; groups missing from it keep their natural place. */
  groupOrder?: string[];
  /** Grouped by a relation: which related rows are groups. Absent: see `relatedGroupsOf`. */
  relatedGroups?: RelatedGroups;
  /** Board: property whose values split the cards into groups across all the columns (rows of columns). */
  subGroupBy?: string | null;
  /** Board: as `groupCategories`, for `subGroupBy`. */
  subGroupCategories?: boolean;
  /** Board: groups of `subGroupBy` folded away, by group key. */
  collapsedSubGroups?: string[];
  /** Board: groups of `subGroupBy` put in order by hand, by group key. */
  subGroupOrder?: string[];
  /** Board: as `relatedGroups`, for `subGroupBy`. */
  relatedSubGroups?: RelatedGroups;
  /** Calendar and timeline: the date column rows are placed on (else the first date column). */
  dateProperty?: string | null;
  /** Calendar: a month or a week at a time. */
  calendarMode?: "month" | "week";
  /** Timeline: width of a day, from days to months. */
  timelineScale?: "day" | "week" | "month";
  /** Gallery: shows the row's cover or first image at the top of its card (default true). */
  showPreview?: boolean;
  /** Gallery: how wide the cards are (default medium); there are as many in a row as fit. */
  cardSize?: "small" | "medium" | "large";
}

export const viewConfigSchema = z
  .object({
    columns: z
      .array(
        z.object({
          propertyId: z.string().min(1),
          width: z.number().int().min(60).max(1200).optional(),
          hidden: z.boolean().optional(),
          auto: z.boolean().optional(),
          placed: z.boolean().optional(),
        }),
      )
      .max(500)
      .optional(),
    calculations: z.record(z.string(), z.enum(CALC_FUNCTIONS)).optional(),
    filters: z.array(viewFilterSchema).max(50).optional(),
    filterMode: z.enum(["and", "or"]).optional(),
    simpleFilters: z.array(viewFilterSchema).max(50).optional(),
    sorts: z.array(viewSortSchema).max(20).optional(),
    groupBy: z.string().min(1).max(64).nullable().optional(),
    groupCategories: z.boolean().optional(),
    collapsedGroups: z.array(z.string().max(500)).max(500).optional(),
    groupOrder: z.array(z.string().max(500)).max(500).optional(),
    relatedGroups: relatedGroupsSchema.optional(),
    subGroupBy: z.string().min(1).max(64).nullable().optional(),
    subGroupCategories: z.boolean().optional(),
    collapsedSubGroups: z.array(z.string().max(500)).max(500).optional(),
    subGroupOrder: z.array(z.string().max(500)).max(500).optional(),
    relatedSubGroups: relatedGroupsSchema.optional(),
    dateProperty: z.string().min(1).max(64).nullable().optional(),
    calendarMode: z.enum(["month", "week"]).optional(),
    timelineScale: z.enum(["day", "week", "month"]).optional(),
    showPreview: z.boolean().optional(),
    cardSize: z.enum(["small", "medium", "large"]).optional(),
  })
  .passthrough()
  .refine((config) => viewFilters(config).reduce((count, f) => count + (f.rowIds?.length ?? 0), 0) <= VIEW_FILTER_MAX_ROWS, {
    path: ["filters"],
    error: () => t("filter.viewRowsLimit", { max: VIEW_FILTER_MAX_ROWS }),
  });

export interface DatabaseViewInfo {
  id: string;
  name: string;
  type: ViewType;
  config: ViewConfig;
  position: number;
  /** On a public page: the rows of the view, in order, already filtered and sorted by the server. */
  rowIds?: string[];
  /** On a public page: the related rows its relations are grouped by, in order. Those without a row of the view aren't among them. */
  relatedGroups?: Partial<Record<GroupAxis, string[]>>;
  /** On a public page, of a board: the options that are columns also without a card, where these aren't all that are sent. */
  optionGroups?: string[];
}

/** What `GET /api/databases/:id/groups` answers: rows a relation can be grouped by, some at a time. */
export interface RelatedGroupsPage {
  rows: FoundRow[];
  /** Asks for those after them. */
  nextCursor: string | null;
  /** Of those after them, the ids of rows that a row links to, in the same order: they are groups too, wherever they come. */
  later?: string[];
  /** Whether the asker may link rows to them: else no row can be dropped in these groups. */
  writable: boolean;
  /** Those of `rows` that the asker may not link rows to, though they may others; "" for taking the link away. Left out where there are none. */
  readOnly?: string[];
}

/** For an editor of single rows, and not of the whole database: what they can't do with the cells of these. */
export interface CellLimits {
  /** Columns they can't write. */
  fixed?: string[];
  /** Relations that can't lose an entry: one can be added, or take the place of another. */
  kept?: string[];
  /** Only somebody who can read the row can be named in it: `GET /api/databases/:id/rows/:rowId/people` lists them. */
  readers?: true;
}

/** A row as a picker of related rows offers it (`GET /api/databases/:id/rows/search`). `key`: what its first ID column shows. */
export type FoundRow = Pick<DatabaseRow, "id" | "title" | "icon" | "pageType"> & { key?: string };

export interface DatabaseRow {
  id: string;
  pageType: string;
  title: string;
  icon: string | null;
  /** Values by property id, computed properties included. */
  values: Record<string, CellValue>;
  /** Its keys (WEB-12), by ID column. Written by the server alone; see row-keys.ts. */
  keys?: RowKeys;
  /** The row page's cover, or (for galleries) the first image of its content. */
  cover: string | null;
  coverPosition: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  /** What the reader may do with this row, where that is more than their role on the database (`roleOfRow`). */
  role?: PageRole;
}

/** What somebody may do with a row of a database they were sent. */
export const roleOfRow = (database: Pick<DatabaseData, "role">, row: Pick<DatabaseRow, "role"> | null | undefined): PageRole => row?.role ?? database.role;

/**
 * The id of the view that somebody with a part of a database gets where no view is stored that they may see: a plain table, of
 * the rows of the page it is on. Nothing can be changed or asked by this id: the first change makes a view (`newViewInput`).
 */
export const UNSAVED_VIEW = "";

export interface DatabaseData {
  id: string;
  title: string;
  icon: string | null;
  role: PageRole;
  /**
   * The reader has no role on the database, only some projects whose rows it holds: `rows`, columns, options and views are cut
   * down to what these tell, and the database itself can't be opened as a page. `role` is "viewer" then.
   */
  partial?: true;
  /** For somebody who may not make rows everywhere: the projects in which they may. */
  createIn?: string[];
  /** With `createIn`: the column that names the project of a row. A row they make needs one of these there, and keeps one. */
  accessPropertyId?: string;
  limits?: CellLimits;
  /** Columns and views can't be changed (rows still can). */
  locked: boolean;
  properties: DatabaseProperty[];
  views: DatabaseViewInfo[];
  rows: DatabaseRow[];
  /** Names of the people referenced by person / created_by cells. */
  people: Record<string, string>;
  /** Rows referenced by relation cells, when the reader can see their database. */
  related: Record<string, RelatedRow>;
  /** For each rollup property: the property it computes, or null when unavailable. */
  rollupTargets: Record<string, DatabaseProperty | null>;
  /** Row templates, offered when adding a row. */
  templates: RowTemplate[];
  /** Template new rows start from, unless another (or a blank row) is chosen. */
  defaultTemplateId: string | null;
  /**
   * Shown in a linked view (another page): `views` are that block's own, and these say whether the reader may change
   * them (an editor of the page may, even if they can only read the database).
   */
  linked?: {
    pageId: string;
    blockId: string;
    canEditViews: boolean;
    /**
     * Shown as a section of that page, whose id is `blockId`: `views` has the one it shows, or none when that is gone. `within`:
     * the relation in which the rows name the page (`ViewContext.within`). `shared`: the view is one of the database's own.
     */
    section?: { within?: string; shared: boolean };
  };
  /** On a public page: the rows that each blocked row waits for, as far as visitors are shown both. Elsewhere see `openBlockers`. */
  blockers?: Record<string, string[]>;
  /** Those of `views` a public link shows, when there are any: changing them changes what visitors see. */
  publicViews?: string[];
  /** Those of `views` this reader watches, when there are any. */
  watchedViews?: string[];
}

export interface RowTemplate {
  id: string;
  title: string;
  icon: string | null;
  /** With `createIn`: the project whose rows it is for. */
  project?: string;
}

export interface RelatedRow {
  pageType?: string | null;
  title: string;
  icon: string | null;
  databaseId: string;
  /** Shown before the title: the first of them. */
  keys?: RowKeys;
}

/** A database the user can link to. */
export interface DatabaseSummary {
  id: string;
  title: string;
  icon: string | null;
  workspaceId: string;
  /** They have only the rows of some projects of it, and may make rows in these projects. */
  partial?: true;
  createIn?: string[];
}

export const createDatabaseInput = z.object({
  workspaceId: z.string().min(1),
  parentId: z.string().min(1).nullable().default(null),
  title: z.string().max(500).default(""),
});

export const createPropertyInput = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.enum(PROPERTY_TYPES).refine((type) => type !== "title", { error: () => t("validation.oneTitleColumn") }),
  config: propertyConfigSchema.default({}),
  /** relation: also add a matching property to the related database. */
  twoWay: z.boolean().optional(),
});

/**
 * An option in a change to a column. Without `when`, its condition stays as it is: a client that doesn't know of conditions
 * takes none away, and one that wasn't told of a part of them neither. Null: offered in all rows from now on.
 */
export const optionInput = selectOptionSchema.extend({ when: showWhenSchema.nullable().optional() });
export type OptionInput = z.infer<typeof optionInput>;

export const updatePropertyInput = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  type: z.enum(PROPERTY_TYPES).optional(),
  config: propertyConfigSchema.extend({ options: options(optionInput) }).optional(),
  position: z.number().int().min(0).optional(),
});

/**
 * The same as the web and the API send it. `optionsBefore`: the options as they were when the list in `config` was made from
 * them. Only those can be deleted by leaving them out: others may have been shared with this person since.
 */
export const savePropertyInput = updatePropertyInput.extend({
  optionsBefore: z
    .array(z.object({ id: selectOptionSchema.shape.id, when: showWhenSchema.nullish() }))
    .max(500)
    .optional(),
});

export const rowInput = z.object({
  title: z.string().max(500).optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  /**
   * New rows: relation columns to link to the rows of the related database with these ids, or whose title matches these
   * texts (a view's filters on them, see `linkedRow`). One without a single match, or a column `values` already sets, is
   * left alone.
   */
  links: z.record(z.string(), z.array(z.string().max(500)).max(20)).optional(),
  /** New rows: the template to start from. Absent: the database's default template; null: a blank row. */
  templateId: z.string().min(1).max(64).nullable().optional(),
  /** New rows: placed right after this row (null: first). Absent: last. */
  after: z.string().min(1).max(64).nullable().optional(),
});

export const createRowInput = rowInput.extend({ pageType: jsonPageTypeSchema.optional() });

/** Puts a row right after another one (null: first), in the database's manual order. */
export const moveRowInput = z.object({
  after: z.string().min(1).max(64).nullable(),
});

/**
 * A place in the database's manual order, the one order that all views without a sort show: right after a row, right
 * before one, or before all of them (`after: null`). To be the first of a group is to be right before its first row:
 * before all rows, it would also pass those of the other groups.
 */
export type RowPlace = { after: string | null } | { before: string };
export const rowPlaceFields = { after: moveRowInput.shape.after.optional(), before: moveRowInput.shape.after.unwrap().optional() };
type PlaceFields = { after?: string | null; before?: string };
export const placeOf = ({ after, before }: PlaceFields): RowPlace | undefined =>
  before !== undefined ? { before } : after !== undefined ? { after } : undefined;
export const onePlace = ({ after, before }: PlaceFields) => after === undefined || before === undefined;

/** What the move route takes: one place. */
export const placeRowInput = z.object(rowPlaceFields).refine((input) => onePlace(input) && !!placeOf(input));

/** Changes of a row: its cells, its place, or both at once. */
export const updateRowInput = rowInput.extend(rowPlaceFields).refine(onePlace);

/**
 * The place at `index` between rows that somebody sees, of a group or a whole view, without the row that is moved: right
 * after the one above it, or right before the first one. Between two rows of the one order it is between them in every
 * view, whatever rows the others show. None where there are no rows: the row keeps the place it has.
 */
export function placeAt(rows: readonly { id: string }[], index: number): RowPlace | undefined {
  const above = rows[index - 1];
  if (above) return { after: above.id };
  return rows[0] && { before: rows[0].id };
}

export const ORDER_STEPS = ["top", "up", "down", "bottom"] as const;
export type OrderStep = (typeof ORDER_STEPS)[number];
/** Where a step takes a row among those of its group, as somebody sees them; none when it is there already. */
export function placeAfterStep(rows: readonly { id: string }[], rowId: string, step: OrderStep): { place: RowPlace; index: number } | undefined {
  const at = rows.findIndex(({ id }) => id === rowId);
  const index = { top: 0, up: at - 1, down: at + 1, bottom: rows.length - 1 }[step];
  if (at < 0 || index === at || index < 0 || index >= rows.length) return;
  return { place: placeAt(rows.filter(({ id }) => id !== rowId), index)!, index };
}

/** Rows in the manual order, once one of them is put in another place. The same list when it, or the row beside it, isn't there. */
export function withRowPlaced<Row extends { id: string }>(rows: Row[], rowId: string, place: RowPlace): Row[] {
  const target = "before" in place ? place.before : place.after;
  const row = rows.find(({ id }) => id === rowId);
  if (!row || target === rowId) return rows;
  const others = rows.filter((other) => other !== row);
  const at = target === null ? 0 : others.findIndex(({ id }) => id === target);
  if (at < 0) return rows;
  others.splice(target === null || "before" in place ? at : at + 1, 0, row);
  return others;
}

export const updateViewInput = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  type: z.enum(VIEW_TYPES).optional(),
  config: viewConfigSchema.optional(),
  position: z.number().int().min(0).optional(),
});

/** Where a linked view is: the page showing the database, and its block's `linkId` there. */
export const viewOwnerSchema = z.object({ pageId: z.string().min(1).max(100), blockId: z.string().min(1).max(100) });
export type ViewOwner = z.infer<typeof viewOwnerSchema>;

export const createViewInput = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.enum(VIEW_TYPES).default("table"),
  /** Copies the settings of another view of the same database. */
  duplicateOf: z.string().min(1).optional(),
  /** A view of a linked view: the page showing it and the block's id there. */
  owner: viewOwnerSchema.optional(),
});

/** The same as the web and the API send it. `config`: the settings it starts with, those of a view that wasn't stored yet (`UNSAVED_VIEW`). */
export const newViewInput = createViewInput.extend({ config: viewConfigSchema.optional() }).refine((input) => !input.config || !input.duplicateOf, { path: ["config"] });

const UNSAFE_URL = /^(javascript|data|vbscript|file|blob):/i;

export { linkHref } from "./links.js";
