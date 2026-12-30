import { visibleCommand } from "../../policy/pending";
import { hasConditions, type DatabaseProperty, type RelatedRow } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import type { NotSent } from "../../sync/types";
import { namesOf } from "../model/filterRows";
import { peopleNames, relatedLabel } from "../model/evaluate";
import { frameBodies, readableProjection, relatedKey, type ProjectionState } from "../model/replica";
import { selectionKey } from "../model/selection";
import type { OfferNames } from "../model/types";
import { viewScopeKey, viewScopeSql } from "../view-config/command";
import { isPropertyCommand, propertyCommandSql, propertyDatabase } from "./definition";

/** The rows that conditions of options name, by their databases. */
function rowsNamed(properties: readonly DatabaseProperty[]): Map<string, Set<string>> {
  const targets = new Map(properties.flatMap(({ id, type, config }) => (type === "relation" && config.databaseId ? [[id, config.databaseId]] : [])));
  const wanted = new Map<string, Set<string>>();
  for (const { when } of properties.flatMap(({ config }) => config.options ?? [])) {
    const databaseId = when && targets.get(when.propertyId);
    if (!databaseId) continue;
    const ids = wanted.get(databaseId) ?? new Set();
    for (const id of when.isAnyOf) ids.add(id);
    wanted.set(databaseId, ids);
  }
  return wanted;
}

/**
 * What the rows are called that options are offered for: as the server's copy names them (`related`), also those chosen here
 * and not sent yet, and those renamed here in a copy of their own.
 */
export function* readOfferRows(
  tx: ReadTransaction,
  state: ProjectionState,
  databaseId: string,
  properties: readonly DatabaseProperty[],
  related: Record<string, RelatedRow>,
  account: string,
): Task<Record<string, RelatedRow>> {
  const wanted = rowsNamed(properties);
  if (!wanted.size) return {};
  const waiting = yield* tx.all<{ named: string }>(
    `SELECT effect->'$.view.named' AS named FROM sync_outbox
     WHERE ${visibleCommand} AND ${propertyCommandSql} AND ${viewScopeSql} = ? AND effect->'$.view.named' IS NOT NULL ORDER BY sequence`,
    [viewScopeKey({ databaseId })],
  );
  const chosen = Object.assign({}, ...waiting.map(({ named }) => JSON.parse(named) as object)) as Record<string, RelatedRow>;
  const known = Object.fromEntries([...wanted.values()].flatMap((ids) => [...ids].flatMap((id) => (related[id] ? [[id, related[id]]] : []))));
  return { ...known, ...(yield* namesOf(tx, state, wanted, related, chosen, account)) };
}

/** The same names from a copy that isn't read yet, for the editor of the columns. */
export function* readOfferNames(
  tx: ReadTransaction,
  state: ProjectionState,
  databaseId: string,
  properties: readonly DatabaseProperty[],
  account: string,
): Task<OfferNames> {
  const keys = [...rowsNamed(properties)].flatMap(([target, ids]) => [...ids].map((id) => relatedKey(target, id)));
  const frames = keys.length ? yield* frameBodies(tx, state.key, keys) : [];
  const related = Object.fromEntries(frames.flatMap((frame) => (frame.type === "relatedRow" ? [[frame.raw.id, relatedLabel(frame)]] : [])));
  return { related: yield* readOfferRows(tx, state, databaseId, properties, related, account), people: yield* peopleNames(tx, state.key) };
}

/** Changes of columns that weren't sent, with what is needed to say what options are offered for, or which columns are named, in both versions. */
export function* withOfferNames(tx: ReadTransaction, records: NotSent[]): Task<NotSent[]> {
  const result: NotSent[] = [];
  for (const record of records) {
    const { command, values } = record;
    const versions = [command.payload, values.property?.base, values.property?.current] as (Pick<DatabaseProperty, "config"> | null | undefined)[];
    const limited = isPropertyCommand(command) ? versions.flatMap((version) => (version?.config && hasConditions(version) ? [version] : [])) : [];
    const databaseId = isPropertyCommand(command) && (limited.length || command.type === "properties.setTaskColumns") ? propertyDatabase(command) : undefined;
    const state = databaseId && (yield* readableProjection(tx, selectionKey({ databaseId })));
    const [schema] = state ? yield* frameBodies(tx, state.key, ["schema"]) : [];
    if (!databaseId || !state || schema?.type !== "schema") {
      result.push(record);
      continue;
    }
    const columns = [...schema.properties, ...limited.map(({ config }) => ({ id: "", name: "", type: "select" as const, position: 0, config }))];
    result.push({ ...record, offers: { properties: schema.properties, ...(yield* readOfferNames(tx, state, databaseId, columns, "")) } });
  }
  return result;
}

/** Of the people a copy names, those that options are offered for. */
export function offerPeople(properties: readonly DatabaseProperty[], people: OfferNames["people"]): OfferNames["people"] {
  const columns = new Set(properties.flatMap(({ id, type }) => (type === "person" ? [id] : [])));
  const ids = properties.flatMap(({ config }) => config.options ?? []).flatMap(({ when }) => (when && columns.has(when.propertyId) ? when.isAnyOf : []));
  return Object.fromEntries(ids.flatMap((id) => (people[id] ? [[id, people[id]]] : [])));
}
