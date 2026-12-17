import { writableParent } from "../file/create";
import type { ReadTransaction, Task } from "../storage";
import type { PageFrame, SpaceFrame } from "../sync/types";

type Placement = { workspaceId: string; parentId?: string | null };

/** Walk queued ancestors until we reach an actual catalog grant. */
export function* canCreatePage(tx: ReadTransaction, placement: Placement, database = false): Task<boolean> {
  const visited = new Set<string>();
  const { workspaceId } = placement;
  let parentId = placement.parentId;
  while (parentId) {
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    const [frame] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + parentId]);
    if (frame) {
      const page = JSON.parse(frame.frame) as PageFrame;
      return page.workspaceId === workspaceId && writableParent(page) && (page.kind === "database") === database;
    }
    if (database) return false;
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
