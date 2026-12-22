import { holdEdit, visibleCommand } from "../../../policy/pending";
import { workspacePluginCheck } from "../../../policy/file-access";
import { mobileTimerLogReuseFieldsSchema, readTimerRunKey, timerLogNeedsReview, timerLogRangeInvalid, type TimerTracker } from "../../../reuse/timer";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../../storage";
import type { CommandContext, NotSent, PageFrame } from "../../../sync/types";
import { listKey, readTrackingCache, type TrackerList } from "./cache";
import type { TimerCommand, TimerEffect } from "../core/wire";
import { isShortTimerLog, resolveLogCandidate, type LogCandidate } from "./model";
import { timerDestinationGranted, type TrackedRun } from "./destination";

export type TrackerAccess = { tracker?: TimerTracker; reason?: "timer_tracker_needs_refresh" | "target_deleted" | "no_permission" | "plugins_off" };

function* readTrackerTarget(tx: ReadTransaction, context: CommandContext, id: string): Task<TrackerAccess> {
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

export function* readTrackerAccess(tx: ReadTransaction, replica: Replica, context: CommandContext, id: string): Task<TrackerAccess> {
  const { tracker, reason } = yield* readTrackerTarget(tx, context, id);
  if (!tracker) return { reason };
  const workspace = yield* trackingWorkspace(tx, tracker.databaseId);
  if (!workspace) return { reason: "no_permission" };
  const unavailable = yield* trackingWorkspaceError(tx, replica, context, workspace);
  return unavailable || reason ? { reason: unavailable ?? reason } : { tracker };
}

export function* trackingWorkspaceError(tx: ReadTransaction, replica: Replica, context: CommandContext, workspace: string) {
  const allowed = yield* workspacePluginCheck(tx, replica, context.session, "timer");
  if (!allowed(workspace)) return "plugins_off" as const;
}

export function* trackingWorkspace(tx: ReadTransaction, database: string) {
  const [page] = yield* tx.all<{ workspace: string }>(
    "SELECT frame->>'workspaceId' AS workspace FROM sync_frames WHERE key = ? AND frame->>'role' IN ('editor', 'full')",
    ["page:" + database],
  );
  return page?.workspace;
}

export const trackerRefreshChange = "tracker-list-needed";

export function* originalTimerGrant(tx: ReadTransaction, destination: TrackedRun["destination"], workspaceGrant?: boolean) {
  const rows = yield* tx.all<{ key: string; frame: string }>("SELECT key, frame FROM sync_frames WHERE key IN (?, ?)", [
    "page:" + destination.databaseId,
    "space:" + destination.workspaceId,
  ]);
  const frames = new Map(rows.map(({ key, frame }) => [key, JSON.parse(frame)]));
  return timerDestinationGranted(destination, workspaceGrant, frames.get("page:" + destination.databaseId), frames.get("space:" + destination.workspaceId));
}

export function* holdUnboundTimerLogs(tx: WriteTransaction) {
  const rows = yield* tx.all<{ id: string }>(`SELECT id FROM sync_outbox WHERE state <> 'applied' AND command->>'type' = 'timer.log'
    AND command->>'$.payload.input.destination' IS NULL AND coalesce(effect->>'$.timer.log.originUnverified', 0) = 0`);
  for (const { id } of rows) {
    yield* tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox
      SET effect = json_set(effect, '$.timer.log.originUnverified', json('true')) WHERE id = ?`, [id]);
    yield* holdEdit(tx, "command", id);
  }
}

type TimerLogEffect = NonNullable<TimerEffect["log"]>;
type TimerLog = Extract<TimerCommand, { type: "timer.log" }>;

export type ClaimTimerLog = (
  tx: WriteTransaction,
  log: LogCandidate,
  context: CommandContext,
  prerequisite?: string,
  promptSession?: number,
) => Task<string | undefined>;

export function timerLogIsExpired(reason: string | null) {
  return reason === "timer_log_expired" || reason === "expired" || reason === "delivery_unconfirmed_after_expiry";
}

export function savedTimerEntry(record: NotSent) {
  if (record.reason !== "timer_log_already_saved" || record.outcome?.outcome !== "applied") return;
  const fields = mobileTimerLogReuseFieldsSchema.safeParse(record.outcome.target.fields).data;
  if (fields) return { databaseId: fields.databaseId.value, rowId: fields.rowId.value, ...(fields.trashed && { trashed: true }) };
}

export function timerLogNeedsEditor(reason: string | null) {
  return [
    "timer_log_review",
    "timer_log_range",
    "timer_log_expired",
    "timer_log_generation_changed",
    "validation",
    "expired",
    "delivery_unconfirmed_after_expiry",
  ].includes(reason ?? "");
}

export function canRetryTimerLog(reason: string | null) {
  return ["locked", "no_permission", "target_deleted", "target_trashed", "timer_unavailable"].includes(reason ?? "") || timerLogNeedsEditor(reason);
}

export function hasTimerLogRun(command: TimerLog) {
  const { runKey, trackerId } = command.payload.input;
  return !!readTimerRunKey(runKey, trackerId);
}

/** Keep the observed clock data intact until the tracker determines the shape, limits and run key. */
export function* prepareTimerLog(tx: WriteTransaction, context: CommandContext, candidate: LogCandidate, effect: TimerLogEffect) {
  const { tracker, reason } = yield* readTrackerTarget(tx, context, candidate.state.trackerId);
  const { run } = candidate;
  if (!run && (!tracker || reason)) return { kind: "unresolved", reason: "timer_tracker_needs_refresh", databaseId: tracker?.databaseId } as const;
  const definition = run ? { ...run.rules, databaseId: run.destination.databaseId } : tracker!;

  const resolved = resolveLogCandidate(candidate, definition);
  if (!resolved) return { kind: "skip", databaseId: definition.databaseId } as const;
  const { durationMs: _duration, ...input } = resolved;
  if (isShortTimerLog(input, definition)) return { kind: "short", runKey: input.runKey, databaseId: definition.databaseId } as const;
  const maxChecked = candidate.checkedPromptSession === candidate.state.sessionStart || effect.promptSession === candidate.state.sessionStart;
  const review = effect.review || timerLogNeedsReview(resolved, candidate.askBeforeSaving, maxChecked ? undefined : definition);
  const { candidate: _candidate, ...rest } = effect;
  return {
    kind: "ready",
    input,
    effect: { ...rest, trackerName: tracker?.databaseId === definition.databaseId ? tracker?.name : undefined, ...(review && { review: true }) },
    reason: timerLogRangeInvalid(input) ? "timer_log_range" : review ? "timer_log_review" : null,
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
export function* resolveTimerPromptLogs(tx: WriteTransaction, generation: string, session: number, choice: "discard" | "keep" | "review"): Task<void> {
  const match = `generation = ? AND wire_command IS NULL AND receipt IS NULL AND json_extract(effect, '$.timer.log.promptSession') = ? AND ${visibleCommand}`;
  if (choice === "discard") {
    // Keep the run claim so another observation cannot resurrect the discarded entry.
    yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE " + match, [generation, session]);
    return;
  }
  yield* tx.run(
    { table: "sync_outbox" },
    `UPDATE sync_outbox SET effect = CASE WHEN ? THEN json_set(json_remove(effect, '$.timer.log.promptSession'), '$.timer.log.review', json('true'))
        ELSE json_remove(effect, '$.timer.log.promptSession') END,
      state = CASE WHEN ? AND state = 'queued' THEN 'not_sent' ELSE state END,
      reason = CASE WHEN ? AND state = 'queued' THEN 'timer_log_review' ELSE reason END
      WHERE ` + match,
    [Number(choice === "review"), Number(choice === "review"), Number(choice === "review"), generation, session],
  );
}

export function* confirmTimerLogPrerequisite(tx: WriteTransaction, id: string, generation: string): Task<void> {
  yield* tx.run(
    { table: "sync_outbox" },
    `UPDATE sync_outbox SET effect = json_remove(effect, '$.timer.log.prerequisite')
      WHERE generation = ? AND json_extract(effect, '$.timer.log.prerequisite') = ?`,
    [generation, id],
  );
}

export function* holdLogsForFailedTimerWrites(tx: WriteTransaction, ids: string[], endedSession?: number, expired = false): Task<void> {
  if (!ids.length) return;
  const held = yield* tx.all<{ id: string; sessionStart: number | null }>(
    `SELECT id, json_extract(effect, '$.timer.log.sessionStart') AS sessionStart
     FROM sync_outbox WHERE state IN ('queued', 'not_sent') AND wire_command IS NULL AND receipt IS NULL
       AND json_extract(command, '$.type') = 'timer.log' AND json_extract(effect, '$.timer.log.prerequisite') IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  for (const { id, sessionStart } of held) {
    yield* tx.run(
      { table: "sync_outbox", key: expired ? trackerRefreshChange : undefined },
      `UPDATE sync_outbox SET state = 'not_sent', reason = ?,
         effect = json_set(json_remove(effect, '$.timer.log.promptSession'), '$.timer.log.endedElsewhere', json(?)) WHERE id = ?`,
      [expired ? "timer_log_expired" : "dependency_failed", JSON.stringify(endedSession === sessionStart), id],
    );
    if (!expired) yield* releaseTimerRun(tx, id);
  }
}

/** Resolve local clock observations after a list refresh. A restore still requires explicit review. */
export function* requeueTrackerLogs(tx: WriteTransaction, context: CommandContext, beforeFetch: number): Task<{ queued: boolean; shortLog?: string }> {
  const held = yield* tx.all<{ id: string; sequence: number; generation: string; command: string; effect: string; reason: string }>(
    `SELECT id, sequence, generation, command, effect, reason FROM sync_outbox
     WHERE state = 'not_sent' AND wire_command IS NULL AND receipt IS NULL AND ${visibleCommand}
       AND json_extract(effect, '$.timer.log.candidate') IS NOT NULL AND (
         (generation = ? AND reason IN ('timer_tracker_needs_refresh', 'target_deleted', 'timer_log_expired')) OR reason = 'timer_log_generation_changed'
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
    const command: TimerLog = JSON.parse(row.command);
    const databaseId = command.payload.input.databaseId;
    const prepared = yield* prepareTimerLog(tx, context, candidate, timer.log);
    if (prepared.kind === "unresolved") {
      // Only a list requested after recording the observation can confirm that the tracker is gone.
      if (!generationChanged && row.reason !== "timer_log_expired" && row.sequence <= beforeFetch)
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET reason = 'target_deleted' WHERE id = ? AND reason <> 'target_deleted'", [row.id]);
      continue;
    }
    if (databaseId && (prepared.kind === "ready" ? prepared.input.databaseId : prepared.databaseId) !== databaseId) continue;
    if (prepared.kind !== "ready" || !(yield* reserveTimerRun(tx, row.generation, prepared.input.runKey, row.id, !generationChanged))) {
      yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [row.id]);
      if (prepared.kind === "short") shortLog = prepared.runKey;
      continue;
    }

    command.payload.input = prepared.input;
    timer.log = prepared.effect;
    const reason = generationChanged ? "timer_log_generation_changed" : row.reason === "timer_log_expired" ? row.reason : prepared.reason;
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
