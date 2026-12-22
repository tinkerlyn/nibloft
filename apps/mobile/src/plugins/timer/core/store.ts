import { visibleCommand } from "../../../policy/pending";
import type { TimerSessionPrompt } from "../../../reuse/timer";
import { completedCandidates } from "../tracking/model";
import { holdLogsForFailedTimerWrites, resolveTimerPromptLogs, type ClaimTimerLog } from "../tracking/journal";
import type { MobileCommandOutcome } from "../../../reuse/contracts";
import { mobileTimerPreferences, type MobilePersonalFrame } from "../../../reuse/personal";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage";
import { equalValue } from "../../../sync/editValues";
import type { CommandContext } from "../../../sync/types";
import {
  advance,
  defaults,
  followsUpdatedDurations,
  initialState,
  reset,
  timerAnchor,
  type Durations,
  type TimerAlert,
  type TimerObservation,
  type TimerPreferences,
  type TimerState,
} from "./clock";
import { legacyTimerPatch, patchesUnchanged } from "./preferences";
import { readTimerState, type TimerCommand, type TimerEffect, type TimerPreferencesPatch } from "./wire";
import { runFor, withoutTimerScope, type TrackedRun } from "../tracking/destination";

export type TimerNotice = "disabled" | "conflict" | "updated" | "saveError" | "permissionRefused";
export type TimerSnapshot = {
  enabled: boolean;
  state: TimerState;
  server: TimerState | null;
  prefs: TimerPreferences;
  pending: string[];
  durations: Partial<Durations>;
  synced?: boolean;
  sync?: { context: CommandContext; clock: TimerObservation; prefs: TimerPreferences; prefsRevision: string };
  pendingPrefs?: string;
  awaitingFrame?: boolean;
  phaseBase?: TimerState;
  legacyPaused?: boolean;
  upgradePatch?: TimerPreferencesPatch;
  disabledSession?: number;
  notice?: TimerNotice;
  shortLog?: string;
  prompt?: TimerSessionPrompt;
  checkedPromptSession?: number;
  activity?: { session: number; at: number };
  trackedRun?: TrackedRun;
  completions: TimerAlert[];
  signal: TimerAlert | null;
  scheduled: TimerAlert | null;
};

export const emptyTimer: TimerSnapshot = {
  enabled: false,
  state: initialState(),
  server: null,
  prefs: defaults,
  durations: {},
  pending: [],
  completions: [],
  signal: null,
  scheduled: null,
};

export function* readTimer(tx: ReadTransaction): Task<TimerSnapshot> {
  const [record] = yield* tx.all<{ value: string }>("SELECT value FROM timer_snapshot WHERE singleton = 1");
  return record ? JSON.parse(record.value) : emptyTimer;
}

export function* saveTimer(tx: WriteTransaction, value: TimerSnapshot, source?: "controller"): Task<void> {
  yield* tx.run({ table: "timer_snapshot", key: source }, "INSERT OR REPLACE INTO timer_snapshot VALUES (1, ?)", [JSON.stringify(value)]);
}

export class TimerChanged extends Error {}

export function* expectTimer(tx: ReadTransaction, expected: TimerSnapshot): Task<void> {
  if (JSON.stringify(yield* readTimer(tx)) !== JSON.stringify(expected)) throw new TimerChanged();
}

export function collectCompletions(snapshot: TimerSnapshot, events: TimerAlert[]): TimerSnapshot {
  const fresh = events.filter((event) => !snapshot.completions.some(({ id }) => id === event.id));
  if (!fresh.length) return snapshot;
  // Retain phase claims across conflict adoption and clock correction, independently of the visible timer.
  const completions = [...snapshot.completions, ...fresh].slice(-128);
  return { ...snapshot, completions, signal: fresh.at(-1)! };
}

export function* discardTimerTail(tx: WriteTransaction, ids: string[]): Task<void> {
  if (!ids.length) return;
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sent') AND ${visibleCommand}`, [
    JSON.stringify(ids),
  ]);
}

function* holdTimerTail(tx: WriteTransaction, ids: string[], reason: string): Task<void> {
  if (!ids.length) return;
  yield* tx.run(
    { table: "sync_outbox" },
    "UPDATE sync_outbox SET state = 'not_sent', reason = ?, receipt_visible = 0 WHERE id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sent')",
    [reason, JSON.stringify(ids)],
  );
}

