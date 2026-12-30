import type { DatabaseProperty, DatabaseRow } from "../../reuse/database";
import { itemMarkOf, type ItemMark } from "../../reuse/links";
import { fold } from "../../search/text";
import type { ReadTransaction, Task } from "../../storage";
import { findRowKeys } from "./keyLookup";
import { overlayRow, rowCommands } from "./overlay";
import { frameBodies, frameKey, projectionState } from "./replica";
import { selectionKey } from "./selection";
import type { RowFrame } from "./types";

/**
 * What this iPad knows of the rows that texts link to, and the rows "@" and a typed key offer. All of it is read from the
 * copies of databases here, which hold what the server found readable for this account, so it needs no connection and can
 * name nothing the account may not read.
 */
export type LinkedItem = {
  title: string;
  databaseId: string;
  /** What its database is called, where that is known. */
  database?: string;
  icon: string | null;
  pageType: DatabaseRow["pageType"];
  /** Its key and status, for a row with a key. */
  item?: ItemMark;
};
export type FoundItem = LinkedItem & { id: string };

/** Copies that this sign-in may read now: the condition of `readableProjection`, for all of them at once. */
const readableCopies = `database_selections s JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL AND c.session = s.session
  AND c.watermark->>'incarnation' = s.generation AND s.state IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)`;

/** The rows and databases that are being moved to the trash here. */
function* trashedHere(tx: ReadTransaction): Task<Set<string>> {
  const rows = yield* tx.all<{ id: string }>(
    `SELECT json_extract(command, '$.payload.id') AS id FROM sync_outbox
     WHERE json_extract(command, '$.type') = 'page.trash' AND state IN ('queued', 'sent')`,
  );
  return new Set(rows.map(({ id }) => id));
}

/**
 * Those of these pages that are rows of databases kept here, with the changes made on this iPad. Undefined while nothing
 * here may be shown: the account's access is being read anew, or its copy recovered.
 */
export function* readLinkedItems(tx: ReadTransaction, ids: readonly string[], account: string): Task<Map<string, LinkedItem> | undefined> {
  if (!(yield* tx.all("SELECT 1 FROM sync_catalog WHERE singleton = 1 AND reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)")).length) return;
  const items = new Map<string, LinkedItem>();
  if (!ids.length) return items;
  const wanted = JSON.stringify(ids);
  // The newest copy of a row comes last, so that it is the one that counts.
  const held = yield* tx.all<{ id: string; copy: string }>(
    `SELECT j.value AS id, s.key AS copy
     FROM json_each(?) j CROSS JOIN ${readableCopies}
     CROSS JOIN database_frames f ON f.selection = s.key AND f.kind = 'row' AND f.subject = j.value
     WHERE EXISTS (SELECT 1 FROM sync_frames d WHERE d.key IN ('page:' || f.source, 'page:' || f.subject))
     ORDER BY CAST(s.state->>'$.watermark.seq' AS INTEGER), s.owner_page IS NULL AND s.row_scope IS NULL, s.registration`,
    [wanted],
  );
  const copyOf = new Map(held.map(({ id, copy }) => [id, copy]));
  // Rows made here that the server hasn't sent back yet.
  for (const { id, databaseId } of yield* tx.all<{ id: string; databaseId: string }>(
    `SELECT json_extract(command, '$.payload.id') AS id, json_extract(command, '$.payload.databaseId') AS databaseId FROM sync_outbox
     WHERE json_extract(command, '$.type') = 'row.create' AND json_extract(command, '$.payload.id') IN (SELECT value FROM json_each(?))`,
    [wanted],
  )) {
    const copy = selectionKey({ databaseId });
    if (!copyOf.has(id) && (yield* tx.all(`SELECT 1 FROM ${readableCopies} AND s.key = ?`, [copy])).length) copyOf.set(id, copy);
  }
  if (!copyOf.size) return items;
  const trashed = yield* trashedHere(tx);
  for (const copy of new Set(copyOf.values())) {
    const state = yield* projectionState(tx, copy);
    const [schema] = yield* frameBodies(tx, copy, ["schema"]);
    if (!state || schema?.type !== "schema" || trashed.has(schema.databaseId)) continue;
    const { databaseId, properties } = schema;
    const here = [...copyOf].flatMap(([id, key]) => (key === copy && !trashed.has(id) ? [id] : []));
    const frames = new Map(
      (yield* frameBodies(tx, copy, here.map((id) => frameKey("row", id)))).flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])),
    );
    const changes = new Map((yield* rowCommands(tx, databaseId, state, here)).map(({ target, entries }) => [target, entries]));
    const [catalog] = yield* tx.all<{ title: string | null }>("SELECT frame->>'title' AS title FROM sync_frames WHERE key = ?", ["page:" + databaseId]);
    const database = catalog?.title ?? schema.database?.title;
    for (const id of here) {
      const row = overlayRow(properties, frames.get(id), changes.get(id) ?? [], account)?.row;
      if (row) items.set(id, linkedItem(properties, row, databaseId, database));
    }
  }
  return items;
}

