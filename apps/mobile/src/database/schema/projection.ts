import { visibleCommand } from "../../policy/pending";
import {
  defaultPropertyConfig,
  hasOptions,
  normalizeOptions,
  renameFormulaReference,
  setMeaning,
  TASK_PARTS,
  withStoredMeaning,
  type DatabaseProperty,
  type MobileDatabasePage,
  type MobileDatabasePropertyRevisions,
  type PropertyConfig,
  type PropertyType,
  type SelectOption,
} from "../../reuse/database";
import type { ReadTransaction } from "../../storage";
import { equalValue } from "../../sync/editValues";
import { decodeOutbox, type Entry } from "../../sync/outbox";
import type { CommandContext } from "../../sync/types";
import { visibleReceiptTarget } from "../../sync/view";
import type { ProjectionState } from "../model/replica";
import type { DatabaseSchema } from "../model/types";
import { viewScopeKey, viewScopeSql } from "../view-config/command";
import { isPropertyCommand, propertyCommandSql, propertyDefinition } from "./definition";

export type PropertyRevisions = MobileDatabasePropertyRevisions;
/** `pending`: a column made or given another type here and not on the server yet. Its cells can't be written. */
export type ProjectedProperty = DatabaseProperty & { pending?: true };

export function* propertyEntries(tx: ReadTransaction, databaseId: string, state: ProjectionState) {
  return decodeOutbox(
    yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
      `SELECT * FROM sync_outbox WHERE ${propertyCommandSql} AND ${viewScopeSql} = ?
     AND session = ? AND generation = ? AND state IN ('queued', 'sent', 'applied') AND reason IS NOT 'clock_skew'
     AND ${visibleCommand} AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence`,
      [viewScopeKey({ databaseId }), state.session, state.generation, state.key],
    ),
  );
}

type SentOptions = readonly { id: string; name?: string; color?: string; group?: string; when?: SelectOption["when"] | null }[];
/**
 * Settings as the server stores them: an option sent without a name keeps the one it has, and one without `when` what it is
 * offered for (null: everywhere from now on). The meaning stays.
 */
export function storedConfig(sent: PropertyConfig, type: PropertyType, current: DatabaseProperty): PropertyConfig {
  const known = new Map((current.config.options ?? []).map((option) => [option.id, option]));
  const options = (sent.options as SentOptions | undefined)?.map((option) => {
    const { when, ...stored } = { ...known.get(option.id), ...option };
    return { ...stored, ...(when && { when }) };
  }) as PropertyConfig["options"];
  const config = { ...sent, ...(options && { options: normalizeOptions(type, options) }) };
  return withStoredMeaning(config, type === current.type ? current.config : undefined);
}

export function retypedConfig(current: DatabaseProperty, type: PropertyType, sent?: PropertyConfig): PropertyConfig {
  const config = { ...defaultPropertyConfig(type), ...sent };
  if (hasOptions(type) && hasOptions(current.type)) config.options = current.config.options;
  return storedConfig(config, type, current);
}

/**
 * The columns with the changes made here and not covered by the kept copy. `followed` names those that change with
 * another column's edit (a formula with a renamed column, the other side of a deleted relation): no proof on this iPad
 * shows them as the server will have them, so they can be edited once the first change is through.
 */