export function* changeTimerCapability(tx: WriteTransaction, current: TimerSnapshot, enabled: boolean, synced: boolean, source?: "controller"): Task<void> {
  if (current.enabled === enabled && Boolean(current.synced) === synced) return;
  if (enabled && synced && current.enabled && !current.synced) {
    yield* saveTimer(tx, { ...current, synced: true, upgradePatch: legacyTimerPatch(current.prefs, current.durations) }, source);
    return;
  }
  if (current.prompt && current.sync) yield* resolveTimerPromptLogs(tx, current.sync.context.generation, current.prompt.session, "review");
  if (current.synced || synced) yield* holdTimerTail(tx, current.pending, "timer_unavailable");
  else if (!enabled) yield* discardTimerTail(tx, current.pending);
  yield* saveTimer(
    tx,
    {
      ...current,
      enabled,
      synced,
      sync: undefined,
      pending: [],
      pendingPrefs: undefined,
      awaitingFrame: undefined,
      phaseBase: undefined,
      legacyPaused: undefined,
      upgradePatch: undefined,
      state: synced || current.synced ? initialState() : reset(current.state, 0),
      prefs: synced || current.synced ? defaults : current.prefs,
      durations: synced || current.synced ? {} : current.durations,
      server: null,
      disabledSession:
        synced || current.synced
          ? undefined
          : enabled
            ? current.disabledSession
            : (current.state.sessionStart ?? current.server?.sessionStart ?? current.disabledSession),
      signal: null,
      prompt: undefined,
      checkedPromptSession: undefined,
      activity: undefined,
      trackedRun: undefined,
      notice: !enabled && (current.state.status !== "idle" || current.notice === "permissionRefused") ? "disabled" : current.notice,
    },
    source,
  );
}

export function* fenceTimer(tx: WriteTransaction): Task<void> {
  const current = yield* readTimer(tx);
  if (!current.synced) return;
  yield* saveTimer(tx, { ...emptyTimer, enabled: current.enabled, synced: true, scheduled: current.scheduled, completions: current.completions });
}

type TimerFrame = Extract<MobilePersonalFrame, { kind: "timer" }>;

export function* applyTimerFrame(tx: WriteTransaction, frame: TimerFrame, context: CommandContext, clock: TimerObservation, claim?: ClaimTimerLog): Task<void> {
  let current = yield* readTimer(tx);
  if (!current.synced) {
    yield* changeTimerCapability(tx, current, true, true);
    current = yield* readTimer(tx);
  }
  const server = readTimerState(frame.value.state);
  const { prefs } = frame.value;
  const prefsRevision = frame.target.fields.prefs?.revision;
  if (!prefsRevision) throw new Error("Missing Timer preference revision.");
  const previous = current.sync;
  const sameState =
    current.server?.rev === server.rev &&
    current.server.writeId === server.writeId &&
    (server.rev !== 0 || !followsUpdatedDurations(server, server.durations, current.server.durations));
  const sameClock = previous && previous.clock.bootId === clock.bootId && previous.clock.elapsedMs <= clock.elapsedMs;
  if (sameState && sameClock && previous.prefsRevision === prefsRevision && !current.awaitingFrame) return;
  const observedClock = server.status === "idle" ? clock : { ...clock, serverMs: Math.max(clock.serverMs, timerAnchor(server)) };
  const sync = { context, prefs, prefsRevision, clock: sameState && sameClock ? previous.clock : observedClock };
  if (current.pending.length) {
    const localWrite = sameState || (server.writeId !== undefined && current.pending.includes(server.writeId));
    yield* saveTimer(tx, { ...current, server, sync, trackedRun: localWrite ? current.trackedRun : withoutTimerScope(current.trackedRun) });
    return;
  }
  // A browser may publish the next phase before our own deadline callback.
  const moved = advance(current.state, server.updatedAt, current.prefs);
  const sameBoundary =
    moved.state.updatedAt === server.updatedAt || (moved.state.phaseStartedAt != null && moved.state.phaseStartedAt === server.phaseStartedAt);
  const reached =
    moved.state !== current.state &&
    moved.state.sessionStart === server.sessionStart &&
    moved.state.phase === server.phase &&
    moved.state.round === server.round &&
    moved.state.trackerId === server.trackerId &&
    sameBoundary &&
    (server.status === "idle" ? moved.state.updatedAt === server.updatedAt : moved.state.status !== "idle");
  let shortLog = current.shortLog;
  if (claim && reached && current.state.trackerId && moved.events.length) {
    for (const log of completedCandidates(current.state, moved.events, current.prefs)) {
      const run = withoutTimerScope(runFor(current.trackedRun, log.state, context.generation));
      shortLog = (yield* claim(tx, { ...log, run, checkedPromptSession: current.checkedPromptSession }, context, undefined, current.prompt?.kind === "max" ? current.prompt.session : undefined)) ?? shortLog;
    }
  }
  const completed = reached ? collectCompletions(current, moved.events) : current;
  const mode =
    current.server?.status === "idle" && current.state.status === "idle" && current.state.mode !== current.server.mode ? current.state.mode : server.mode;
  const keepClock = sameState && (!current.awaitingFrame || !!current.phaseBase || current.legacyPaused);
  const legacyPaused =
    server.status === "idle" &&
    current.state.status === "paused" &&
    ((sameState && (current.upgradePatch !== undefined || current.legacyPaused)) ||
      (current.legacyPaused && current.awaitingFrame && server.rev === current.state.rev && server.mode === current.server?.mode));
  const state = legacyPaused
    ? { ...current.state, rev: server.rev, writeId: server.writeId }
    : keepClock
      ? current.state
      : server.status === "idle"
        ? { ...server, mode }
        : server;
  const prompt = current.prompt;
  const keepPrompt = prompt && (server.sessionStart === prompt.session || reached || (sameState && current.state.status === "idle"));
  if (prompt && !keepPrompt) yield* resolveTimerPromptLogs(tx, context.generation, prompt.session, "review");
  yield* saveTimer(tx, {
    ...completed,
    prompt: keepPrompt ? prompt : undefined,
    enabled: true,
    synced: true,
    state,
    trackedRun: sameState ? runFor(current.trackedRun, state, context.generation) : withoutTimerScope(runFor(current.trackedRun, state, context.generation)),
    server,
    prefs,
    sync,
    phaseBase: keepClock ? current.phaseBase : undefined,
    legacyPaused,
    awaitingFrame: undefined,
    shortLog,
    notice: current.notice === "permissionRefused" ? "saveError" : current.notice,
  });
}

