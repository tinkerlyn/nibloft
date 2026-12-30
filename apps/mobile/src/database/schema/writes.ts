import {
  canHoldOne,
  columnsForPart,
  declaredTaskColumnIds,
  hasOptions,
  setMeaning,
  STRUCTURAL_TYPES,
  TASK_PARTS,
  type DatabaseProperty,
  type PropertyConfig,
  type PropertyType,
  type RelatedRow,
  type SetPropertyMeaning,
  type SetTaskColumns,
} from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { equalValue, type FieldValue } from "../../sync/editValues";
import type { Entry } from "../../sync/outbox";
import type { CommandContext, CommandDraft, LocalEffect } from "../../sync/types";
import type { ProjectionState } from "../model/replica";
import type { DatabaseSchema } from "../model/types";
import { readPropertyChoices } from "./choices";
import {
  changedColumns,
  completeRollup,
  isPropertyCommand,
  maxProperties,
  propertyChoicesPermit,
  limitsTaken,
  propertyDefinition,
  PropertyEditError,
  sentConfig,
  withLimitsTaken,
  type PropertyInput,
} from "./definition";
import { retypedConfig, storedConfig, type projectColumns } from "./projection";

/** One change of a database's columns. `expected` is the column as the person saw it. */
export type PropertyAction =
  | { kind: "create"; id: string; input: PropertyInput }
  /** In `config`, an option with `when: null` is offered everywhere from now on. `named`: the rows chosen here that options are offered for. */
  | { kind: "update"; expected: DatabaseProperty; name?: string; type?: PropertyType; config?: PropertyConfig; named?: Record<string, RelatedRow> }
  | { kind: "meaning"; expected: DatabaseProperty; change: Pick<SetPropertyMeaning, "single" | "keep"> }
  | { kind: "delete"; expected: DatabaseProperty }
  /** The columns of the task list, all at once. All null: it is none any more. */
  | { kind: "tasks"; columns: SetTaskColumns }
  | { kind: "move"; order: readonly string[] };

export type SchemaSource = {
  state: ProjectionState;
  /** The columns with the changes made here. */
  schema: DatabaseSchema;
  columns: ReturnType<typeof projectColumns>;
  entries: Entry[];
  context: CommandContext;
};

/** `draft`: the command to queue, if one is left. `replaces`: the unsent one that it takes the place of. */
export type PropertyPlan = { draft?: CommandDraft; effect: LocalEffect; replaces?: string };

const maxDependencies = 50;
const changed = () => new PropertyEditError("changed", "The property changed.");
const unavailable = () => new PropertyEditError("unavailable", "This database does not permit property changes.");
const waiting = () => new PropertyEditError("waiting", "An earlier change of this property must be sent first.");

const unsent = (entry: Entry) => entry.state === "queued" && !entry.wire_command && !entry.receipt;
const targets = (entry: Entry, id: string) => isPropertyCommand(entry.command) && changedColumns(entry.command).includes(id);

function* hasDependents(tx: ReadTransaction, id: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sync_outbox, json_each(command, '$.dependsOn') AS dependency WHERE dependency.value = ? LIMIT 1", [id])).length > 0;
}

/**
 * The command for a change, based on what the person saw: a proof kept with the database, or this iPad's own earlier
 * change of the same column. The proofs of the cells and of the order stay good through this iPad's own changes.
 */
