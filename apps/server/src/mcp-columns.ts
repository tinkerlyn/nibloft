import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CALC_FUNCTIONS,
  CREATABLE_TYPES,
  OPTION_COLORS,
  STATUS_GROUPS,
  calcFunctionsFor,
  hasOptions,
  statusGroupOf,
  t,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseSummary,
  type FoundRow,
  type OptionInput,
  type PropertyConfig,
  type PropertyType,
  type RelatedRow,
  type SelectOption,
  type StatusGroup,
} from "@nibloft/shared";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { featuresUsing } from "@nibloft/shared/property-meanings";
import { canControl } from "@nibloft/shared/show-when";
import { withLocale } from "./i18n.js";
import { ApiError, about, databasePath, id, json, named, nameIsFree, sameName, write, type Call, type ToolKit } from "./mcp-kit.js";

/** Columns and their options, for MCP. What a column means and the kinds of links have ways of their own and stay as they are. */

/** Buttons and plugin columns need settings of their own, which no tool gives. */
const COLUMN_TYPES = CREATABLE_TYPES.filter((type) => type !== "button" && type !== "plugin") as [PropertyType, ...PropertyType[]];

const optionName = z.string().trim().min(1).max(100);
const optionColor = z.enum(OPTION_COLORS);
const optionGroup = z.enum(STATUS_GROUPS);
const offeredFor = z
  .strictObject({
    column: z.string().describe("A select, status, multi-select, relation, person or checkbox column of this database, by name (or id)."),
    values: z
      .array(z.union([z.string().min(1).max(500), z.boolean()]))
      .min(1)
      .max(500)
      .describe("Option names, ids or titles or keys of linked rows, ids of people, or true and false."),
  })
  .nullable()
  .describe(
    'The rows the option is offered in: {"column": "Project", "values": ["App"]} for those whose Project is App. null: all rows. It says what people choose from; rows keep any option they have, and tools can set any.',
  );
type OfferedFor = z.infer<typeof offeredFor>;
const optionSpec = z.union([
  optionName,
  z.strictObject({ name: optionName, color: optionColor.optional(), group: optionGroup.optional(), offeredFor: offeredFor.optional() }),
]);
type OptionSpec = z.infer<typeof optionSpec>;

const settings = {
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional()
    .describe("currency columns, and formulas shown as money: an ISO 4217 code such as EUR."),
  decimals: z.number().int().min(0).max(8).nullable().optional().describe("number, currency, percent and formula columns; null: as many as the value has."),
  showAs: z.enum(["number", "bar"]).optional().describe("percent columns: a number or a progress bar."),
  includeTime: z.boolean().optional().describe("date columns: with a time of day."),
  prefix: z
    .string()
    .trim()
    .regex(/^[\p{L}\p{N}_]{0,20}$/u)
    .optional()
    .describe('unique_id columns: written before the number, "TASK" for TASK-12.'),
  formula: z.string().max(5000).optional().describe('formula columns: the expression, such as prop("Price") * 1.2.'),
  formulaFormat: z.enum(["number", "currency", "percent"]).optional().describe("formula columns: how a number result is shown."),
  rollup: z
    .strictObject({
      relation: z.string().describe("A relation column of this database."),
      column: z.string().describe("A column of the database that relation links to (not a relation or a rollup)."),
      function: z
        .enum(["show_original", ...CALC_FUNCTIONS] as [string, ...string[]])
        .optional()
        .describe("What to compute of the linked values; show_original (the default) lists them."),
    })
    .optional()
    .describe("rollup columns: values gathered from the rows a relation links to."),
};

export const columnSpec = {
  name: z.string().trim().min(1).max(100),
  type: z
    .enum(COLUMN_TYPES)
    .describe(
      "A status column has options in groups (todo, in_progress, done). created_time, last_edited_time, created_by, last_edited_by and unique_id fill themselves.",
    ),
  options: z
    .array(optionSpec)
    .max(100)
    .optional()
    .describe(
      'select, multi_select, status: the options, as names or {"name", "color", "group", "offeredFor"}. A status column needs a group for each; without options it starts with Not started, In progress and Done.',
    ),
  targetDatabaseId: z.string().min(1).optional().describe("relation columns: the database whose rows it links to (the same one is allowed)."),
  twoWay: z.boolean().optional().describe("relation columns: also add the other side, a column in the linked database."),
  otherSideName: z.string().trim().min(1).max(100).optional().describe("The name of that other side (implies twoWay)."),
  ...settings,
};
export type ColumnSpec = z.infer<z.ZodObject<typeof columnSpec>>;

