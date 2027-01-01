import type { MobileCommandRevisionBatchItem, MobileCommandTarget } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { requireLifecycleToTrash } from "../../sidebar-actions.js";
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
  trashedLinks = false,
): MobileCommandTarget {
  if (field === "lifecycle") requireLifecycleToTrash(tx, userId, id);
  else if (field === "location") revisions.currentPage(tx, id, "full");
  else if (field === "cover" || field === "icon") revisions.currentPage(tx, id, "viewer");
  else revisions.currentPage(tx, id, "editor");
  return field ? revisions.frameSnapshot(tx, id, [field]) : revisions.snapshot(tx, id, undefined, trashedLinks);
}

/**
 * One batch result: the target, or the error the single request would have sent back for this selector. Errors a
 * single request could not answer per selector (credentials, throttling, extra data, server errors) fail the batch.
 */
export function batchResult(read: () => MobileCommandTarget) {
  try {
    return { target: read() };
  } catch (error) {
    if (
      error instanceof HttpError &&
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      error.statusCode !== 401 &&
      error.statusCode !== 429 &&
      !error.data
    ) {
      return { status: error.statusCode, error: error.code, message: error.message };
    }
    throw error;
  }
}

/**
 * Counts answered batch items per device session over a sliding minute, like the session's request budget.
 * `wait` answers 0 when the items fit, or the seconds to wait, and counts nothing. `charge` counts a batch once it
 * was answered: a batch refused as too large, failed, or sent by an ended session adds nothing here, though it still
 * counts as one request against the session's request budget. The store keeps one entry per answered batch of the
 * last minute for each session (at most the per-minute limit, since a batch holds at least one item), and forgets
 * sessions quiet for a minute once it holds more than 1,000.
 */
export function revisionItemBudget(perMinute: number) {
  const spent = new Map<string, { at: number; items: number }[]>();
  const recent = (key: string, now: number) => {
    const entries = (spent.get(key) ?? []).filter(({ at }) => now - at < 60_000);
    if (entries.length) spent.set(key, entries);
    else spent.delete(key);
    return entries;
  };
  return {
    wait(key: string, items: number, now = Date.now()) {
      const entries = recent(key, now);
      let used = entries.reduce((sum, entry) => sum + entry.items, 0);
      if (used + items <= perMinute) return 0;
      // Wait until enough older items leave the window.
      let wait = 60_000;
      for (const entry of entries) {
        used -= entry.items;
        if (used + items <= perMinute) {
          wait = entry.at + 60_000 - now;
          break;
        }
      }
      return Math.max(1, Math.ceil(wait / 1000));
    },
    charge(key: string, items: number, now = Date.now()) {
      spent.set(key, [...recent(key, now), { at: now, items }]);
      if (spent.size > 1000) for (const [k, entries] of spent) if (now - entries[entries.length - 1]!.at >= 60_000) spent.delete(k);
    },
  };
}
