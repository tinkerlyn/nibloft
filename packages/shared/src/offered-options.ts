import type { CellValue, DatabaseProperty, SelectOption } from "./databases.js";
import { statusGroupOf } from "./property-meanings.js";
import { canControl, conditionHolds, type Cells } from "./show-when.js";
import type { ShowWhen } from "./when-schema.js";

/**
 * Which options of a column are offered where: an option can have a condition ("offered when Project is App"). It says what
 * there is to choose, never what a cell may hold: a value stays that isn't offered. views.ts imports this file, so nothing
 * here may import a value from views.ts or databases.ts. See docs/TRACKER_CONTRACTS.md, "Options for some rows only".
 */

type Column = Pick<DatabaseProperty, "type" | "config">;
type Controlling = Pick<DatabaseProperty, "id" | "type">;

const STATUS_ORDER = ["todo", "in_progress", "done"] as const;
/** All options of a column in display order: as arranged, and for a status column by category first. */
export function orderedOptions(prop: Column): SelectOption[] {
  const options = prop.config.options ?? [];
  if (prop.type !== "status") return options;
  return STATUS_ORDER.flatMap((g) => options.filter((o) => statusGroupOf(o) === g));
}

/**
 * Where options are to be chosen. A row, or a new one that isn't saved yet: its cells. A view: which values its filters leave
 * for a column in every row it can show, null when they don't say (`offersOfView`).
 */
export type OfferContext = { properties: readonly Controlling[]; values: Cells } | ViewOffers;
export interface ViewOffers {
  properties: readonly Controlling[];
  only: (propertyId: string) => readonly string[] | null;
}

export const hasConditions = (prop: Pick<DatabaseProperty, "config">): boolean => !!prop.config.options?.some(({ when }) => when);

/** Whether an option is offered there. One whose controlling column is gone is offered everywhere. */
export function isOffered({ when }: Pick<SelectOption, "when">, context: OfferContext | null): boolean {
  if (!when || !context) return true;
  const type = context.properties.find(({ id }) => id === when.propertyId)?.type;
  if ("values" in context) return conditionHolds(when, type, context.values, true);
  if (type === undefined || !canControl(type)) return true;
  const only = context.only(when.propertyId);
  return !only || only.some((id) => when.isAnyOf.includes(id));
}

/** The options to choose from, in display order. Without a context, all of them. */
export function offeredOptions(prop: Column, context: OfferContext | null): SelectOption[] {
  const options = orderedOptions(prop);
  return context && hasConditions(prop) ? options.filter((option) => isOffered(option, context)) : options;
}

/** The column that the options of a column depend on: that of the first condition, of those whose column is still there if any is. */
export function controllingColumn(prop: Pick<DatabaseProperty, "config">, properties: readonly Controlling[]): string | null {
  const ids = (prop.config.options ?? []).flatMap(({ when }) => when?.propertyId ?? []);
  return ids.find((id) => properties.some((column) => column.id === id && canControl(column.type))) ?? ids[0] ?? null;
}

/** The columns that the options of a column depend on, directly or through the options of another. They can't depend on it in turn. */
export function columnsBehindOptions(properties: readonly Pick<DatabaseProperty, "id" | "config">[], id: string, seen = new Set<string>()): Set<string> {
  for (const { when } of properties.find((column) => column.id === id)?.config.options ?? []) {
    if (!when || seen.has(when.propertyId)) continue;
    seen.add(when.propertyId);
    columnsBehindOptions(properties, when.propertyId, seen);
  }
  return seen;
}

/** The columns that the options of a column can depend on. */
export const columnsForOptions = <P extends Pick<DatabaseProperty, "id" | "type" | "config">>(properties: readonly P[], id: string): P[] =>
  properties.filter((column) => column.id !== id && canControl(column.type) && !columnsBehindOptions(properties, column.id).has(id));

/** The condition that this row meets by one of its columns: "Project is App", for an item of App. None without a value there. */
export function conditionOfRow(propertyId: string | null, properties: readonly Controlling[], values: Cells): ShowWhen | undefined {
  const type = properties.find(({ id }) => id === propertyId)?.type;
  if (!propertyId || !type || !canControl(type)) return undefined;
  const value = values[propertyId];
  const isAnyOf = type === "checkbox" ? [String(value === true)] : [value].flat().filter((id): id is string => typeof id === "string" && !!id);
  return isAnyOf.length ? { propertyId, isAnyOf: [...new Set(isAnyOf)].slice(0, 500) } : undefined;
}

/**
 * The condition of an option made while filling in a row: offered for what that row is of. None in a column whose options have
 * no conditions, and for a row without a value to go by.
 */
export const conditionOfNewOption = (prop: Pick<DatabaseProperty, "config">, properties: readonly Controlling[], values: Cells): ShowWhen | undefined =>
  conditionOfRow(controllingColumn(prop, properties), properties, values);

/**
 * The option a name stands for in a row. Several may be called the same, each for its own project: then the one that is
 * offered there, else the first.
 */
export function namedOption(prop: Column, name: string, context: OfferContext | null): SelectOption | undefined {
  const wanted = name.toLowerCase();
  const named = (prop.config.options ?? []).filter((option) => option.name.toLowerCase() === wanted);
  return named.length > 1 ? (named.find((option) => isOffered(option, context)) ?? named[0]) : named[0];
}

/**
 * The cells of a new row with the status it starts with: the first one offered of the category "To do", in a status column
 * whose options have conditions. A status that somebody chose, or a view asked for (`chosen`, column ids), stays, also where
 * it isn't offered. Any other follows when what the options depend on changes. Without conditions a new row starts without
 * a status, as ever.
 */
export function withStartingStatus(
  properties: readonly DatabaseProperty[],
  values: Readonly<Record<string, CellValue>>,
  chosen: ReadonlySet<string> = new Set(Object.keys(values)),
): Record<string, CellValue> {
  let settled = { ...values };
  for (const prop of properties) {
    if (prop.type !== "status" || chosen.has(prop.id) || !hasConditions(prop)) continue;
    const offered = offeredOptions(prop, { properties, values: settled });
    if (offered.some(({ id }) => id === settled[prop.id])) continue;
    const { [prop.id]: _, ...rest } = settled;
    const first = offered.find((option) => statusGroupOf(option) === "todo");
    settled = first ? { ...rest, [prop.id]: first.id } : rest;
  }
  return settled;
}