/** Which types each setting is for. */
const APPLIES: Record<string, readonly PropertyType[]> = {
  options: ["select", "multi_select", "status"],
  targetDatabaseId: ["relation"],
  twoWay: ["relation"],
  otherSideName: ["relation"],
  currency: ["currency", "formula"],
  decimals: ["number", "currency", "percent", "formula"],
  showAs: ["percent"],
  includeTime: ["date"],
  prefix: ["unique_id"],
  formula: ["formula"],
  formulaFormat: ["formula"],
  rollup: ["rollup"],
};

function assertApplies(type: PropertyType, given: Record<string, unknown>) {
  for (const [key, types] of Object.entries(APPLIES)) {
    if (given[key] !== undefined && !types.includes(type)) throw new ApiError(`"${key}" doesn't apply to a ${type} column, only to: ${types.join(", ")}.`);
  }
}

export const columnsOf = async (call: Call, databaseId: string) =>
  (await call<{ properties: DatabaseProperty[] }>("GET", `${databasePath(databaseId)}/properties`)).properties;

export const column = (properties: DatabaseProperty[], key: string) => named(properties, key, "column", (p) => p.name);

const GROUP_COLORS = { todo: "gray", in_progress: "blue", done: "green" } as const satisfies Record<StatusGroup, string>;

/** What an option is offered for, as the API stores it. */
async function conditionOf(call: Call, properties: DatabaseProperty[], given: OfferedFor): Promise<ShowWhen | null> {
  if (!given) return null;
  const by = column(properties, given.column);
  if (!canControl(by.type)) throw new ApiError(`Options can't be offered by "${by.name}", a ${by.type} column.`);
  const idOf = async (value: string) => {
    if (hasOptions(by.type)) return named(by.config.options ?? [], value, "option", (o) => o.name).id;
    if (by.type !== "relation" || !by.config.databaseId) return value;
    const { rows } = await call<{ rows: FoundRow[] }>("GET", `${databasePath(by.config.databaseId)}/rows/search?q=${encodeURIComponent(value)}`);
    const found = rows.filter((row) => row.id === value || sameName(row.title, value) || (row.key && sameName(row.key, value)));
    if (found.length > 1) throw new ApiError(`Several rows are named "${value}": give the id of one (${found.map((row) => row.id).join(", ")}).`);
    return found[0]?.id ?? value;
  };
  const isAnyOf = await Promise.all(given.values.map((value) => idOf(String(value))));
  return { propertyId: by.id, isAnyOf: [...new Set(isAnyOf)] };
}

/** A new option, coloured as the web app does: by its category in a status column, else the next colour. */
async function newOption(call: Call, properties: DatabaseProperty[], type: PropertyType, spec: OptionSpec, at: number): Promise<SelectOption> {
  const { offeredFor: given, ...plain } = typeof spec === "string" ? { name: spec } : spec;
  const when = given && (await conditionOf(call, properties, given));
  return { ...plainOption(type, plain, at), ...(when && { when }) };
}

function plainOption(type: PropertyType, { name, color, group }: Pick<SelectOption, "name"> & Partial<SelectOption>, at: number): SelectOption {
  if (type === "status") {
    if (!group) throw new ApiError(`The status option "${name}" needs a group: ${STATUS_GROUPS.join(", ")}.`);
    return { id: randomUUID().slice(0, 8), name, color: color ?? GROUP_COLORS[group], group };
  }
  if (group) throw new ApiError(`Only status options have a group, not "${name}".`);
  return { id: randomUUID().slice(0, 8), name, color: color ?? OPTION_COLORS[(at + 1) % OPTION_COLORS.length]! };
}

