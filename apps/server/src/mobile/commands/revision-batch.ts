import type { MobileCommandRevisionBatchItem, MobileCommandTarget } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { requireLifecyclePage } from "../../sidebar-actions.js";
import type { createRevisions } from "./revisions.js";

/**
 * The signed bases of one page or row, as `GET /commands/revisions?id=…[&field=…]` returns them, with the role each
 * selector demands. The single and batched routes both call this inside their transaction, after `recheckMobileAccess`.
 */
export function pageRevision(
  tx: DbLike,
  userId: string,
  revisions: ReturnType<typeof createRevisions>,
  { id, field }: MobileCommandRevisionBatchItem,
): MobileCommandTarget {
  if (field === "lifecycle") requireLifecyclePage(tx, userId, id);
  else if (field === "location") revisions.currentPage(tx, id, "full");
  else if (field === "cover" || field === "icon") revisions.currentPage(tx, id, "viewer");
  else revisions.currentPage(tx, id, "editor");
  return field ? revisions.frameSnapshot(tx, id, [field]) : revisions.snapshot(tx, id);
}

/**
 * Counts batch items per account over a sliding minute. Answers 0 when the items fit, or the seconds to wait.
 * A refused batch uses nothing, so a client that waits as told gets through.
 */
export function revisionItemBudget(perMinute: number) {
  const spent = new Map<string, { at: number; items: number }[]>();
  return (key: string, items: number, now = Date.now()) => {
    const recent = (spent.get(key) ?? []).filter(({ at }) => now - at < 60_000);
    let used = recent.reduce((sum, entry) => sum + entry.items, 0);
    if (used + items > perMinute) {
      spent.set(key, recent);
      // Wait until enough older items leave the window.
      let wait = 60_000;
      for (const entry of recent) {
        used -= entry.items;
        if (used + items <= perMinute) {
          wait = entry.at + 60_000 - now;
          break;
        }
      }
      return Math.max(1, Math.ceil(wait / 1000));
    }
    recent.push({ at: now, items });
    spent.set(key, recent);
    if (spent.size > 1000) for (const [k, entries] of spent) if (now - entries[entries.length - 1]!.at >= 60_000) spent.delete(k);
    return 0;
  };
}
