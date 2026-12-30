import { readableRows } from "../../downloads/store";
import type { ReadTransaction, Task } from "../../storage";
import type { PageFrame } from "../../sync/types";

/**
 * What this account may do with a page. `role`: its role there. `document`: the page is a Document. `writable`: it may
 * be edited, and is not locked. `listed`: the catalog has a frame of the page itself; without one it is a database row
 * that is read through its database, with the database's role (a row shared with a role of its own has a frame).
 */
export type PageAccess = { role?: PageRole; document: boolean; writable: boolean; listed: boolean };

type PageRole = PageFrame["role"];
const role = (frame: string) => `${frame}->>'role' IN ('full','editor')`;

/** The page's access as this transaction sees it, or undefined for a page that this account can't read here. */
export function* readPageAccess(tx: ReadTransaction, pageId: string): Task<PageAccess | undefined> {
  type Found = { role: PageRole | null; document: number; writable: number };
  const [page] = yield* tx.all<Found>(
    `SELECT frame->>'role' AS role, frame->>'kind' <> 'database' AND coalesce(frame->>'pageType','document') = 'document' AS document,
       ${role("frame")} AND coalesce(frame->>'locked',0) = 0 AS writable
     FROM sync_frames WHERE key = 'page:' || ?`,
    [pageId],
  );
  const [found] = page
    ? [page]
    : yield* tx.all<Found>(
        `SELECT db.frame->>'role' AS role, coalesce(r.body->>'$.row.pageType','document') = 'document' AS document,
           ${role("db.frame")} AND coalesce(r.body->>'$.row.locked',0) = 0 AS writable
         ${readableRows} AND r.subject = ? LIMIT 1`,
        [pageId],
      );
  return found && { role: found.role ?? undefined, document: !!found.document, writable: !!found.writable, listed: !!page };
}