/** `fresh`: ids of those whose names are new. Options may share a name where each is offered for rows of its own; others can't be told apart. */
function assertDistinct(options: OptionInput[], fresh: ReadonlySet<string> = new Set(options.map(({ id }) => id))) {
  for (const option of options) {
    if (!fresh.has(option.id)) continue;
    const other = options.find((o) => o.id !== option.id && sameName(o.name, option.name) && !(o.when && option.when));
    if (other) throw new ApiError(`Two options can't both be named "${option.name}", unless each has "offeredFor".`);
  }
}

/** The settings named in a tool's arguments, as the API stores them. */
async function settingsOf(call: Call, type: PropertyType, given: Partial<ColumnSpec>, properties: DatabaseProperty[]): Promise<PropertyConfig> {
  const config: PropertyConfig = {};
  if (given.options) {
    config.options = await Promise.all(given.options.map((spec, at) => newOption(call, properties, type, spec, at)));
    assertDistinct(config.options);
  }
  if (given.targetDatabaseId) config.databaseId = given.targetDatabaseId;
  if (given.currency) config.currency = given.currency;
  if (given.decimals !== undefined) config.decimals = given.decimals ?? undefined;
  if (given.showAs) config.showAs = given.showAs === "bar" ? "bar" : undefined;
  if (given.includeTime !== undefined) config.includeTime = given.includeTime;
  if (given.prefix !== undefined) config.prefix = given.prefix || undefined;
  if (given.formula !== undefined) config.expression = given.formula;
  if (given.formulaFormat) config.formulaFormat = given.formulaFormat;
  if (given.rollup) {
    const relation = column(properties, given.rollup.relation);
    if (relation.type !== "relation" || !relation.config.databaseId) throw new ApiError(`"${relation.name}" isn't a relation column.`);
    // Asking for its columns needs a role on the linked database.
    const targets = await about(`The database that "${relation.name}" links to`, () => columnsOf(call, relation.config.databaseId!));
    const target = column(targets, given.rollup.column);
    const functions = ["show_original", ...calcFunctionsFor(target.type)];
    const fn = given.rollup.function ?? "show_original";
    if (!functions.includes(fn)) throw new ApiError(`"${fn}" can't be computed of a ${target.type} column. Use one of: ${functions.join(", ")}.`);
    Object.assign(config, { relationPropertyId: relation.id, targetPropertyId: target.id, rollupFunction: fn });
  }
  return config;
}

/** Adds a column, and names the other side of a relation when asked. */
export async function addColumn(call: Call, databaseId: string, spec: ColumnSpec): Promise<DatabaseProperty> {
  return about(`Column "${spec.name}"`, async () => {
    assertApplies(spec.type, spec);
    if (spec.otherSideName && spec.twoWay === false) throw new ApiError('"otherSideName" names the other side, which "twoWay": false leaves out.');
    const twoWay = spec.twoWay ?? !!spec.otherSideName;
    const properties = await columnsOf(call, databaseId);
    nameIsFree(properties, spec.name, "column", (p) => p.name);
    const config = await settingsOf(call, spec.type, spec, properties);
    // What the web app sets along with showing a formula as money.
    if (spec.formulaFormat === "currency") Object.assign(config, { currency: config.currency ?? "EUR", decimals: spec.decimals === undefined ? 2 : config.decimals });
    // Checked before anything is made: the other side must not take the name of a column over there.
    if (spec.otherSideName && spec.targetDatabaseId) {
      const there = await columnsOf(call, spec.targetDatabaseId);
      nameIsFree(spec.targetDatabaseId === databaseId ? [...there, { id: "", name: spec.name }] : there, spec.otherSideName, "column", (p) => p.name);
    }
    const { property } = await call<{ property: DatabaseProperty }>("POST", `${databasePath(databaseId)}/properties`, {
      name: spec.name,
      type: spec.type,
      config,
      ...(twoWay ? { twoWay } : {}),
    });
    if (spec.otherSideName && property.config.twinPropertyId) {
      await call("PATCH", `${databasePath(property.config.databaseId!)}/properties/${property.config.twinPropertyId}`, { name: spec.otherSideName });
    }
    return property;
  });
}

