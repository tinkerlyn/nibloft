import type { AccountIdentity } from "../../connection/types";
import { recoveryUnavailable, type DraftBinding, type RecoveryClient, type RecoveryScope } from "./client";
import { confirmRecoveryLocation } from "./target";
import { trackerSchema } from "../../reuse/timer";
import { record } from "../../connection/errors";
import { visibleCommand } from "../../policy/pending";
import type { ReadTransaction, Replica, Task } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import type { CommandContext } from "../../sync/types";
import type { TimerCommand, TimerEffect } from "../../plugins/timer/core/wire";
import { readTimerDestination, type TimerDestination } from "../../plugins/timer/tracking/destination";
import { hasTimerLogRun, originalTimerGrant } from "../../plugins/timer/tracking/journal";

export async function prepareTimerRecovery(
  api: RecoveryClient,
  destination: TimerDestination,
  trackerId: string,
  context: CommandContext,
): Promise<RecoveryScope> {
  if ((await api.session()) !== context.session) throw recoveryUnavailable();
  const scope = await api.scope(destination.workspaceId);
  await confirmRecoveryLocation(api, destination.databaseId, destination.workspaceId, context.generation, "database");
  await api.send("/personal/timer/databases/" + encodeURIComponent(destination.databaseId) + "/columns");
  const { data } = await api.send("/personal/timer/trackers", { maxResponseBytes: 512 * 1024 });
  const { trackers } = record(data);
  if (
    !Array.isArray(trackers) ||
    !trackers.some((value: unknown) => {
      const tracker = trackerSchema.safeParse(value);
      return tracker.success && tracker.data.id === trackerId && tracker.data.databaseId === destination.databaseId;
    })
  )
    throw recoveryUnavailable();
  return scope;
}

export type LockedTimer = { id: string; ref: string };
const logInputKeys = new Set(["runKey", "trackerId", "databaseId", "start", "end", "now", "focusMs", "mode", "fields", "comment", "destination"]);

function* readLockedTimers(tx: ReadTransaction, replica: Replica, identity: AccountIdentity, id?: string, session?: string) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (session !== undefined && catalog.session !== session) || replica.restoredFromBackup || (yield* recoveryLocked(tx)))
    return [];
  const rows = yield* tx.all<{ id: string; command: string; effect: string }>(
    `SELECT id, command, effect FROM sync_outbox WHERE generation = ? AND state IN ('queued', 'not_sent')
      AND wire_command IS NULL AND receipt IS NULL AND command->>'type' = 'timer.log'
      AND effect->>'$.timer.log.recovery.draftRef' IS NOT NULL AND effect->>'$.timer.log.recovered' IS NULL
      AND NOT (${visibleCommand}) ${id === undefined ? "" : "AND id = ?"} ORDER BY sequence`,
    [catalog.watermark.incarnation, ...(id === undefined ? [] : [id])],
  );
  const eligible: { id: string; binding: DraftBinding; focusMs: number }[] = [];
  for (const row of rows) {
    const command = JSON.parse(row.command) as Extract<TimerCommand, { type: "timer.log" }>;
    const log: TimerEffect["log"] = JSON.parse(row.effect).timer?.log;
    const { input } = command.payload;
    const destination = readTimerDestination(input.destination);
    const binding = log?.recovery;
    if (
      !log ||
      !binding ||
      binding.instanceId !== identity.instanceId ||
      !destination ||
      destination.accountId !== identity.userId ||
      destination.workspaceId !== binding.workspaceId ||
      destination.databaseId !== input.databaseId ||
      !log.workspaceGrant ||
      log.originUnverified ||
      log.candidate ||
      log.promptSession !== undefined ||
      log.reviewEdited ||
      log.renewed ||
      log.endedElsewhere !== undefined ||
      Object.keys(command.base).length ||
      command.dependsOn.length ||
      !hasTimerLogRun(command) ||
      typeof input.focusMs !== "number" ||
      !Number.isSafeInteger(input.focusMs) ||
      input.focusMs <= 0 ||
      input.comment !== "" ||
      !input.fields ||
      typeof input.fields !== "object" ||
      Array.isArray(input.fields) ||
      Object.keys(input.fields).length ||
      Object.keys(input).some((key) => !logInputKeys.has(key))
    )
      continue;
    if (yield* originalTimerGrant(tx, destination, true)) continue;
    eligible.push({ id: row.id, binding, focusMs: input.focusMs });
  }
  return eligible;
}

export function* listLockedTimerDrafts(tx: ReadTransaction, replica: Replica, identity: AccountIdentity): Task<LockedTimer[]> {
  return (yield* readLockedTimers(tx, replica, identity)).map(({ id, binding }) => ({ id, ref: binding.draftRef }));
}

export async function actOnTimerDraft(
  replica: Replica,
  api: RecoveryClient,
  identity: AccountIdentity,
  draft: LockedTimer,
  action: "request" | "release",
  assertOnline: () => void,
  release: (focusMs: number) => Promise<void>,
) {
  let changed = false;
  const affectsAccess = ({ table }: { table: string }) => ["sync_catalog", "sync_frames", "sync_recovery"].includes(table);
  const stop = replica.subscribe(({ changes }) => {
    changed ||= changes.some(affectsAccess);
  });
  const current = () => {
    assertOnline();
    if (changed || replica.closeSignal.aborted || replica.restoredFromBackup || replica.isCommitting(affectsAccess)) throw recoveryUnavailable();
  };
  try {
    current();
    const session = await api.session();
    const read = function* (tx: ReadTransaction) {
      const [entry] = yield* readLockedTimers(tx, replica, identity, draft.id, session);
      if (!entry || entry.binding.draftRef !== draft.ref) throw recoveryUnavailable();
      return entry;
    };
    const entry = await replica.readSnapshot(read);
    current();
    if (action === "request") {
      await api.request(entry.binding);
      current();
      return "requested";
    }
    const checkedAt = performance.now();
    const state = await api.check(entry.binding);
    current();
    if (state !== "approved") return state;
    const currentApproval = () => {
      current();
      if (performance.now() - checkedAt > 10_000) throw recoveryUnavailable();
      return undefined;
    };
    const focusMs = await replica.write(function* (tx) {
      currentApproval();
      const latest = yield* read(tx);
      if (latest.focusMs !== entry.focusMs || JSON.stringify(latest.binding) !== JSON.stringify(entry.binding)) throw recoveryUnavailable();
      // Commit the single use before calling the platform clipboard.
      guardCommit(tx, currentApproval);
      yield* tx.run(
        { table: "sync_outbox", key: draft.id },
        `UPDATE sync_outbox
        SET effect = json_set(effect, '$.timer.log.recovered', json('true')) WHERE id = ?`,
        [draft.id],
      );
      return latest.focusMs;
    });
    currentApproval();
    await release(focusMs);
    return "copied";
  } finally {
    stop();
  }
}