export function* planPropertyChange(
  tx: ReadTransaction,
  source: SchemaSource,
  databaseId: string,
  action: PropertyAction,
  supersedes?: string,
): Task<PropertyPlan | undefined> {
  const { state, schema, columns, entries } = source;
  const proofs = state.environment?.propertyRevisions;
  const dependsOn = new Set<string>();
  const base: CommandDraft["base"] = {};
  const missingBase = () => new PropertyEditError("base", "The property edit has no matching base.");
  const after = (entry: Entry) => {
    dependsOn.add(entry.id);
    return { commandId: entry.id };
  };
  const createdBy = (id: string | undefined) => entries.find((entry) => entry.command.type === "property.create" && entry.command.payload.id === id);
  const rollupTarget = (config: PropertyConfig) => schema.properties.find(({ id }) => id === config.relationPropertyId)?.config.databaseId;
  const finish = (draft: Omit<CommandDraft, "base" | "dependsOn">, effect: LocalEffect, replaces?: string): PropertyPlan => ({
    draft: { ...draft, base, dependsOn: [...dependsOn] } as CommandDraft,
    effect,
    replaces,
  });

  if (action.kind === "move") {
    const { order } = action;
    const ids = new Set(schema.properties.map(({ id }) => id));
    if (ids.size !== order.length || new Set(order).size !== order.length || order.some((id) => !ids.has(id))) throw changed();
    if (schema.properties.every(({ id }, index) => id === order[index])) return;
    if (typeof proofs?.order !== "string") throw missingBase();
    for (const { command } of entries) {
      // The server gives the other side of a two-way relation an ID this iPad doesn't know yet.
      if (command.type === "property.create" && command.payload.twoWay && command.payload.config.databaseId === databaseId) throw waiting();
    }
    base.order = proofs.order;
    for (const entry of entries) if (entry.command.type === "property.create" || entry.command.type === "property.delete") dependsOn.add(entry.id);
    if (dependsOn.size > maxDependencies) throw waiting();
    const previous = entries.findLast(({ command }) => command.type === "properties.reorder");
    return finish(
      { type: "properties.reorder", payload: { id: databaseId, propertyIds: [...order] } },
      {},
      previous && unsent(previous) ? previous.id : undefined,
    );
  }

  if (action.kind === "tasks") {
    const { status, assignee, due } = action.columns;
    const columns = { status, assignee, due };
    const { properties } = schema;
    for (const part of TASK_PARTS) {
      if (columns[part] !== null && !columnsForPart(properties, part).some(({ id }) => id === columns[part])) throw changed();
    }
    const declared = declaredTaskColumnIds(schema);
    // What stands in the settings of a column that no longer fits is taken away too.
    const left = status === null && properties.some(({ config }) => config.meaning?.some((meaning) => meaning.startsWith("task.")));
    if (equalValue(columns, declared) && !left) return;
    const last = entries.at(-1);
    const replaced = !supersedes && last?.command.type === "properties.setTaskColumns" && unsent(last) ? last : undefined;
    const expected = replaced?.command.type === "properties.setTaskColumns" ? replaced.command.payload.expected : declared;
    // Back to what the server has: nothing is left to send.
    if (replaced && equalValue(columns, expected)) return { effect: {}, replaces: replaced.id };
    const chosen = new Set(Object.values(columns));
    for (const entry of entries) {
      const { command } = entry;
      const makes = command.type === "property.create" || (command.type === "property.update" && !!command.payload.type);
      if (makes && chosen.has(command.payload.id)) dependsOn.add(entry.id);
    }
    if (dependsOn.size > maxDependencies) throw waiting();
    const command = { type: "properties.setTaskColumns", payload: { id: databaseId, ...columns, expected } } as const;
    const named = new Set([...chosen, ...Object.values(expected)]);
    const columnNames = Object.fromEntries(properties.flatMap(({ id, name }) => (named.has(id) ? [[id, name]] : [])));
    return finish(command, { columnNames }, replaced?.id);
  }

  if (action.kind === "create") {
    const { id, input } = action;
    if (schema.properties.some((property) => property.id === id)) throw changed();
    const twins = input.type === "relation" && input.twoWay && input.config.databaseId === databaseId ? 2 : 1;
    if (schema.properties.length + twins > maxProperties) throw new PropertyEditError("limit", "This database has too many properties.");
    if (!propertyChoicesPermit(input, yield* readPropertyChoices(tx, state, schema)))
      throw new PropertyEditError("related", "The related database or property is unavailable.");
    const relation = createdBy(input.config.relationPropertyId);
    if (relation) after(relation);
    return finish(
      { type: "property.create", payload: { ...input, id, databaseId } },
      { propertyName: input.name, ...(input.type === "rollup" && { rollupTarget: rollupTarget(input.config) }) },
    );
  }

  const { expected } = action;
  const { id } = expected;
  const current = schema.properties.find((property) => property.id === id);
  if (!current || !equalValue(propertyDefinition(current) as FieldValue, propertyDefinition(expected) as FieldValue)) throw changed();
  const target = { id, databaseId };
  const effect: LocalEffect = { propertyBase: propertyDefinition(current) as FieldValue, propertyName: current.name };
  const previous = entries.findLast((entry) => targets(entry, id));
  /** An unsent change of the same column takes this one in, unless something queued since builds on it. */
  const absorbs =
    !supersedes && previous && unsent(previous) && (previous === entries.at(-1) || current.type === "button") && !(yield* hasDependents(tx, previous.id))
      ? previous
      : undefined;
  const propertyBase = () => {
    // The columns of a task list are declared without a proof of them. A change based on that would overwrite somebody else's.
    if (columns.followed.has(id) || previous?.command.type === "properties.setTaskColumns") throw waiting();
    if (previous) return after(previous);
    const proof = proofs?.properties?.[id]?.property;
    if (typeof proof !== "string") throw missingBase();
    return proof;
  };
  const cellsBase = () => {
    const created = createdBy(id);
    if (created) return after(created);
    const proof = proofs?.properties?.[id]?.cells;
    if (typeof proof !== "string") throw missingBase();
    return proof;
  };

  if (action.kind === "delete") {
    if (current.type === "title") throw unavailable();
    if (absorbs?.command.type === "property.create") return { effect: {}, replaces: absorbs.id };
    base.property = propertyBase();
    base.cells = cellsBase();
    return finish({ type: "property.delete", payload: target }, effect);
  }

  if (action.kind === "meaning") {
    if (!canHoldOne(current)) throw unavailable();
    if (columns.retyped.has(id)) throw waiting();
    if (equalValue(setMeaning(current.config, action.change) as FieldValue, current.config as FieldValue)) return;
    base.property = propertyBase();
    if (action.change.keep) base.cells = cellsBase();
    return finish({ type: "property.setMeaning", payload: { ...target, ...action.change } }, effect);
  }

  const name = action.name === current.name ? undefined : action.name;
  const type = action.type === current.type ? undefined : action.type;
  const wanted = action.config && limitsTaken(action.config, current.config);
  const config = wanted && equalValue(wanted as FieldValue, current.config as FieldValue) ? undefined : wanted;
  if (!name && !type && !config) return;
  if (type && [current.type, type].some((entry) => entry === "title" || STRUCTURAL_TYPES.includes(entry))) throw unavailable();
  // What the server makes of the old values (a select's options, say) is known only once it has done so.
  if ((type || config) && columns.retyped.has(id) && absorbs?.command.type !== "property.create") throw waiting();
  if (config && current.type === "rollup") {
    if (!completeRollup(config) || !propertyChoicesPermit({ type: current.type, config }, yield* readPropertyChoices(tx, state, schema))) {
      throw new PropertyEditError("related", "The related database or property is unavailable.");
    }
    const relation = createdBy(config.relationPropertyId);
    if (relation) after(relation);
    effect.rollupTarget = rollupTarget(config);
  }
  // Until the server's copy names them.
  const named = { ...absorbs?.effect.view?.named, ...action.named };
  if (Object.keys(named).length) effect.view = { named };
  const payload = { ...(name && { name }), ...(type && { type }), ...(config && { config: sentConfig(config) }) };
  if (absorbs?.command.type === "property.create") {
    const { command } = absorbs;
    for (const entry of command.dependsOn) dependsOn.add(entry);
    Object.assign(base, command.base);
    const made = {
      ...command.payload,
      ...payload,
      ...((type || config) && { config: type ? retypedConfig(current, type, config) : storedConfig(config!, current.type, current) }),
    };
    return finish(
      { type: "property.create", payload: made },
      {
        ...absorbs.effect,
        ...(effect.rollupTarget && { rollupTarget: effect.rollupTarget }),
        ...(effect.view && { view: effect.view }),
        propertyName: made.name,
      },
      absorbs.id,
    );
  }
  const kept = config?.options && new Set(config.options.map((option) => option.id));
  const destructive = !!type || (!!kept && hasOptions(current.type) && !!current.config.options?.some((option) => !kept.has(option.id)));
  // The server converts the cells with the settings it has: a type change goes out after the settings, not with them.
  const settingsFirst = !!type && absorbs?.command.type === "property.update" && !!absorbs.command.payload.config;
  if (absorbs?.command.type === "property.update" && !absorbs.command.payload.type && !settingsFirst && !columns.followed.has(id)) {
    const { command } = absorbs;
    for (const entry of command.dependsOn) dependsOn.add(entry);
    Object.assign(base, command.base);
    if (destructive) base.cells ??= cellsBase();
    return finish(
      {
        type: "property.update",
        payload: {
          ...command.payload,
          ...payload,
          ...(config && { config: withLimitsTaken(payload.config!, command.payload.config as PropertyConfig | undefined) }),
        },
      },
      { ...absorbs.effect, ...effect, propertyBase: absorbs.base_values.property },
      absorbs.id,
    );
  }
  base.property = propertyBase();
  if (destructive) base.cells = cellsBase();
  return finish({ type: "property.update", payload: { ...target, ...payload } }, effect);
}
