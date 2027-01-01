import type { NotSent, PropertyCommand } from "../../sync/types";
import type { MessageKey } from "../../reuse/i18n";
import { EditRefused } from "../refusals";
import {
  calcFunctionsFor,
  createPropertyInput,
  CREATABLE_TYPES,
  STRUCTURAL_TYPES,
  TASK_PARTS,
  type DatabaseProperty,
  type OptionInput,
  type PropertyConfig,
  type PropertyType,
  type SeveralEntries,
} from "../../reuse/database";

export type OptionPropertyType = "select" | "multi_select" | "status";
export const maxProperties = 128;
const propertyCommands = [
  "property.create",
  "property.update",
  "property.setMeaning",
  "property.delete",
  "properties.reorder",
  "properties.setTaskColumns",
] as const;
export const propertyCommandSql = `json_extract(command, '$.type') IN (${propertyCommands.map((type) => `'${type}'`).join(", ")})`;
export const isPropertyCommand = <C extends { type: string }>(command: C): command is C & PropertyCommand =>
  propertyCommands.some((type) => type === command.type);
export const propertyDatabase = ({ payload }: PropertyCommand) => ("databaseId" in payload ? payload.databaseId : payload.id);

/** The columns that a change is about. Of a task list, those that are chosen and those that had a part. */
export function changedColumns(command: PropertyCommand): string[] {
  if (command.type === "properties.reorder") return [];
  if (command.type !== "properties.setTaskColumns") return [command.payload.id];
  const { expected } = command.payload;
  return [...new Set(TASK_PARTS.flatMap((part) => [command.payload[part] ?? [], expected[part] ?? []].flat()))];
}

const propertyProblems = {
  unavailable: "mobileProperty.unavailable",
  changed: "mobileProperty.changed",
  base: "mobileProperty.refresh",
  waiting: "mobileProperty.waiting",
  limit: "mobileForm.limit",
  related: "mobileProperty.relatedGone",
  deleted: "mobileProperty.deleted",
} as const satisfies Record<string, MessageKey>;

export class PropertyEditError extends EditRefused {
  constructor(
    readonly reason: keyof typeof propertyProblems,
    message: string,
  ) {
    super(propertyProblems[reason], message);
  }
}

/** A held change of a column that is to be replaced, but the column isn't as the person saw it. `record`: with the column as it is now. */
export class PropertyChangedAgain extends EditRefused {
  constructor(
    readonly record: NotSent,
    label: MessageKey = "mobileProperty.changedAgain",
  ) {
    super(label, "The property changed again.");
  }
}
/** A column to make. */
export type PropertyInput = ReturnType<typeof createPropertyInput.parse>;
export type SchemaChoices = {
  databases: { id: string; title: string; twoWay: boolean }[];
  relations: { property: DatabaseProperty; targets: DatabaseProperty[] }[];
};

export function propertyDefinition(property: Pick<DatabaseProperty, "id" | "name" | "type" | "config">) {
  const { id, name, type, config } = property;
  return { id, name, type, config };
}

/** The types a column can change to and from: the others are fixed when it is made. */
export const convertibleTypes = CREATABLE_TYPES.filter((type) => !STRUCTURAL_TYPES.includes(type));
export const canRetype = ({ type }: Pick<DatabaseProperty, "type">) => type !== "title" && !STRUCTURAL_TYPES.includes(type);

/** A new column with settings the server would take, or nothing. */
export function parsePropertyInput(value: unknown): PropertyInput | undefined {
  const parsed = createPropertyInput.safeParse(value);
  if (!parsed.success) return;
  const { type, config, twoWay } = parsed.data;
  if (type === "button" && !config.button) return;
  if (type === "plugin" && !config.plugin) return;
  if (type === "relation" && (!config.databaseId || (twoWay && config.twinPropertyId))) return;
  if (type === "rollup" && !completeRollup(config)) return;
  return parsed.data;
}

export const completeRollup = (config: PropertyConfig) => !!config.relationPropertyId && !!config.targetPropertyId && !!config.rollupFunction;