export function* reviewTimerConflict(
  tx: WriteTransaction,
  id: string,
  command: TimerCommand,
  effect: TimerEffect | undefined,
  outcome: Extract<MobileCommandOutcome, { outcome: "conflicted" }>,
): Task<{ prefs: TimerPreferences; revision: string } | "satisfied" | undefined> {
  const current = yield* readTimer(tx);
  if (command.type === "timer.prefs.set") {
    const observed = outcome.current.fields.prefs;
    const base = effect?.prefsBase ?? current.sync?.prefs;
    if (!observed || !base) return;
    const prefs = mobileTimerPreferences.parse(observed.value);
    if (patchesUnchanged(command.payload.input, base, prefs)) return { prefs, revision: observed.revision };
  }
  if (effect?.trackedState && (command.type === "timer.start" || command.type === "timer.stop") && outcome.current.fields.state) {
    const { rev: _rev, writeId: _writeId, ...actual } = readTimerState(outcome.current.fields.state.value);
    const { rev: _requestedRev, writeId: _requestedWriteId, ...requested } = readTimerState(command.payload.input.state);
    if (equalValue(actual, requested)) {
      if (current.pending.includes(id)) yield* receiveSyncedOutcome(tx, current, id, outcome, true);
      return "satisfied";
    }
  }
  if (command.type === "timer.pause" || command.type === "timer.resume") {
    const field = outcome.current.fields.state;
    const intent = effect?.intent ?? (current.pending.length === 1 && current.pending[0] === id ? current.state : undefined);
    if (!intent || !field) return;
    const state = readTimerState(field.value);
    if (
      state.status !== (command.type === "timer.pause" ? "paused" : "running") ||
      state.sessionStart !== intent.sessionStart ||
      state.phase !== intent.phase ||
      state.round !== intent.round
    )
      return;
    if (current.pending.includes(id)) yield* receiveSyncedOutcome(tx, current, id, outcome, true);
    return "satisfied";
  }
}

