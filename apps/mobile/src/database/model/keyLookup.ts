import { parseItemKey, rowKeyText } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { changedRows } from "./filterRows";
import { frameBodies, frameKey, projectionState } from "./replica";
import type { RowFrame } from "./types";

/** Looked at among the rows whose key only begins with what was typed, as on the server. */
const longerLookedAt = 60;

export type RowKeyMatch = {
  databaseId: string;
  row: RowFrame["row"];
  /** The key that was found, as it is written, and what the row shows in that column today. */
  key: string;
  shown: string;
  /** Whether the key found is the one the row has now. */
  current: boolean;
};

type Found = { prefix: string; number: number; former: number; copy: number; databaseId: string; rowId: string };

/** Copies that this sign-in may read now: the condition of `readableProjection`, for all of them at once. */
const readableCopies = `database_selections s JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL AND c.session = s.session
  AND c.watermark->>'incarnation' = s.generation AND s.state IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)`;

/**
 * The rows that a text names by their key, as `findByKey` finds them on the server: those with this very key first, the
 * present one before one they had before, then at most `longer` whose key begins with it (WEB-1 finds WEB-10), by number.
 * A row that several copies hold is what the newest of them says. Rows that are being deleted here aren't found.
 */
export function* findRowKeys(tx: ReadTransaction, text: string, account: string, { longer = 0, databaseId }: { longer?: number; databaseId?: string } = {}): Task<RowKeyMatch[]> {
  const typed = parseItemKey(text);
  const number = Number(typed?.number);
  if (!typed || !Number.isSafeInteger(number)) return [];
  // WEB-1 begins 1, 10 to 19, 100 to 199: ranges of the primary key, so that no other row is read.
  const ranges = [[number, number]];
  if (longer > 0) for (let ten = 10; (number + 1) * ten <= Number.MAX_SAFE_INTEGER; ten *= 10) ranges.push([number * ten, (number + 1) * ten - 1]);
  const look = (among: number[][], limit: number) =>
    tx.all<Found>(
      `SELECT k.prefix, k.number, k.former, k.selection AS copy, s.database_id AS databaseId, k.row_id AS rowId
       FROM json_each(?) r CROSS JOIN database_row_keys k ON k.prefix = ? AND k.number BETWEEN r.value->>0 AND r.value->>1
       JOIN ${readableCopies} AND s.registration = k.selection
       WHERE ? IS NULL OR s.database_id = ? LIMIT ?`,
      [JSON.stringify(among), typed.prefix, databaseId ?? null, databaseId ?? null, limit],
    );
  const exact = (yield* look(ranges.slice(0, 1), -1)).sort((a, b) => a.former - b.former || (a.databaseId < b.databaseId ? -1 : 1));
  const further = longer > 0 ? (yield* look(ranges.slice(1), longerLookedAt)).sort((a, b) => a.number - b.number || a.former - b.former) : [];
  if (!exact.length && !further.length) return [];

  const newest = new Map<string, number>();
  for (const { rowId, copy } of yield* tx.all<{ rowId: string; copy: number }>(
    `SELECT f.subject AS rowId, s.registration AS copy
     FROM (SELECT DISTINCT value->>0 AS databaseId, value->>1 AS rowId FROM json_each(?)) w
     CROSS JOIN database_frames f ON f.source = w.databaseId AND f.kind = 'row' AND f.subject = w.rowId
     JOIN ${readableCopies} AND s.key = f.selection
     ORDER BY CAST(s.state->>'$.watermark.seq' AS INTEGER), s.owner_page IS NULL AND s.row_scope IS NULL, s.registration`,
    [JSON.stringify([...exact, ...further].map((found) => [found.databaseId, found.rowId]))],
  ))
    newest.set(rowId, copy);
  const trashed = new Set(
    (yield* tx.all<{ id: string }>(
      `SELECT json_extract(command, '$.payload.id') AS id FROM sync_outbox
       WHERE json_extract(command, '$.type') = 'page.trash' AND state IN ('queued', 'sent')`,
    )).map(({ id }) => id),
  );
  const chosen = new Map<string, Found>();
  let added = 0;
  for (const found of [...exact, ...further]) {
    if (chosen.has(found.rowId) || newest.get(found.rowId) !== found.copy || trashed.has(found.rowId) || trashed.has(found.databaseId)) continue;
    if (found.number !== number && ++added > longer) break;
    chosen.set(found.rowId, found);
  }

  const matches = new Map<string, RowKeyMatch>();
  for (const copy of new Set([...chosen.values()].map((found) => found.copy))) {
    const [selection] = yield* tx.all<{ key: string }>("SELECT key FROM database_selections WHERE registration = ?", [copy]);
    const state = yield* projectionState(tx, selection!.key);
    const here = [...chosen.values()].filter((found) => found.copy === copy);
    const [schema] = yield* frameBodies(tx, selection!.key, ["schema"]);
    if (!state || schema?.type !== "schema") continue;
    const ids = here.map(({ rowId }) => rowId);
    const changed = yield* changedRows(tx, state, schema.properties, schema.databaseId, account, ids);
    const frames = yield* frameBodies(
      tx,
      selection!.key,
      ids.map((id) => frameKey("row", id)),
    );
    const columns = schema.properties.filter(({ type }) => type === "unique_id");
    for (const frame of frames) {
      if (frame.type !== "row") continue;
      const { row } = frame;
      const { prefix, number, former } = here.find(({ rowId }) => rowId === row.id)!;
      const key = `${prefix}-${number}`;
      const texts = columns.map(({ id, config }) => rowKeyText(config, row.values[id], row.keys?.[id])).filter(Boolean);
      const shown = (!former && texts.find((text) => text.toUpperCase() === key)) || texts[0] || key;
      matches.set(row.id, { databaseId: schema.databaseId, row: changed.get(row.id)?.row ?? row, key, shown, current: !former });
    }
  }
  return [...chosen.keys()].flatMap((id) => matches.get(id) ?? []);
}