/**
 * Settings as sent: an option whose name this iPad wasn't given goes without one, and the server keeps what it has. The same
 * goes for what an option is offered for: only null takes that away. What the column means for Nibloft isn't sent: an
 * ordinary change never alters it, and it can be something that only a later version knows.
 */
export function sentConfig({ meaning: _meaning, ...config }: PropertyConfig): PropertyConfig {
  if (!config.options) return config;
  return {
    ...config,
    options: (config.options as OptionInput[]).map((option) =>
      option.name ? option : { id: option.id, ...(option.group && { group: option.group }), ...(option.when === null && { when: null }) },
    ) as PropertyConfig["options"],
  };
}

/**
 * Settings with null only for options that are limited in `shown`: a limit that isn't there needs no taking away. Without
 * it nothing would seem changed where nothing is.
 */
export function limitsTaken(config: PropertyConfig, shown: PropertyConfig): PropertyConfig {
  const options = config.options as OptionInput[] | undefined;
  if (!options?.some(({ when }) => when === null)) return config;
  const limited = new Set(shown.options?.flatMap(({ id, when }) => (when ? [id] : [])));
  return {
    ...config,
    options: options.map(({ when, ...option }) => ({
      ...option,
      ...((when || (when === null && limited.has(option.id))) && { when }),
    })) as PropertyConfig["options"],
  };
}

/** Settings that take the place of ones not sent yet: a limit taken away by those stays taken away. */
export function withLimitsTaken(config: PropertyConfig, earlier: PropertyConfig | undefined): PropertyConfig {
  const taken = new Set((earlier?.options as OptionInput[] | undefined)?.flatMap(({ id, when }) => (when === null ? [id] : [])));
  if (!taken.size || !config.options) return config;
  return {
    ...config,
    options: config.options.map((option) => (!option.when && taken.has(option.id) ? { ...option, when: null } : option)) as PropertyConfig["options"],
  };
}

export function rollupFunctions(target: DatabaseProperty) {
  return ["show_original", ...calcFunctionsFor(target.type)] as const;
}

export function propertyChoicesPermit({ type, config, twoWay }: { type: PropertyType; config: PropertyConfig; twoWay?: boolean }, choices: SchemaChoices) {
  if (type === "relation") return choices.databases.some((database) => database.id === config.databaseId && (!twoWay || database.twoWay));
  if (type !== "rollup") return true;
  const relation = choices.relations.find(({ property }) => property.id === config.relationPropertyId);
  const target = relation?.targets.find((property) => property.id === config.targetPropertyId);
  return !!target && rollupFunctions(target).some((fn) => fn === config.rollupFunction);
}

/** The rows named when "one entry only" was refused because some have more. */
export const severalEntries = ({ outcome }: Pick<NotSent, "outcome">): SeveralEntries | undefined =>
  outcome?.outcome === "refused" && "severalEntries" in outcome ? outcome.severalEntries : undefined;

/** Whether a change was refused only because values in the column's cells are others than the person saw. */
export const cellsChanged = ({ outcome }: Pick<NotSent, "outcome">) =>
  outcome?.outcome === "conflicted" && !!outcome.current.fields.cells && !outcome.current.fields.property;
/** The column as the server has it, from a refused change: null if it was deleted, undefined if that isn't known yet. */
export const refusedProperty = ({ outcome, values: { property } }: NotSent) =>
  property?.current === undefined && cellsChanged({ outcome }) ? property?.base : property?.current;
/** A change that waits because the column is, or may be, another one than the person saw. */
export const isPropertyConflict = (reason: string) => reason === "conflicted" || reason === "edit_base_requires_review";

/** A name for a new column that no other one has, as on the web. */
export function uniqueName(properties: readonly Pick<DatabaseProperty, "name">[], base: string) {
  const names = new Set(properties.map(({ name }) => name));
  let name = base.slice(0, 100);
  for (let count = 2; names.has(name); count++) name = `${base.slice(0, 95)} ${count}`;
  return name;
}
