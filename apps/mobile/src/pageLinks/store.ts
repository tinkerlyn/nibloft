import type { PageLinkEntry, WebLink } from "../reuse/pageLinks";
import type { ReadTransaction, Task, WriteTransaction } from "../storage/transaction";
import type { Migration } from "../storage/migrations";

/**
 * What the server last said a page has under "Links" and which pages have it there, for reading without a connection. It is
 * no part of the copy of a database: it is read when a page is opened, and kept with the time of the answer. A list goes
 * with the last copy here of its page, with any list that names a page that goes, and with the account's grants. `changed`
 * counts the changes of this iPad that the server took: an answer that was asked for before one of them is older than it.
 */
export const pageLinkListsMigration: Migration = {
  owner: "Discovery",
  id: 802,
  statements: [
    "CREATE TABLE page_link_lists (page_id TEXT PRIMARY KEY, addresses TEXT NOT NULL, links TEXT NOT NULL, linked_from TEXT NOT NULL, read_at INTEGER NOT NULL, changed INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID",
  ],
};

export const pageLinksTable = "page_link_lists";

export type LinkLists = { web: WebLink[]; links: PageLinkEntry[]; linkedFrom: PageLinkEntry[] };
export type KeptLinks = LinkLists & { readAt: number; changed: number };

/** What an account can open: its catalog lists the page, or a copy of a database has the item. */
const readable = (id: string) =>
  `(EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || ${id}) OR EXISTS (SELECT 1 FROM database_frames WHERE kind = 'row' AND subject = ${id}))`;

/** Migration tests write and purge replicas of before this table. */
function* hasLists(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'page_link_lists'")).length > 0;
}

export function* pageReadable(tx: ReadTransaction, pageId: string): Task<boolean> {
  return (yield* tx.all(`SELECT 1 WHERE ${readable("?1")}`, [pageId])).length > 0;
}

export function* readKeptLinks(tx: ReadTransaction, pageId: string): Task<KeptLinks | undefined> {
  const [row] = yield* tx.all<{ web: string; links: string; linkedFrom: string; readAt: number; changed: number }>(
    "SELECT addresses AS web, links, linked_from AS linkedFrom, read_at AS readAt, changed FROM page_link_lists WHERE page_id = ?",
    [pageId],
  );
  return row && { web: JSON.parse(row.web), links: JSON.parse(row.links), linkedFrom: JSON.parse(row.linkedFrom), readAt: row.readAt, changed: row.changed };
}

export function* keepLinks(tx: WriteTransaction, pageId: string, { web, links, linkedFrom }: LinkLists, readAt: number, changed: number): Task<void> {
  yield* tx.run(
    { table: pageLinksTable, key: pageId },
    `INSERT INTO page_link_lists (page_id, addresses, links, linked_from, read_at, changed) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET addresses = excluded.addresses, links = excluded.links, linked_from = excluded.linked_from,
       read_at = excluded.read_at, changed = excluded.changed`,
    [pageId, JSON.stringify(web), JSON.stringify(links), JSON.stringify(linkedFrom), readAt, changed],
  );
}

/** Every list, or those of a page and those that name it. */
export function* forgetPageLinks(tx: WriteTransaction, pageId?: string): Task<void> {
  if (!(yield* hasLists(tx))) return;
  if (pageId === undefined) {
    yield* tx.run({ table: pageLinksTable }, "DELETE FROM page_link_lists");
    return;
  }
  const named = (column: string) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value ->> '$.id' = ?1)`;
  yield* tx.run({ table: pageLinksTable }, `DELETE FROM page_link_lists WHERE page_id = ?1 OR ${named("links")} OR ${named("linked_from")}`, [pageId]);
}

/** After copies of databases have changed or gone: the items that none of them has any more. */
export function* forgetUnreadablePageLinks(tx: WriteTransaction): Task<void> {
  if (!(yield* hasLists(tx))) return;
  yield* tx.run({ table: pageLinksTable }, `DELETE FROM page_link_lists WHERE NOT ${readable("page_id")}`);
}