function* receiveSyncedOutcome(
  tx: WriteTransaction,
  current: TimerSnapshot,
  id: string,
  outcome?: MobileCommandOutcome,
  satisfied = false,
  intent?: TimerEffect["intent"],
  locallyExpired = false,
): Task<void> {
  const applied = outcome?.outcome === "applied";
  const fields = applied ? outcome.target.fields : outcome?.outcome === "conflicted" ? outcome.current.fields : undefined;
  const state = fields?.state ? readTimerState(fields.state.value) : undefined;
  const server = state && state.rev >= (current.server?.rev ?? 0) ? state : current.server;
  let sync = current.sync;
  if (sync && fields?.prefs) sync = { ...sync, prefs: mobileTimerPreferences.parse(fields.prefs.value), prefsRevision: fields.prefs.revision };
  const pending = current.pending.filter((candidate) => candidate !== id);
  if (applied) {
    if (!fields?.state && !fields?.prefs) throw new Error("Missing Timer command target.");
    yield* saveTimer(tx, {
      ...current,
      server,
      sync,
      pending,
      pendingPrefs: current.pendingPrefs === id ? undefined : current.pendingPrefs,
      awaitingFrame: true,
      state: pending.length || !state || current.phaseBase ? current.state : server!,
      phaseBase: !pending.length && state && current.phaseBase ? state : current.phaseBase,
      prefs: pending.length ? current.prefs : (sync?.prefs ?? current.prefs),
    });
    return;
  }
  if (outcome || locallyExpired) {
    const endedSession =
      !satisfied && outcome?.outcome === "conflicted" && state && intent?.sessionStart !== state.sessionStart ? intent?.sessionStart : undefined;
    const expired = locallyExpired || (outcome?.outcome === "refused" && outcome.reason === "expired");
    yield* holdLogsForFailedTimerWrites(tx, satisfied ? pending : [id, ...pending], endedSession ?? undefined, expired);
  }
  const prompt = current.prompt;
  const keepPrompt = prompt && server?.sessionStart === prompt.session;
  if (prompt && !keepPrompt && sync) yield* resolveTimerPromptLogs(tx, sync.context.generation, prompt.session, "review");
  yield* holdTimerTail(tx, pending, "dependency_failed");
  yield* saveTimer(tx, {
    ...current,
    server,
    sync,
    pending: [],
    pendingPrefs: undefined,
    phaseBase: undefined,
    legacyPaused: undefined,
    state: server ?? initialState(),
    trackedRun: server && sync ? withoutTimerScope(runFor(current.trackedRun, server, sync.context.generation)) : undefined,
    prompt: keepPrompt ? prompt : undefined,
    prefs: sync?.prefs ?? defaults,
    notice: satisfied
      ? undefined
      : outcome?.outcome === "conflicted"
        ? "conflict"
        : outcome?.outcome === "refused" && outcome.reason === "no_permission"
          ? "permissionRefused"
          : "saveError",
  });
}

export function* receiveTimerOutcome(
  tx: WriteTransaction,
  id: string,
  now: number,
  outcome?: MobileCommandOutcome,
  syncedCommand = false,
  intent?: TimerEffect["intent"],
  locallyExpired = false,
): Task<void> {
  // Reauthentication can replace the snapshot before an expired state write is inspected.
  if (locallyExpired || (outcome?.outcome === "refused" && outcome.reason === "expired")) {
    yield* holdLogsForFailedTimerWrites(tx, [id], undefined, true);
  }
  const current = yield* readTimer(tx);
  if ((current.synced && current.upgradePatch === undefined) || syncedCommand) {
    if (current.enabled && current.pending.includes(id)) yield* receiveSyncedOutcome(tx, current, id, outcome, false, intent, locallyExpired);
    return;
  }
  if (outcome?.outcome !== "applied") {
    yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE id = ? AND ${visibleCommand}`, [id]);
  }
  if (!current.enabled || !current.pending.includes(id)) return;
  const field = outcome?.outcome === "applied" ? outcome.target.fields.state : outcome?.outcome === "conflicted" ? outcome.current.fields.state : undefined;
  const server = field ? readTimerState(field.value) : current.server;
  const pending = current.pending.filter((candidate) => candidate !== id);
  if (outcome?.outcome === "applied") {
    if (!field) throw new Error("Missing Timer command state.");
    // The local paused state corresponds to this confirmed idle revision.
    const state = pending.length ? current.state : { ...current.state, rev: server!.rev, writeId: server!.writeId };
    yield* saveTimer(tx, { ...current, server, pending, state });
    return;
  }
  const completed = collectCompletions(current, advance(current.state, now, current.prefs).events);
  yield* discardTimerTail(tx, pending);
  yield* saveTimer(tx, {
    ...completed,
    server,
    pending: [],
    state: outcome?.outcome === "conflicted" && server ? server : { ...reset(current.state, now), rev: server?.rev ?? 0, writeId: server?.writeId },
    notice:
      outcome?.outcome === "conflicted" ? "conflict" : outcome?.outcome === "refused" && outcome.reason === "no_permission" ? "permissionRefused" : "saveError",
  });
}
