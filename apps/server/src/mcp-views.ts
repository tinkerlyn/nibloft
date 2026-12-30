import { z } from "zod";
import {
  BLOCKED_FILTER_ID,
  CALC_FUNCTIONS,
  FILTER_OPERATORS_BY_KIND,
  PAGE_TYPE_FILTER_ID,
  RELATIVE_DATES,
  VALUELESS_OPERATORS,
  VIEW_TYPES,
  calcFunctionsFor,
  canGroupBy,
  canSortBy,
  dependencyProps,
  filterKind,
  GROUP_SETTINGS,
  groupedBy,
  groupsByCategory,
  isActiveFilter,
  orderedColumns,
  relatedGroupsSchema,
  viewFilterSchema,
  type CalcFunction,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type FilterOperator,
  type GroupAxis,
  type RelatedGroups,
  type UserDirectoryEntry,
  type ViewConfig,
  type ViewFilter,
  type ViewType,
} from "@nibloft/shared";
import {
  ApiError,
  about,
  assertNotRowId,
  databasePath,
  blockedFilter,
  categoryFilter,
  exactFilter,
  filterSchema,
  id,
  json,
  named,
  nameIsFree,
  write,
  type Call,
  type ToolKit,
} from "./mcp-kit.js";
import { column } from "./mcp-columns.js";

/** The views of a database, for MCP: its own ones, not those of linked views in pages. */

const DATE_TYPES = ["date", "created_time", "last_edited_time"];
const columnName = z.string().describe("A column name (or id).");

const relatedGroups = z.union([
  z.enum(["all", "used"]),
  z.strictObject({ filters: z.array(filterSchema).min(1).max(20), filterMode: z.enum(["and", "or"]).optional() }),
]);

const settings = {
  filters: z.array(filterSchema).max(50).optional().describe("Replaces all of the view's filters; [] removes them."),
  filterMode: z.enum(["and", "or"]).optional().describe('Rows match every filter ("and", the default) or at least one ("or").'),
  sorts: z
    .array(z.strictObject({ column: columnName, direction: z.enum(["asc", "desc"]).default("asc") }))
    .max(20)
    .optional()
    .describe("The first sort decides, the next ones break ties; [] keeps the rows' own order."),
  groupBy: columnName.nullable().optional().describe("Splits the rows into groups: the columns of a board. null removes the grouping."),
  subGroupBy: columnName.nullable().optional().describe("board layout: a second grouping, in rows across the board's columns."),
  groupByCategory: z.boolean().optional().describe("groupBy with a status column: a group for each category (backlog, todo, in_progress, done, cancelled) instead of each option."),
  subGroupByCategory: z.boolean().optional().describe("board layout: the same for subGroupBy."),
  relatedGroups: relatedGroups
    .optional()
    .describe(
      'board layout, grouped by a relation: which linked rows are columns. "all": those without a card too (what a new groupBy with a relation to another database sets); "used": those with one (when nothing is set); {"filters": [...]}: those that match these filters on the columns of the linked database, such as open sprints. Cards in none of the columns are not shown.',
    ),
  relatedSubGroups: relatedGroups.optional().describe("board layout: the same for subGroupBy."),
  columns: z
    .array(columnName)
    .max(500)
    .optional()
    .describe("The columns shown, in order; all others are hidden. The title column always comes first."),
  calculations: z
    .record(z.string(), z.enum(CALC_FUNCTIONS))
    .optional()
    .describe('What is computed under columns, by column name, such as {"Price": "sum"}. Replaces the calculations there are.'),
  dateColumn: columnName.nullable().optional().describe("calendar and timeline layouts: the date column rows are placed on."),
  calendarMode: z.enum(["month", "week"]).optional(),
  timelineScale: z.enum(["day", "week", "month"]).optional(),
  showPreview: z.boolean().optional().describe("gallery layout: the cover or first image on each card."),
  cardSize: z.enum(["small", "medium", "large"]).optional().describe("gallery layout."),
};
type Settings = z.infer<z.ZodObject<typeof settings>>;

export const databaseOf = async (call: Call, databaseId: string) => (await call<{ database: DatabaseData }>("GET", databasePath(databaseId))).database;

const view = (database: DatabaseData, key: string) => named(database.views, key, "view", (v) => v.name);

