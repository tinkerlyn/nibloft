import type { TimerTracker } from "../../../reuse/timer";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage";
import type { CommandContext } from "../../../sync/types";

export type TrackerList = { trackers: TimerTracker[]; databases: { id: string; title: string }[] };
export type TrackerHistory = {
  today: number;
  week: number;
  entries: { id: string; title: string; createdAt: string; start: string | null; end: string | null; minutes: number | null; canDelete: boolean }[];
};
type Cache = { session: string; generation: string; fetched_at: number; data: string };
export const trackingCacheTable = "timer_tracking_cache";
export const listKey = "trackers";
export const historyKey = (id: string) => "history:" + id;

export function* readTrackingCache<T>(tx: ReadTransaction, context: CommandContext, key: string): Task<{ fetchedAt: number; value: T } | undefined> {
  const [row] = yield* tx.all<Cache>("SELECT session, generation, fetched_at, data FROM timer_tracking_cache WHERE key = ?", [key]);
  if (row && row.session === context.session && row.generation === context.generation) {
    return { fetchedAt: row.fetched_at, value: JSON.parse(row.data) as T };
  }
}

export function* writeTrackingCache(tx: WriteTransaction, context: CommandContext, key: string, value: unknown, now: number): Task<void> {
  yield* tx.run({ table: trackingCacheTable, key }, "INSERT OR REPLACE INTO timer_tracking_cache VALUES (?, ?, ?, ?, ?)", [
    key,
    context.session,
    context.generation,
    now,
    JSON.stringify(value),
  ]);
  if (key === listKey) {
    const visible = (value as TrackerList).trackers.filter(({ databaseId }) => (value as TrackerList).databases.some(({ id }) => id === databaseId));
    yield* tx.run(
      { table: trackingCacheTable },
      `DELETE FROM timer_tracking_cache
        WHERE (key LIKE 'history:%' OR key LIKE 'columns:%') AND substr(key, 9) NOT IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(visible.map(({ id }) => id))],
    );
  }
}

export function* clearTrackingCache(tx: WriteTransaction): Task<void> {
  yield* tx.run({ table: trackingCacheTable }, "DELETE FROM timer_tracking_cache");
}
