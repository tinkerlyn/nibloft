import type { WatchInfo } from "../../reuse/notices";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";
import type { Migration } from "../../storage/migrations";
import { forgetUnreadableViews, forgetViews } from "./views/store";

/**
 * Whether this account watches a page or item, why, and who else does, as the server last said it, for the bell without a
 * connection. `info` is null where only the answer to a change made here has come: `watching` is known then, and nothing else. `changed` counts those answers: a list that was
 * asked for before one of them is older than it. A row goes with the last copy here of its page or item, and with the account's grants.
 */
export const pageWatchingMigration: Migration = {
  owner: "Personal",
  id: 1201,
  statements: ["CREATE TABLE page_watching (page_id TEXT PRIMARY KEY, watching INTEGER NOT NULL, info TEXT, changed INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID"],
};

export const watchingTable = "page_watching";
/** What an account can open: its catalog lists the page, or a copy of a database has the item. */
const readable = (id: string) =>
  `(EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || ${id}) OR EXISTS (SELECT 1 FROM database_frames WHERE kind = 'row' AND subject = ${id}))`;

/** Migration tests write and purge replicas of before this table. */
function* hasWatching(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'page_watching'")).length > 0;
}

export type KeptWatching = { watching?: boolean; info: WatchInfo | null; changed: number };

/** Undefined: this account can't open the page any more, as far as this iPad knows. */
export function* readWatching(tx: ReadTransaction, pageId: string): Task<KeptWatching | undefined> {
  if (!(yield* tx.all(`SELECT 1 WHERE ${readable("?1")}`, [pageId])).length) return;
  const [row] = yield* tx.all<{ watching: number; info: string | null; changed: number }>("SELECT watching, info, changed FROM page_watching WHERE page_id = ?", [pageId]);
  return { watching: row && row.watching === 1, info: row?.info ? (JSON.parse(row.info) as WatchInfo) : null, changed: row?.changed ?? 0 };
}

export function* keepWatching(tx: WriteTransaction, pageId: string, info: WatchInfo): Task<void> {
  yield* tx.run(
    { table: watchingTable, key: pageId },
    `INSERT INTO page_watching (page_id, watching, info) VALUES (?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET watching = excluded.watching, info = excluded.info`,
    [pageId, Number(info.watching), JSON.stringify(info)],
  );
}

/** The server has a change made here. Somebody who stopped is told so, whatever they watched it for. */
export function* receiveWatching(tx: WriteTransaction, pageId: string, watching: boolean): Task<void> {
  if (!(yield* tx.all(`SELECT 1 WHERE ${readable("?1")}`, [pageId])).length) return;
  yield* tx.run(
    { table: watchingTable, key: pageId },
    `INSERT INTO page_watching (page_id, watching, changed) VALUES (?, ?, 1)
     ON CONFLICT(page_id) DO UPDATE SET watching = excluded.watching, changed = changed + 1, info = json_set(info, '$.reason', 'manual')`,
    [pageId, Number(watching)],
  );
}

/** Who watches a page and which views this account watches: of all of them, or as far as a page or database is named. */
export function* forgetWatching(tx: WriteTransaction, pageId?: string): Task<void> {
  yield* forgetViews(tx, pageId);
  if (!(yield* hasWatching(tx))) return;
  if (pageId === undefined) yield* tx.run({ table: watchingTable }, "DELETE FROM page_watching");
  else yield* tx.run({ table: watchingTable, key: pageId }, "DELETE FROM page_watching WHERE page_id = ?", [pageId]);
}

/** After copies of databases have changed or gone: the items that none of them has any more. */
export function* forgetUnreadableWatching(tx: WriteTransaction): Task<void> {
  yield* forgetUnreadableViews(tx);
  if (!(yield* hasWatching(tx))) return;
  yield* tx.run({ table: watchingTable }, `DELETE FROM page_watching WHERE NOT ${readable("page_id")}`);
}