/** A filter named by column and option names, as the view stores it. */
async function filterOf(call: Call, database: DatabaseData, given: z.infer<typeof filterSchema>): Promise<ViewFilter> {
  const { column: key, operator, value } = given;
  if (key === BLOCKED_FILTER_ID) {
    if (!dependencyProps(database.properties)) throw new ApiError("The filter on $blocked needs a database with dependencies (“Blocked by”).");
    return blockedFilter(given);
  }
  const prop = key === PAGE_TYPE_FILTER_ID ? undefined : column(database.properties, key);
  const propertyId = prop?.id ?? PAGE_TYPE_FILTER_ID;
  const where = prop ? `The filter on "${prop.name}"` : "The filter on the page type";
  if (given.categories) return categoryFilter(where, prop, given);
  if (given.rows) return exactFilter(where, prop, given);
  const kind = prop ? filterKind(prop, database) : "page_type";
  const op = operator as FilterOperator;
  // What the views themselves accept, tried with a value of the right shape.
  const tried = { propertyId, operator: op, value: op === "between" ? "today/today" : op === "within" ? "this:week" : "x" };
  if (!isActiveFilter(tried, database)) {
    throw new ApiError(`${where}: "${operator}" doesn't work on a ${prop?.type ?? "page type"} column. Use one of: ${FILTER_OPERATORS_BY_KIND[kind].join(", ")}.`);
  }
  if (VALUELESS_OPERATORS.includes(op)) return { propertyId, operator: op, value: null };
  if (value === undefined || value === null || value === "") throw new ApiError(`${where}: "${operator}" needs a value.`);
  let stored = value;
  if (prop && (kind === "select" || kind === "multi_select")) stored = named(prop.config.options ?? [], String(value), "option", (o) => o.name).id;
  else if (kind === "people" && value !== "me") {
    const { users } = await call<{ users: UserDirectoryEntry[] }>("GET", "/users");
    if (!users.some((u) => u.id === value) && !(String(value) in database.people))
      throw new ApiError(`${where}: there is no person "${String(value)}". Use an id from list_people, or "me".`);
  } else if (prop?.type === "relation") await assertNotRowId(call, where, value, database.related);
  else if (kind === "number" && ["eq", "neq", "gt", "lt", "gte", "lte"].includes(op)) {
    stored = Number(value);
    if (!Number.isFinite(stored as number)) throw new ApiError(`${where}: "${String(value)}" isn't a number.`);
  } else if (kind === "date" && op !== "within") {
    const days = op === "between" ? String(value).split("/") : [String(value)];
    const isDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) || (RELATIVE_DATES as readonly string[]).includes(day);
    if (days.length !== (op === "between" ? 2 : 1) || !days.every(isDay))
      throw new ApiError(`${where}: give ${op === "between" ? "two dates as 2026-11-01/2026-11-30" : "a date as 2026-11-15"}, or ${RELATIVE_DATES.join(", ")}.`);
  }
  const filter = viewFilterSchema.safeParse({ propertyId, operator: op, value: stored });
  if (!filter.success || !isActiveFilter(filter.data, database)) throw new ApiError(`${where}: "${String(value)}" isn't a value for "${operator}".`);
  return filter.data;
}

/** Which linked rows a board has columns for, its filters named by the columns of their database. */
async function relatedGroupsOf(call: Call, database: DatabaseData, layout: ViewType, config: ViewConfig, axis: GroupAxis, given: z.infer<typeof relatedGroups>): Promise<RelatedGroups> {
  const name = GROUP_SETTINGS[axis].related;
  if (layout !== "board") throw new ApiError(`Only a board has ${name}.`);
  const prop = database.properties.find((p) => p.id === config[axis]);
  if (prop?.type !== "relation" || !prop.config.databaseId) throw new ApiError(`${name} goes with a relation column as ${axis}.`);
  if (typeof given === "string") return given;
  const linked = await about(`The database "${prop.name}" links to`, () => databaseOf(call, prop.config.databaseId!));
  const filters: ViewFilter[] = [];
  for (const filter of given.filters) {
    const { type, name: title } = filter.column.startsWith("$") ? { type: undefined, name: filter.column } : column(linked.properties, filter.column);
    // They can change with rows of yet another database, which an open board isn't told of.
    if (filter.column === BLOCKED_FILTER_ID || (type && ["relation", "rollup", "formula"].includes(type)))
      throw new ApiError(`${name} can't be filtered on "${title}"${type ? ` (${type})` : ""}: use a column with a value of its own.`);
    filters.push(await filterOf(call, linked, filter));
  }
  return relatedGroupsSchema.parse({ filters, ...(given.filterMode && { filterMode: given.filterMode }) });
}