interface LinkedDatabase {
  title: string;
  properties: DatabaseProperty[];
}

/** The databases that relations link to, as far as the caller can read them: of the others, nothing is told. */
async function linkedDatabases(call: Call, properties: DatabaseProperty[]) {
  const ids = new Set(properties.flatMap((p) => (p.type === "relation" && p.config.databaseId ? [p.config.databaseId] : [])));
  const linked = new Map<string, LinkedDatabase>();
  if (!ids.size) return linked;
  const { databases } = await call<{ databases: DatabaseSummary[] }>("GET", "/databases");
  for (const database of databases) {
    if (ids.has(database.id)) linked.set(database.id, { title: database.title, properties: await columnsOf(call, database.id) });
  }
  return linked;
}

/** Columns as tools take them: names instead of ids, and only the settings a column has. */
export async function describeColumns(call: Call, properties: DatabaseProperty[], related: Record<string, RelatedRow> = {}) {
  const linked = await linkedDatabases(call, properties);
  const offered = ({ propertyId, isAnyOf }: ShowWhen) => {
    const by = properties.find((p) => p.id === propertyId);
    const values = isAnyOf.map((value) => {
      if (by?.type === "relation") return { id: value, key: Object.values(related[value]?.keys ?? {})[0], title: related[value]?.title };
      return by?.type === "checkbox" ? value === "true" : (by?.config.options?.find((o) => o.id === value)?.name ?? value);
    });
    // A column that is gone limits nothing any more: the option is offered in all rows.
    return { column: by?.name ?? null, values };
  };
  const shared = (options: SelectOption[], { id: own, name }: SelectOption) => options.some((o) => o.id !== own && sameName(o.name, name));
  const nameIn = (list: DatabaseProperty[] | undefined, propertyId: string | null | undefined) => list?.find((p) => p.id === propertyId)?.name;
  return properties.map((p) => {
    const c = p.config;
    const target = c.databaseId ? linked.get(c.databaseId) : undefined;
    const rolledUp = p.type === "rollup" ? properties.find((r) => r.id === c.relationPropertyId) : undefined;
    return {
      id: p.id,
      name: p.name,
      type: p.type,
      ...(hasOptions(p.type) && {
        options: (c.options ?? []).map((o, _at, all) => ({
          // Its name alone would not say which.
          ...(shared(all, o) && { id: o.id }),
          name: o.name,
          color: o.color,
          ...(p.type === "status" && { group: statusGroupOf(o) }),
          ...(o.when && { offeredFor: offered(o.when) }),
        })),
      }),
      ...(p.type === "relation" && {
        relation: target
          ? { databaseId: c.databaseId, database: target.title, otherSide: nameIn(target.properties, c.twinPropertyId) ?? null }
          : { database: "unavailable" },
      }),
      ...(rolledUp && {
        rollup: {
          relation: rolledUp.name,
          column: nameIn(linked.get(rolledUp.config.databaseId ?? "")?.properties, c.targetPropertyId) ?? null,
          function: c.rollupFunction ?? "show_original",
        },
      }),
      ...(p.type === "formula" && { formula: c.expression ?? "" }),
      formulaFormat: c.formulaFormat,
      currency: c.currency,
      decimals: c.decimals,
      showAs: c.showAs,
      includeTime: c.includeTime,
      ...(c.numberBy
        ? {
            // Its rows show keys such as WEB-12: the prefix it had before says nothing.
            numberPer: {
              relation: nameIn(properties, c.numberBy.relationPropertyId) ?? null,
              keyFrom: nameIn(linked.get(properties.find((r) => r.id === c.numberBy!.relationPropertyId)?.config.databaseId ?? "")?.properties, c.numberBy.keyPropertyId) ?? null,
              prefixWithout: c.numberBy.prefix,
            },
          }
        : { prefix: c.prefix }),
      oneEntryOnly: c.single,
      meaning: c.meaning,
      role: c.role,
      shiftDependents: c.shiftDependents,
    };
  });
}

