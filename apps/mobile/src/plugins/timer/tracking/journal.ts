import type { TimerTracker } from "../../../reuse/timer";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage";
import type { CommandContext, PageFrame } from "../../../sync/types";
import { listKey, readTrackingCache, type TrackerList } from "./cache";
import type { TimerCommand, TimerEffect } from "../core/wire";
import { isShortTimerLog, resolveLogCandidate, timerLogNeedsReview, type LogCandidate } from "./model";

export type TrackerAccess = { tracker?: TimerTracker; reason?: "timer_tracker_needs_refresh" | "target_deleted" | "no_permission" };

export function* readTrackerAccess(tx: ReadTransaction, context: CommandContext, id: string): Task<TrackerAccess> {
  const cache = yield* readTrackingCache<TrackerList>(tx, context, listKey);
  if (!cache) return { reason: "timer_tracker_needs_refresh" };
  const tracker = cache.value.trackers.find((tracker) => tracker.id === id);
  if (!tracker) return { reason: "target_deleted" };
  const [stored] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + tracker.databaseId]);
  const page = stored && (JSON.parse(stored.frame) as PageFrame);
  if (
    !page ||
    page.kind !== "database" ||
    (page.role !== "editor" && page.role !== "full") ||
    !cache.value.databases.some(({ id }) => id === tracker.databaseId)
  )
    return { tracker, reason: "no_permission" };
  return { tracker };
}

export const trackerRefreshChange = "tracker-list-needed";

type TimerLogEffect = NonNullable<TimerEffect["log"]>;
type TimerLog = Extract<TimerCommand, { type: "timer.log" }>;

export type ClaimTimerLog = (tx: WriteTransaction, log: LogCandidate, context: CommandContext, prerequisite?: string) => Task<string | undefined>;

export function canRetryTimerLog(reason: string | null) {
  return [
    "locked",
    "no_permission",
    "validation",
    "target_deleted",
    "target_trashed",
    "timer_unavailable",
    "timer_log_review",
    "timer_log_generation_changed",
  ].includes(reason ?? "");
}

/** Keep the observed clock data intact until the tracker determines the shape, limits and run key. */
export function* prepareTimerLog(tx: WriteTransaction, context: CommandContext, candidate: LogCandidate, effect: TimerLogEffect) {
  const { tracker, reason } = yield* readTrackerAccess(tx, context, candidate.state.trackerId);
  if (!tracker) return { kind: "unresolved", reason: "timer_tracker_needs_refresh" } as const;

  const input = resolveLogCandidate(candidate, tracker);
  if (!input) return { kind: "skip" } as const;
  if (isShortTimerLog(input, tracker)) return { kind: "short", runKey: input.runKey } as const;
  const review = timerLogNeedsReview(input, candidate.askBeforeSaving, tracker);
  const { candidate: _candidate, ...rest } = effect;
  return {
    kind: "ready",
    input,
    effect: { ...rest, trackerName: tracker.name, ...(review && { review: true }) },
    reason: reason ?? (review ? "timer_log_review" : null),
  } as const;
}

export function* reserveTimerRun(tx: WriteTransaction, generation: string, runKey: string, id: string, replaceOlder = true): Task<boolean> {
  const inserted = yield* tx.run(
    { table: "timer_log_claims" },
    `INSERT INTO timer_log_claims VALUES (?, ?, ?)
     ON CONFLICT(run_key) DO UPDATE SET generation = excluded.generation, command_id = excluded.command_id
     WHERE ? AND timer_log_claims.generation <> excluded.generation`,
    [generation, runKey, id, Number(replaceOlder)],
  );
  return !!inserted.changes;
}

export function* releaseTimerRun(tx: WriteTransaction, id: string): Task<void> {
  yield* tx.run({ table: "timer_log_claims" }, "DELETE FROM timer_log_claims WHERE command_id = ?", [id]);
}

/** A refused state write disqualifies its logs before a corrected boundary can race in. */
export function* holdLogsForFailedTimerWrites(tx: WriteTransaction, ids: string[], endedSession?: number): Task<void> {
  if (!ids.length) return;
  const held = yield* tx.all<{ id: string; sessionStart: number | null }>(
    `SELECT id, json_extract(effect, '$.timer.log.sessionStart') AS sessionStart
     FROM sync_outbox WHERE state IN ('queued', 'not_sent') AND wire_command IS NULL AND receipt IS NULL
       AND json_extract(command, '$.type') = 'timer.log' AND json_extract(effect, '$.timer.log.prerequisite') IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  for (const { id, sessionStart } of held) {
    yield* tx.run(
      { table: "sync_outbox" },
      `UPDATE sync_outbox SET state = 'not_sent', reason = 'dependency_failed',
         effect = json_set(effect, '$.timer.log.endedElsewhere', json(?)) WHERE id = ?`,
      [JSON.stringify(endedSession === sessionStart), id],
    );
    yield* releaseTimerRun(tx, id);
  }
}

/** Resolve local clock observations after a list refresh. A restore still requires explicit review. */
export function* requeueTrackerLogs(tx: WriteTransaction, context: CommandContext, beforeFetch: number): Task<{ queued: boolean; shortLog?: string }> {
  const held = yield* tx.all<{ id: string; sequence: number; generation: string; command: string; effect: string }>(
    `SELECT id, sequence, generation, command, effect FROM sync_outbox
     WHERE state = 'not_sent' AND wire_command IS NULL AND receipt IS NULL
       AND json_extract(effect, '$.timer.log.candidate') IS NOT NULL AND (
         (generation = ? AND reason IN ('timer_tracker_needs_refresh', 'target_deleted')) OR reason = 'timer_log_generation_changed'
       )
     ORDER BY sequence`,
    [context.generation],
  );
  let queued = false;
  let shortLog: string | undefined;
  for (const row of held) {
    const { timer } = JSON.parse(row.effect) as { timer: { log: TimerLogEffect } };
    const { candidate } = timer.log;
    if (!candidate) continue;
    const generationChanged = row.generation !== context.generation;
    const prepared = yield* prepareTimerLog(tx, context, candidate, timer.log);
    if (prepared.kind === "unresolved") {
      // Only a list requested after recording the observation can confirm that the tracker is gone.
      if (!generationChanged && row.sequence <= beforeFetch)
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET reason = 'target_deleted' WHERE id = ? AND reason <> 'target_deleted'", [row.id]);
      continue;
    }
    if (prepared.kind !== "ready" || !(yield* reserveTimerRun(tx, row.generation, prepared.input.runKey, row.id, !generationChanged))) {
      yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [row.id]);
      if (prepared.kind === "short") shortLog = prepared.runKey;
      continue;
    }

    const command: TimerLog = JSON.parse(row.command);
    command.payload.input = prepared.input;
    timer.log = prepared.effect;
    const reason = generationChanged ? "timer_log_generation_changed" : prepared.reason;
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = ?, effect = ?, state = ?, reason = ? WHERE id = ?", [
      JSON.stringify(command),
      JSON.stringify({ timer }),
      reason ? "not_sent" : "queued",
      reason,
      row.id,
    ]);
    queued ||= !reason;
  }
  return { queued, shortLog };
}
