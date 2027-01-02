import { mobileDatabaseRowOrder } from "../reuse/database";
import { projectSidebarTree } from "../sidebar/projection";
import type { Replica } from "../storage";
import { readCatalogState } from "../sync/catalog";
import { readSidebarSnapshot, type PageTree } from "../sync/view";
import type { DownloadFrame } from "./model";
import { isLocked, readableRows } from "./store";

export type SourceRow = DownloadFrame & { parentId: string; after: string | null };
export type LocalTree = { tree: PageTree; rows: SourceRow[] };
type Snapshot = LocalTree | "loading" | "locked" | "error";

// Only while Settings is mounted. Opening the normal sidebar also prepares
// covers and refreshes the account profile. Neither is needed for selection.
async function readLocalTree(replica: Replica): Promise<Snapshot> {
  const { catalogReady, tree } = await readSidebarSnapshot(replica);
  if (!catalogReady) return "locked";
  const rows = await replica.readSnapshot(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    if (!catalog || catalog.reset || (yield* isLocked(tx))) return;
    // A row needn't have a visit, a pin or even a sidebar frame yet. Use
    // exactly the queue's source grant. Never load cell values or page bodies.
    return yield* tx.all<Omit<SourceRow, "partial">>(
      `SELECT r.subject AS id, 'row' AS kind, s.database_id AS parentId, r.predecessor AS "after",
              db.frame->>'workspaceId' AS workspaceId, coalesce(r.body->>'$.row.title', '') AS title,
              r.body->>'$.row.pageType' AS pageType, 1 AS retentionOnly
       ${readableRows} ORDER BY s.database_id, r.subject`,
    );
  });
  if (!rows || replica.restoredFromBackup) return "locked";
  const databases = new Map<string, SourceRow[]>();
  for (const row of rows) {
    const group = databases.get(row.parentId) ?? [];
    group.push(row);
    databases.set(row.parentId, group);
  }
  const ordered = [...databases.values()].flatMap((group) => {
    try {
      return mobileDatabaseRowOrder(group, (row) => row.id);
    } catch {
      // A broken predecessor chain affects order only. Keep the stable ID order.
      return group;
    }
  });
  return { tree: projectSidebarTree(tree), rows: ordered };
}

export function settingsSource(replica: Replica, allowed: () => boolean) {
  let snapshot: Snapshot = "loading";
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      let active = true;
      let reading = false;
      let dirty = false;
      const update = async () => {
        snapshot = "loading";
        listener();
        if (reading) {
          dirty = true;
          return;
        }
        reading = true;
        do {
          dirty = false;
          const result = allowed() ? await readLocalTree(replica).catch(() => "error" as const) : "locked";
          // A grant can change between the two reads. Drop both results
          // immediately on invalidation, even while the queue is transferring.
          if (!active) return;
          if (!dirty) {
            snapshot = allowed() ? result : "locked";
            listener();
          }
        } while (dirty);
        reading = false;
      };
      const detach = replica.subscribe(({ changes }) => {
        if (
          changes.some(({ table }) => ["sync_frames", "sync_catalog", "sync_outbox", "sync_recovery", "database_frames", "database_selections"].includes(table))
        )
          void update();
      });
      void update();
      return () => {
        active = false;
        snapshot = "locked";
        detach();
      };
    },
  };
}