const describeColumn = async (call: Call, databaseId: string, propertyId: string) => {
  const properties = await columnsOf(call, databaseId);
  // The titles of the rows its options are offered for come with the whole database only.
  const byRow = properties.find((p) => p.id === propertyId)?.config.options?.some(({ when }) => properties.some((p) => p.id === when?.propertyId && p.type === "relation"));
  const related = byRow ? (await call<{ database: DatabaseData }>("GET", databasePath(databaseId))).database.related : undefined;
  return (await describeColumns(call, properties, related)).find((p) => p.id === propertyId);
};

const confirm = z
  .boolean()
  .optional()
  .describe("true: go ahead although Nibloft uses the column, after a first call was refused and said for what.");

/** What the web app says before the type of a column changes or it is deleted: refused until confirmed. */
function assertConfirmed(prop: DatabaseProperty, confirmed: boolean | undefined, retyped: boolean) {
  if (confirmed) return;
  // In English, as the rest of what tools say.
  const ends = withLocale("en", () => {
    const features = featuresUsing(prop).map((feature) => t(`property.usedBy.${feature}`));
    return [
      retyped && prop.config.single ? t("property.oneEntryEnds") : "",
      features.length ? t("property.usedBy", { features: features.join(", ") }) : "",
    ].filter(Boolean);
  });
  if (ends.length) throw new ApiError(`${ends.join(" ")} Nothing was changed. To go ahead, call again with "confirm": true.`);
}

