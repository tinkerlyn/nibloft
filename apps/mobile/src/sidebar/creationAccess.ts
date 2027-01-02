import { writableParent } from "../file/create";
import { readCopyRights, type NewRow } from "../policy/copies";
import type { ReadTransaction, Task } from "../storage";
import type { PageFrame, SpaceFrame } from "../sync/types";

type Placement = { workspaceId: string; parentId?: string | null };

/** Walk queued ancestors until we reach an actual catalog grant. `row`: what a new row of a database says, whose place its copy can allow. */
export function* canCreatePage(tx: ReadTransaction, placement: Placement, row?: Omit<NewRow, "databaseId">): Task<boolean> {
  const visited = new Set<string>();
  const { workspaceId } = placement;
  let parentId = placement.parentId;
  while (parentId) {
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    const [frame] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + parentId]);
    if (frame) {
      const page = JSON.parse(frame.frame) as PageFrame;
      if (page.workspaceId !== workspaceId || (page.kind === "database") !== !!row) return false;
      return writableParent(page) || (!!row && (yield* readCopyRights(tx, [])).makes({ ...row, databaseId: parentId }) === true);
    }
    if (row) return false;
    const [parent] = yield* tx.all<Placement & { pageType: string | null }>(
      `SELECT command->>'$.payload.workspaceId' AS workspaceId, command->>'$.payload.parentId' AS parentId,
              command->>'$.payload.pageType' AS pageType
       FROM sync_outbox o JOIN sync_catalog c ON c.session = o.session AND c.watermark->>'incarnation' = o.generation
       WHERE c.reset IS NULL AND o.state IN ('queued','sent','applied') AND o.command->>'type' = 'page.create'
         AND o.command->>'$.payload.id' = ?`, [parentId],
    );
    if (!parent || parent.workspaceId !== workspaceId || (parent.pageType && parent.pageType !== "document")) return false;
    parentId = parent.parentId;
  }
  const [frame] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["space:" + workspaceId]);
  if (!frame) return false;
  const { role } = JSON.parse(frame.frame) as SpaceFrame;
  return role === "owner" || role === "editor";
}
