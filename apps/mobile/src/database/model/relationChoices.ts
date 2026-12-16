import type { ReadTransaction, Task } from "../../storage";
import { rowCommands, rowCreates } from "./overlay";
import { frameBodies, frameKey, projectionState, readableProjection } from "./replica";
import { selectionKey } from "./selection";
import type { DatabaseSelection } from "./types";

export type RelationChoice = { id: string; title: string };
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
const scanSize = 128;

export function normalizeChoice(s: string) {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/** Look only at the target's readable root projection or this source's authorized dependency frames. */
export function* readRelationChoices(
  tx: ReadTransaction,
  selection: DatabaseSelection,
  propertyId: string,
  { text = "", offset = 0, ids, untitled = "" }: RelationQuery,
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
  const query = normalizeChoice(text.trim());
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
  let skipped = 0;
  let after = "";
  for (;;) {
    const page = yield* tx.all<RelationChoice>(
      `SELECT subject AS id, ${full ? "body->>'$.row.title'" : "body->>'$.label.title'"} AS title
       FROM database_frames WHERE selection = ? AND kind = ? AND source = ? AND subject > ?
       AND (? IS NULL OR subject IN (SELECT value FROM json_each(?))) ORDER BY subject LIMIT ?`,
      [full ? key : source.key, full ? "row" : "relatedRow", databaseId, after, ids === undefined ? null : "ids", JSON.stringify(ids ?? []), scanSize],
    );
    for (const row of page) {
      if (!requested && !normalizeChoice(row.title.trim() || untitled).includes(query)) continue;
      if (!requested && skipped++ < offset) continue;
      rows.push(row);
      if (!requested && rows.length > relationWindowSize) {
        return {
          databaseId,
          title: targetSchema?.type === "schema" ? targetSchema.database?.title : undefined,
          rows: rows.slice(0, relationWindowSize),
          more: true,
          canCreate,
          prerequisites,
        };
      }
    }
    if (page.length < scanSize) break;
    after = page.at(-1)!.id;
  }
  return { databaseId, title: targetSchema?.type === "schema" ? targetSchema.database?.title : undefined, rows, more: false, canCreate, prerequisites };
}