export function projectColumns(saved: readonly DatabaseProperty[], entries: readonly Entry[]) {
  const properties = new Map(saved.map((property) => [property.id, property]));
  const created = new Set<string>();
  /** Each as it was before its type changed: with the options and settings edited here until then. */
  const retyped = new Map<string, DatabaseProperty>();
  const followed = new Set<string>();
  let position = Math.max(-1, ...saved.map((property) => property.position));
  let moved = false;
  const change = (id: string, config: PropertyConfig) => {
    properties.set(id, { ...properties.get(id)!, config });
    followed.add(id);
  };
  for (const entry of entries) {
    const { command } = entry;
    if (!isPropertyCommand(command)) continue;
    const fields = entry.state === "applied" ? visibleReceiptTarget(entry)?.fields : undefined;
    if (command.type === "properties.reorder") {
      const order = Array.isArray(fields?.order?.value) ? (fields.order.value as string[]) : command.payload.propertyIds;
      order.forEach((id, index) => {
        const property = properties.get(id);
        if (property) properties.set(id, { ...property, position: index });
      });
      position = Math.max(position, order.length - 1);
      moved = true;
      continue;
    }
    if (command.type === "properties.setTaskColumns") {
      for (const part of TASK_PARTS) {
        const name = `task.${part}` as const;
        for (const property of properties.values()) {
          const had = property.config.meaning ?? [];
          if (had.includes(name) === (property.id === command.payload[part])) continue;
          const meaning = had.includes(name) ? had.filter((entry) => entry !== name) : [...had, name];
          properties.set(property.id, { ...property, config: setMeaning(property.config, { meaning }) });
        }
      }
      continue;
    }
    const { id } = command.payload;
    const current = properties.get(id);
    const value = fields?.property?.value;
    const received = value && typeof value === "object" && !Array.isArray(value) ? (value as ReturnType<typeof propertyDefinition>) : undefined;
    if (command.type === "property.delete") {
      if (!current) continue;
      properties.delete(id);
      const twin = current.config.twinPropertyId ? properties.get(current.config.twinPropertyId) : undefined;
      // The two sides of sub-items and dependencies go together. Any other relation stays as a one-way one.
      if (twin && current.config.role && twin.config.role) properties.delete(twin.id);
      else if (twin) change(twin.id, { ...twin.config, twinPropertyId: null });
    } else if (command.type === "property.create") {
      created.add(id);
      properties.set(id, { ...(received ?? propertyDefinition(command.payload)), position: current?.position ?? ++position });
    } else if (current) {
      let next = received;
      if (!next && command.type === "property.setMeaning") next = { ...current, config: setMeaning(current.config, command.payload) };
      if (!next && command.type === "property.update") {
        const { name = current.name, type = current.type } = command.payload;
        const config = command.payload.config as PropertyConfig | undefined;
        next = {
          id,
          name,
          type,
          config: type !== current.type ? retypedConfig(current, type, config) : config ? storedConfig(config, type, current) : current.config,
        };
      }
      if (!next) continue;
      if (next.type !== current.type && !retyped.has(id)) retyped.set(id, current);
      properties.set(id, { ...next, position: current.position });
      // Formulas name columns by their name and follow a new one.
      if (next.name !== current.name) {
        for (const formula of properties.values()) {
          if (formula.type !== "formula" || !formula.config.expression || formula.id === id) continue;
          const expression = renameFormulaReference(formula.config.expression, current.name, next.name);
          if (expression !== formula.config.expression) change(formula.id, { ...formula.config, expression });
        }
      }
    }
  }
  const list = [...properties.values()];
  return { properties: moved ? list.sort((a, b) => a.position - b.position) : list, created, retyped, followed };
}

export const projectProperties = (saved: readonly DatabaseProperty[], entries: readonly Entry[]) => projectColumns(saved, entries).properties;

/**
 * The columns as the views show them. The cells of a column with a new type are still those of the old one until the
 * server has converted them, so it keeps its old type here.
 */
export function shownProperties(saved: readonly DatabaseProperty[], entries: readonly Entry[]): ProjectedProperty[] {
  const { properties, created, retyped } = projectColumns(saved, entries);
  const old = new Set(saved.map((property) => property.id));
  return properties.map((property) => {
    const before = old.has(property.id) ? retyped.get(property.id) : undefined;
    if (before) return { ...property, type: before.type, config: before.config, pending: true };
    return created.has(property.id) && !old.has(property.id) ? { ...property, pending: true } : property;
  });
}

/** The kept schema as the person sees it. A placement or a shared row keeps no record of the changes it has received. */
export function* shownSchema(tx: ReadTransaction, databaseId: string, state: ProjectionState, schema: DatabaseSchema) {
  const source = state.key === viewScopeKey({ databaseId });
  const entries = (yield* propertyEntries(tx, databaseId, state)).filter((entry) => source || entry.state !== "applied");
  return { entries, schema: entries.length ? { ...schema, properties: shownProperties(schema.properties, entries) } : schema };
}

/** Whether every column can be changed with what is kept, also offline. */
export function provesColumns(revisions: PropertyRevisions | undefined, schema: DatabaseSchema) {
  return typeof revisions?.order === "string" && schema.properties.every(({ id }) => revisions.properties?.[id] !== undefined);
}

type PreviousPropertyRevisions = CommandContext & { schema?: DatabaseSchema; revisions?: PropertyRevisions };

/** The proofs of a newer copy: those that came with it, and the kept ones of columns that didn't change. */
export function mergedPropertyRevisions(
  received: MobileDatabasePage["propertyRevisions"],
  schema: DatabaseSchema | undefined,
  context: CommandContext,
  previous?: PreviousPropertyRevisions,
): PropertyRevisions | undefined {
  if (!schema) return;
  const kept = previous?.session === context.session && previous.generation === context.generation ? previous.revisions : undefined;
  const order = received?.order ?? kept?.order;
  if (typeof order !== "string") return;
  const old = new Map(previous?.schema?.properties.map((property) => [property.id, propertyDefinition(property)]));
  const properties: PropertyRevisions["properties"] = {};
  for (const property of schema.properties) {
    const same = equalValue(propertyDefinition(property), old.get(property.id));
    const revision = received?.properties[property.id] ?? (same ? kept?.properties?.[property.id] : undefined);
    if (revision) properties[property.id] = revision;
  }
  return { order, properties };
}