/** A view's settings with the ones named changed. */
async function configOf(call: Call, database: DatabaseData, layout: ViewType, current: ViewConfig, given: Settings): Promise<ViewConfig> {
  const properties = database.properties;
  const config: ViewConfig = { ...current };
  if (given.filters) {
    config.filters = [];
    for (const filter of given.filters) config.filters.push(await filterOf(call, database, filter));
    // The filters shown as chips would narrow the rows further.
    config.simpleFilters = [];
    config.filterMode = given.filterMode ?? "and";
  } else if (given.filterMode) config.filterMode = given.filterMode;
  if (given.sorts) {
    config.sorts = given.sorts.map((sort) => {
      const prop = column(properties, sort.column);
      if (!canSortBy(prop.type)) throw new ApiError(`A view can't be sorted by "${prop.name}" (${prop.type}).`);
      return { propertyId: prop.id, direction: sort.direction };
    });
  }
  const on = { type: layout, databaseId: database.id };
  const group = (key: string) => {
    const prop = column(properties, key);
    if (!canGroupBy(prop.type)) throw new ApiError(`A view can't be grouped by "${prop.name}" (${prop.type}).`);
    return prop;
  };
  /** As the web app does: what was folded away or put in order belonged to the former groups. */
  const regroup = (axis: GroupAxis, prop: DatabaseProperty | null, wanted: boolean | undefined) => {
    if (wanted && prop?.type !== "status") throw new ApiError(`${axis}Category goes with a status column as ${axis}.`);
    const byCategory = wanted ?? groupsByCategory(prop, current, axis);
    if ((prop?.id ?? null) !== (current[axis] ?? null) || byCategory !== groupsByCategory(prop, current, axis)) Object.assign(config, groupedBy(axis, prop, on, byCategory));
  };
  const grouped = (axis: GroupAxis) => properties.find((p) => p.id === current[axis]) ?? null;
  if (given.groupBy !== undefined || given.groupByCategory !== undefined) {
    const groupBy = given.groupBy === undefined ? grouped("groupBy") : given.groupBy === null ? null : group(given.groupBy);
    regroup("groupBy", groupBy, given.groupByCategory);
    if (groupBy && config.subGroupBy === groupBy.id) Object.assign(config, groupedBy("subGroupBy", null, on));
  }
  if (given.subGroupBy !== undefined || given.subGroupByCategory !== undefined) {
    if (given.subGroupBy !== null && layout !== "board") throw new ApiError("Only a board has a second grouping (subGroupBy).");
    const subGroupBy = given.subGroupBy === undefined ? grouped("subGroupBy") : given.subGroupBy === null ? null : group(given.subGroupBy);
    if (subGroupBy && subGroupBy.id === config.groupBy) throw new ApiError("A board's second grouping can't be that of its columns.");
    regroup("subGroupBy", subGroupBy, given.subGroupByCategory);
  }
  for (const axis of ["groupBy", "subGroupBy"] as const) {
    const { related } = GROUP_SETTINGS[axis];
    if (given[related]) config[related] = await relatedGroupsOf(call, database, layout, config, axis, given[related]);
  }
  if (given.columns) {
    const shown = [...new Set(given.columns.map((key) => column(properties, key)))].filter((p) => p.type !== "title");
    const before = new Map(current.columns?.map((c) => [c.propertyId, c]));
    const entry = (p: DatabaseProperty, hidden: boolean) => {
      // Named or left out, each column is as the assistant says: a condition of the page doesn't decide about it any more.
      const { hidden: _was, ...kept } = before.get(p.id) ?? { propertyId: p.id };
      return { ...kept, auto: false, ...(hidden && { hidden }) };
    };
    const titles = properties.filter((p) => p.type === "title" && before.has(p.id));
    const rest = properties.filter((p) => p.type !== "title" && !shown.includes(p));
    config.columns = [...titles.map((p) => entry(p, false)), ...shown.map((p) => entry(p, false)), ...rest.map((p) => entry(p, true))];
  }
  if (given.calculations) {
    config.calculations = Object.fromEntries(
      Object.entries(given.calculations).map(([key, fn]) => {
        const prop = column(properties, key);
        const functions: CalcFunction[] = calcFunctionsFor(prop.type);
        if (!functions.includes(fn)) throw new ApiError(`"${fn}" can't be computed of "${prop.name}" (${prop.type}). Use one of: ${functions.join(", ")}.`);
        return [prop.id, fn];
      }),
    );
  }
  if (given.dateColumn !== undefined) {
    const prop = given.dateColumn === null ? undefined : column(properties, given.dateColumn);
    if (prop && !DATE_TYPES.includes(prop.type)) throw new ApiError(`"${prop.name}" (${prop.type}) isn't a date column.`);
    config.dateProperty = prop?.id ?? null;
  }
  if (given.calendarMode) config.calendarMode = given.calendarMode;
  if (given.timelineScale) config.timelineScale = given.timelineScale;
  if (given.showPreview !== undefined) config.showPreview = given.showPreview;
  if (given.cardSize) config.cardSize = given.cardSize;
  return config;
}