function linkedItem(properties: DatabaseProperty[], row: RowFrame["row"], databaseId: string, database: string | undefined): LinkedItem {
  const item = itemMarkOf(properties, row);
  return { title: row.title, databaseId, ...(database && { database }), icon: row.icon, pageType: row.pageType, ...(item && { item }) };
}

/** A row by its title, as the "@" list looks through all of them. */
export type RowName = { id: string; title: string };

/** The titles of all rows of the databases kept here. Read once for an "@", and looked through for each letter after it. */
export function* readRowNames(tx: ReadTransaction, account: string): Task<RowName[]> {
  const rows = yield* tx.all<{ id: string; databaseId: string; title: string | null }>(
    `SELECT f.subject AS id, s.database_id AS databaseId, f.body->>'$.row.title' AS title
     FROM ${readableCopies} AND s.owner_page IS NULL AND s.row_scope IS NULL
     CROSS JOIN database_frames f ON f.selection = s.key AND f.kind = 'row'
     WHERE EXISTS (SELECT 1 FROM sync_frames d WHERE d.key = 'page:' || s.database_id)`,
  );
  const trashed = yield* trashedHere(tx);
  const names = new Map(rows.flatMap(({ id, databaseId, title }) => (trashed.has(id) || trashed.has(databaseId) ? [] : [[id, title ?? ""] as const])));
  const written = yield* tx.all<{ id: string }>(
    `SELECT DISTINCT json_extract(command, '$.payload.id') AS id FROM sync_outbox
     WHERE json_extract(command, '$.type') IN ('row.create', 'row.setCells') AND (state IN ('queued', 'sent') OR receipt_visible = 1)`,
  );
  for (const [id, { title }] of (yield* readLinkedItems(tx, written.map(({ id }) => id), account)) ?? []) names.set(id, title);
  return [...names].map(([id, title]) => ({ id, title }));
}

/** The rows a key names here, the one that has it now before one that had it, then `longer` whose key begins with it. */
export function* findKeyedItems(tx: ReadTransaction, text: string, account: string, longer = 0): Task<FoundItem[]> {
  const ids = (yield* findRowKeys(tx, text, account, { longer })).map(({ row }) => row.id);
  return withItems(ids, (yield* readLinkedItems(tx, ids, account)) ?? new Map());
}

/** In the order of `ids`, without those that are not here. */
export const withItems = (ids: readonly string[], items: ReadonlyMap<string, LinkedItem>): FoundItem[] =>
  ids.flatMap((id) => {
    const item = items.get(id);
    return item ? [{ id, ...item }] : [];
  });

const words = (text: string) => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The rows whose title has a word that begins with each word typed, as on the web: a title that is exactly what was typed
 * first, then those that begin with it, then the shorter ones.
 */
export function rowsNamed(names: readonly RowName[], text: string, limit: number): string[] {
  const typed = fold(text.trim());
  const wanted = words(text);
  if (!wanted.length) return [];
  const found: { id: string; rank: number; length: number; title: string }[] = [];
  for (const { id, title } of names) {
    const folded = fold(title.trim());
    if (!wanted.every((word) => folded.includes(word))) continue;
    const own = words(folded);
    if (!wanted.every((word) => own.some((part) => part.startsWith(word)))) continue;
    found.push({ id, rank: folded === typed ? 0 : folded.startsWith(typed) ? 1 : 2, length: folded.length, title: folded });
  }
  found.sort((a, b) => a.rank - b.rank || a.length - b.length || (a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1));
  return found.slice(0, limit).map(({ id }) => id);
}
