import { atLeast, type PageRole } from "../../reuse/sharing";
import type { PropertiesView } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { mayWriteRow } from "./rights";
import type { DatabaseSchema, RowFrame, RowProperties } from "./types";

// The web field belongs to an individual page. Mobile has no command for a
// database-wide default, so keep this choice in the device's account replica.
export function* readRowProperties(tx: ReadTransaction, schema: DatabaseSchema, rowId: string, row: Pick<RowFrame, "row"> | undefined): Task<RowProperties | undefined> {
  // A directly shared row may be the only catalog frame. A newly queued row
  // may only have its database. Locks protect content, not presentation.
  const [page] = yield* tx.all<{ workspaceId: string; role: PageRole | null; view: PropertiesView | null }>(
    `SELECT frame ->> 'workspaceId' AS workspaceId, CASE WHEN key = ? THEN frame ->> 'role' END AS role, p.view
     FROM sync_frames LEFT JOIN database_row_properties p
       ON p.workspace_id = frame ->> 'workspaceId' AND p.database_id = ?
     WHERE key IN (?, ?) ORDER BY key = ? DESC LIMIT 1`,
    ["page:" + rowId, schema.databaseId, "page:" + schema.databaseId, "page:" + rowId, "page:" + rowId],
  );
  if (!page?.workspaceId) return;
  return { workspaceId: page.workspaceId, view: page.view ?? "all", canChange: (!page.role || atLeast(page.role, "editor")) && mayWriteRow(schema, row, !row) };
}