type Named = Pick<DatabaseData, "properties"> & Partial<Pick<DatabaseData, "related">>;
const nameIn = ({ properties }: Named, propertyId: string) =>
  propertyId === PAGE_TYPE_FILTER_ID ? propertyId : (properties.find((p) => p.id === propertyId)?.name ?? propertyId);

const describeFilters = (database: Named, list: ViewFilter[]) =>
  list.map((f) => ({
    column: nameIn(database, f.propertyId),
    operator: f.operator,
    ...(f.value !== null &&
      f.value !== undefined && { value: database.properties.find((p) => p.id === f.propertyId)?.config.options?.find((o) => o.id === f.value)?.name ?? f.value }),
    ...(f.categories && { categories: f.categories }),
    // Exactly these rows of the related database: the id alone when the token may not read the row.
    ...(f.rowIds && {
      rows: f.rowIds.map((rowId) => {
        const row = database.related?.[rowId];
        return { id: rowId, key: Object.values(row?.keys ?? {})[0], title: row?.title };
      }),
    }),
  }));

/** The setting as `relatedGroups` takes it. */
async function describeRelatedGroups(call: Call, database: DatabaseData, config: ViewConfig, axis: GroupAxis) {
  const chosen = config[GROUP_SETTINGS[axis].related];
  const databaseId = database.properties.find((p) => p.id === config[axis] && p.type === "relation")?.config.databaseId;
  // It says nothing beside another kind of column.
  if (!chosen || !databaseId) return undefined;
  if (typeof chosen === "string") return chosen;
  const linked = await call<{ properties: DatabaseProperty[] }>("GET", `${databasePath(databaseId)}/properties`);
  return { filters: describeFilters(linked, chosen.filters), filterMode: chosen.filterMode };
}

/** A view as tools take it: names instead of ids. */
export async function describeView(call: Call, database: DatabaseData, { id, name, type, config }: DatabaseViewInfo) {
  const nameOf = (propertyId: string) => nameIn(database, propertyId);
  const filters = (list: ViewFilter[] | undefined) => (list?.length ? describeFilters(database, list) : undefined);
  const calculations = Object.entries(config.calculations ?? {});
  const groupedByCategory = (axis: GroupAxis) => groupsByCategory(database.properties.find((p) => p.id === config[axis]), config, axis) || undefined;
  return {
    id,
    name,
    layout: type,
    filters: filters(config.filters),
    filterMode: config.filters?.length ? config.filterMode : undefined,
    quickFilters: filters(config.simpleFilters),
    sorts: config.sorts?.length ? config.sorts.map((s) => ({ column: nameOf(s.propertyId), direction: s.direction })) : undefined,
    groupBy: config.groupBy ? nameOf(config.groupBy) : undefined,
    groupByCategory: groupedByCategory("groupBy"),
    subGroupBy: config.subGroupBy ? nameOf(config.subGroupBy) : undefined,
    subGroupByCategory: groupedByCategory("subGroupBy"),
    relatedGroups: type === "board" ? await describeRelatedGroups(call, database, config, "groupBy") : undefined,
    relatedSubGroups: type === "board" ? await describeRelatedGroups(call, database, config, "subGroupBy") : undefined,
    columns: config.columns?.length
      ? orderedColumns(database.properties, config.columns)
          .filter((c) => !c.col.hidden && c.prop.type !== "title")
          .map((c) => c.prop.name)
      : undefined,
    calculations: calculations.length ? Object.fromEntries(calculations.map(([key, fn]) => [nameOf(key), fn])) : undefined,
    dateColumn: config.dateProperty ? nameOf(config.dateProperty) : undefined,
    calendarMode: config.calendarMode,
    timelineScale: config.timelineScale,
    showPreview: config.showPreview,
    cardSize: config.cardSize,
    // A public link shows it: changing it changes what visitors see.
    public: database.publicViews?.includes(id) || undefined,
  };
}

