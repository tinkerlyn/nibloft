import { filterText, parseItemKey, rowKeyText, searchRows, spokenKey, type DatabaseProperty, type RowKeys } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { namedRows, wholeRows } from "./filterRows";
import { findRowKeys } from "./keyLookup";
import { rowCommands, rowCreates } from "./overlay";
import { frameBodies, frameKey, projectionState, readableProjection } from "./replica";
import { selectionKey } from "./selection";
import type { DatabaseSelection } from "./types";

/** `key`: what the row shows in the first ID column of its database, WEB-12. */
export type RelationChoice = { id: string; title: string; key?: string };
export type RelationQuery = { text?: string; offset?: number; ids?: readonly string[]; untitled?: string };
export type RelationChoices = {
  databaseId: string;
  title?: string;
  rows: RelationChoice[];
  more: boolean;
  canCreate: boolean;
  prerequisites: Record<string, string>;
};

export const relationWindowSize = 40;

export function normalizeChoice(s: string) {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/** A choice as it is written, its key before its title, and as VoiceOver says it. */
export function choiceNames({ title, key }: RelationChoice, untitled: string): { title: string; spoken?: string } {
  const name = title.trim() || untitled;
  return key ? { title: `${key} ${name}`, spoken: `${spokenKey(key)}, ${name}` } : { title: name };
}

/**
 * The rows a relation can link to. A text finds a row by its title, by a part of its key and, in a database that is on
 * this iPad, by a whole key it had before; whose key it is comes first. The others are in the order of their database, or by
 * their titles when only some of them are here.
 *
 * Look only at the target's readable root projection or this source's authorized dependency frames.
 */
export function* readRelationChoices(
  tx: ReadTransaction,
  selection: DatabaseSelection,
  propertyId: string,
  { text = "", offset = 0, ids, untitled = "" }: RelationQuery,
  account = "",
): Task<RelationChoices | undefined> {
  const source = yield* readableProjection(tx, selectionKey(selection));
  if (!source) return;
  const [schema] = yield* frameBodies(tx, source.key, ["schema"]);
  const databaseId =
    schema?.type === "schema" ? schema.properties.find((property) => property.id === propertyId && property.type === "relation")?.config.databaseId : undefined;
  if (!databaseId) return;

  const key = selectionKey({ databaseId });
  const root = yield* projectionState(tx, key);
  const full = root?.environment && root.session === source.session && root.generation === source.generation;
  // A followed target can explicitly lose access ahead of the source's next pull.
  if (!full && root?.fence) return;
  const [targetSchema] = full ? yield* frameBodies(tx, key, ["schema"]) : [];
  const [cached] = full
    ? [undefined]
    : yield* tx.all<{ present: number }>("SELECT 1 AS present FROM database_frames WHERE selection = ? AND kind = 'relatedRow' AND source = ? LIMIT 1", [
        source.key,
        databaseId,
      ]);
  if (!full && !cached) return;

  const canCreate =
    schema?.type === "schema" &&
    (schema.role === "full" || schema.role === "editor") &&
    targetSchema?.type === "schema" &&
    (targetSchema.role === "full" || targetSchema.role === "editor");
  const prerequisites: Record<string, string> = {};
  const requested = ids ? new Set(ids) : undefined;
  const rows: RelationChoice[] = [];
  if (full && requested?.size) {
    for (const entry of rowCreates(yield* rowCommands(tx, databaseId, root, ids))) {
      if (entry.command.type !== "row.create") continue;
      const { id, title } = entry.command.payload;
      const [row] = yield* frameBodies(tx, key, [frameKey("row", id)]);
      if (row?.type !== "row") {
        rows.push({ id, title: title ?? "" });
        prerequisites[entry.id] = id;
      }
    }
  }
  const properties = full ? targetSchema : (yield* frameBodies(tx, source.key, [JSON.stringify(["relatedSchema", databaseId])]))[0];
  const numbered: DatabaseProperty | undefined =
    properties?.type === "schema" || properties?.type === "relatedSchema" ? properties.properties.find(({ type }) => type === "unique_id") : undefined;
  const values = full ? "$.row" : "$.raw";
  const rowsAmong = (scope: string, args: (string | number)[]) =>
    tx.all<{ id: string; title: string; keys: string | null; number: string | number | null }>(
      `SELECT subject AS id, ${full ? "body->>'$.row.title'" : "body->>'$.label.title'"} AS title, body->'${values}.keys' AS keys, body->>? AS number
       FROM database_frames WHERE selection = ? AND kind = ? AND source = ? AND ${scope}`,
      [`${values}.values.${JSON.stringify(numbered?.id ?? "")}`, full ? key : source.key, full ? "row" : "relatedRow", databaseId, ...args],
    );
  function choice({ id, title, keys, number }: { id: string; title: string; keys: string | null; number: string | number | null }): RelationChoice {
    const shown = numbered && number != null ? rowKeyText(numbered.config, number, keys ? (JSON.parse(keys) as RowKeys)[numbered.id] : undefined) : "";
    return shown ? { id, title, key: shown } : { id, title };
  }
  const window = (more: boolean): RelationChoices => ({
    databaseId,
    title: targetSchema?.type === "schema" ? targetSchema.database?.title : undefined,
    rows: more ? rows.slice(0, relationWindowSize) : rows,
    more,
    canCreate,
    prerequisites,
  });

  // The rows whose very key it is go before all others, on the first page.
  const typed = requested ? null : parseItemKey(text);
  const named = typed && full ? (yield* findRowKeys(tx, text, account, { databaseId })).map(({ row }) => row.id) : [];
  const first = named.length ? (yield* rowsAmong("subject IN (SELECT value FROM json_each(?))", [JSON.stringify(named)])).map(choice) : [];
  first.sort((a, b) => named.indexOf(a.id) - named.indexOf(b.id));
  const before = new Set(first.map(({ id }) => id));
  rows.push(...first.slice(offset));
  if (requested) {
    rows.push(...(yield* rowsAmong("subject IN (SELECT value FROM json_each(?)) ORDER BY subject", [JSON.stringify(ids)])).map(choice));
    return window(false);
  }
  // As the browser lists them: in the order of the database, those that fit a text best first.
  const all = (full && (yield* wholeRows(tx, root, databaseId, account))) || (yield* namedRows(tx, source, databaseId));
  const others = all.rows.flatMap((row) => (before.has(row.id) ? [] : [row.title.trim() ? row : { ...row, titleText: filterText(untitled) }]));
  const skipped = Math.max(0, offset - first.length);
  const found = searchRows(others, text, skipped + relationWindowSize + 1 - rows.length);
  rows.push(...found.rows.slice(skipped).map(({ id, title, key }) => (key ? { id, title, key } : { id, title })));
  return window(rows.length > relationWindowSize);
}