export function columnTools({ tool, call }: ToolKit) {
  tool(
    "add_column",
    {
      title: "Add a column",
      description:
        "Adds a column to a database, after the others. A relation links to another database (or the same one); a rollup computes over a relation's rows; a formula computes from the row's columns.",
      inputSchema: { databaseId: id("database"), ...columnSpec },
      annotations: write,
    },
    async ({ databaseId, ...spec }) => {
      const property = await addColumn(call, databaseId, spec as ColumnSpec);
      return json(await describeColumn(call, databaseId, property.id));
    },
  );

  tool(
    "update_column",
    {
      title: "Change a column",
      description:
        "Renames a column, changes its type or its settings; settings not named stay, unless the type changes: a new type starts with its usual ones. It converts every value the way a spreadsheet would and empties those that don't fit; relation, rollup, formula and title columns keep their type. Options are changed with update_options. A column with meaning or oneEntryOnly in get_database is used by Nibloft itself: a new type ends that, so it needs confirm.",
      inputSchema: {
        databaseId: id("database"),
        column: z.string().describe("The column's name (or id)."),
        name: columnSpec.name.optional().describe("The new name. Formulas that use the column follow."),
        type: columnSpec.type.optional(),
        ...settings,
        confirm,
      },
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
    },
    async ({ databaseId, column: key, name, type, confirm: confirmed, ...given }) => {
      const properties = await columnsOf(call, databaseId);
      const prop = column(properties, key);
      const retyped = type && type !== prop.type;
      const target = retyped ? type : prop.type;
      await about(retyped ? `Column "${prop.name}" (${prop.type}) can't become ${type}` : `Column "${prop.name}"`, async () => {
        assertApplies(target, given);
        if (name) nameIsFree(properties, name, "column", (p) => p.name, prop.id);
        const changes = await settingsOf(call, target, given as Partial<ColumnSpec>, properties);
        const set = Object.keys(changes).length > 0;
        if (!set && !retyped && !name) throw new ApiError("Nothing to change: give a name, a type or a setting.");
        if (retyped) assertConfirmed(prop, confirmed, true);
        // The API takes the whole settings: those not named are sent as they are. A new type starts with its own.
        const config: PropertyConfig = retyped ? changes : { ...prop.config, ...changes };
        if (given.formulaFormat === "currency" && !config.currency) Object.assign(config, { currency: "EUR", decimals: config.decimals ?? 2 });
        await call("PATCH", `${databasePath(databaseId)}/properties/${encodeURIComponent(prop.id)}`, {
          ...(name ? { name } : {}),
          ...(retyped ? { type } : {}),
          ...(set ? { config, ...(config.options && { optionsBefore: prop.config.options ?? [] }) } : {}),
        });
      });
      return json(await describeColumn(call, databaseId, prop.id));
    },
  );

  tool(
    "update_options",
    {
      title: "Change the options of a column",
      description:
        "Adds, renames, recolours, orders and deletes the options of a select, multi-select or status column, and sets in which rows each is offered. Rows keep a renamed option, and one that isn't offered there any more; deleting one removes it from the rows that have it.",
      inputSchema: {
        databaseId: id("database"),
        column: z.string().describe("The column's name (or id)."),
        add: z.array(optionSpec).max(100).optional().describe('New options, as names or {"name", "color", "group", "offeredFor"} (status options need a group).'),
        change: z
          .array(
            z.strictObject({
              option: z.string().describe("The option's present name, or its id where several have that name."),
              name: optionName.optional(),
              color: optionColor.optional(),
              group: optionGroup.optional().describe("status columns: moves it to that group."),
              offeredFor: offeredFor.optional(),
            }),
          )
          .max(100)
          .optional(),
        delete: z.array(z.string()).max(500).optional().describe("Names of options to delete."),
        order: z
          .array(z.string())
          .max(500)
          .optional()
          .describe("Option names in their new order; the ones not named follow as they were. Status options stay within their group."),
      },
      annotations: { ...write, destructiveHint: true },
    },
    async ({ databaseId, column: key, add, change, delete: remove, order }) => {
      const properties = await columnsOf(call, databaseId);
      const prop = column(properties, key);
      await about(`Column "${prop.name}"`, async () => {
        if (!hasOptions(prop.type)) throw new ApiError(`A ${prop.type} column has no options.`);
        if (!add?.length && !change?.length && !remove?.length && !order?.length) throw new ApiError("Nothing to change: give add, change, delete or order.");
        let options: OptionInput[] = [...(prop.config.options ?? [])];
        const renamed = new Set<string>();
        const option = (name: string) => named(options, name, "option", (o) => o.name);
        const gone = new Set(remove?.map((name) => option(name).id));
        for (const { option: name, offeredFor: given, ...next } of change ?? []) {
          const found = option(name);
          const when = given === undefined ? undefined : await conditionOf(call, properties, given);
          if (next.name || given !== undefined) renamed.add(found.id);
          if (next.group && prop.type !== "status") throw new ApiError("Only status options have a group.");
          options = options.map((o) =>
            o.id === found.id
              ? {
                  ...o,
                  ...(next.name && { name: next.name }),
                  ...(next.color && { color: next.color }),
                  ...(next.group && { group: next.group }),
                  ...(when !== undefined && { when }),
                }
              : o,
          );
        }
        options = options.filter((o) => !gone.has(o.id));
        for (const spec of add ?? []) {
          const made = await newOption(call, properties, prop.type, spec, options.length);
          renamed.add(made.id);
          options.push(made);
        }
        assertDistinct(options, renamed);
        if (order) {
          const first = order.map((name) => option(name));
          options = [...new Set([...first, ...options])];
        }
        await call("PATCH", `${databasePath(databaseId)}/properties/${encodeURIComponent(prop.id)}`, { config: { ...prop.config, options }, optionsBefore: prop.config.options ?? [] });
      });
      return json(await describeColumn(call, databaseId, prop.id));
    },
  );

  tool(
    "delete_column",
    {
      title: "Delete a column",
      description:
        "Deletes a column and what the rows hold in it; this can't be undone. The other side of a two-way relation stays, as a one-way relation; a column of sub-items, dependencies or duplicates takes its pair with it, and a Related column holds both sides itself. The title column stays. A column with meaning in get_database is used by Nibloft itself and needs confirm.",
      inputSchema: { databaseId: id("database"), column: z.string().describe("The column's name (or id)."), confirm },
      annotations: { ...write, destructiveHint: true },
    },
    async ({ databaseId, column: key, confirm: confirmed }) => {
      const prop = column(await columnsOf(call, databaseId), key);
      await about(`Column "${prop.name}"`, async () => {
        assertConfirmed(prop, confirmed, false);
        await call("DELETE", `${databasePath(databaseId)}/properties/${encodeURIComponent(prop.id)}`);
      });
      return json({ deleted: prop.name, columnsLeft: (await columnsOf(call, databaseId)).map((p) => p.name) });
    },
  );
}