const described = async (call: Call, databaseId: string, viewId: string) => {
  const database = await databaseOf(call, databaseId);
  return json(await describeView(call, database, database.views.find((v) => v.id === viewId)!));
};

const anyGiven = (given: Settings) => Object.values(given).some((value) => value !== undefined);

export function viewTools({ tool, call }: ToolKit) {
  const name = z.string().trim().min(1).max(100);
  const layout = z.enum(VIEW_TYPES);

  tool(
    "create_view",
    {
      title: "Create a view",
      description: "Adds a view to a database, after the others: a layout with its own filters, sorts, grouping and shown columns.",
      inputSchema: {
        databaseId: id("database"),
        name,
        layout: layout.optional().describe("table (the default), board, list, gallery, calendar or timeline."),
        copyOf: z.string().optional().describe("A view (name or id) to take the settings from, before those given here."),
        ...settings,
      },
      annotations: write,
    },
    async ({ databaseId, name: title, layout: wanted, copyOf, ...given }) => {
      const database = await databaseOf(call, databaseId);
      nameIsFree(database.views, title, "view", (v) => v.name);
      const source = copyOf ? view(database, copyOf) : undefined;
      const type = wanted ?? source?.type ?? "table";
      // Worked out before the view is made, so that a mistake makes none.
      const config = anyGiven(given) ? await configOf(call, database, type, source?.config ?? {}, given) : undefined;
      const { view: created } = await about(`View "${title}"`, () =>
        call<{ view: DatabaseViewInfo }>("POST", `${databasePath(databaseId)}/views`, { name: title, type, ...(source && { duplicateOf: source.id }) }),
      );
      if (config) {
        const at = `${databasePath(databaseId)}/views/${created.id}`;
        try {
          await about(`View "${title}"`, () => call("PATCH", at, { config: { ...created.config, ...config } }));
        } catch (err) {
          await call("DELETE", at);
          throw err;
        }
      }
      return described(call, databaseId, created.id);
    },
  );

  tool(
    "update_view",
    {
      title: "Change a view",
      description:
        "Renames a view, changes its layout or its settings; settings not named stay. A view marked public in get_database is shown by a public link: changes to it change what visitors see.",
      inputSchema: {
        databaseId: id("database"),
        view: z.string().describe("The view's name (or id)."),
        name: name.optional(),
        layout: layout.optional(),
        ...settings,
      },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ databaseId, view: key, name: title, layout: wanted, ...given }) => {
      const database = await databaseOf(call, databaseId);
      const found = view(database, key);
      if (title) nameIsFree(database.views, title, "view", (v) => v.name, found.id);
      if (!title && !wanted && !anyGiven(given)) throw new ApiError("Nothing to change: give a name, a layout or a setting.");
      const config = anyGiven(given) ? await configOf(call, database, wanted ?? found.type, found.config, given) : undefined;
      await about(`View "${found.name}"`, () =>
        call("PATCH", `${databasePath(databaseId)}/views/${found.id}`, {
          ...(title ? { name: title } : {}),
          ...(wanted ? { type: wanted } : {}),
          ...(config ? { config } : {}),
        }),
      );
      return described(call, databaseId, found.id);
    },
  );

  tool(
    "delete_view",
    {
      title: "Delete a view",
      description: "Deletes a view (the rows and columns stay). A database keeps at least one.",
      inputSchema: { databaseId: id("database"), view: z.string().describe("The view's name (or id).") },
      annotations: { ...write, destructiveHint: true },
    },
    async ({ databaseId, view: key }) => {
      const found = view(await databaseOf(call, databaseId), key);
      await about(`View "${found.name}"`, () => call("DELETE", `${databasePath(databaseId)}/views/${found.id}`));
      return json({ deleted: found.name });
    },
  );
}
