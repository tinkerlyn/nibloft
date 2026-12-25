import { reviewLimit, timerPromptSchedule, type TimerSessionPrompt } from "../../../reuse/timer";
import type { ClockReading } from "../../../connection/credentials";
import type { Replica } from "../../../storage";
import { Queue } from "../../../storage/transaction";
import type { SyncEngine } from "../../../sync";
import { readCatalogState } from "../../../sync/catalog";
import { recoveryLocked } from "../../../sync/outbox";
import type { CommandContext } from "../../../sync/types";
import { readTrackerAccess, resolveTimerPromptLogs, trackingWorkspace, type ClaimTimerLog } from "../tracking/journal";
import { runFor, type TrackedRun } from "../tracking/destination";
import type { RecoveryScope } from "../../../teams/recovery/client";
import type { TimerAlerts } from "./alerts";
import {
  advance,
  clock,
  durationLimits,
  nextClockUpdate,
  pause,
  phaseAlert,
  reset,
  SECOND,
  MINUTE,
  resume,
  skip,
  start,
  stop,
  timerNow,
  type TimerAlert,
  type TimerState,
} from "./clock";
import { changeTimerCapability, collectCompletions, emptyTimer, expectTimer, readTimer, saveTimer, TimerChanged, type TimerSnapshot } from "./store";
import { planSyncedTimer, type PromptChoice, type TimerAction } from "./synced";

export function trackedTimer(snapshot: TimerSnapshot) {
  const { state, server } = snapshot;
  return Boolean((state.trackerId && state.status !== "idle") || (server?.trackerId && server.status !== "idle"));
}
export function canToggleTimer(snapshot: TimerSnapshot, tracking = false) {
  const { state, server, synced, pending } = snapshot;
  return (
    !trackedTimer(snapshot) ||
    Boolean(
      synced &&
      ((tracking && pending.length) || (server && state.sessionStart === server.sessionStart && state.round === server.round && state.phase === server.phase)),
    )
  );
}

type TimerServices = {
  alerts: TimerAlerts;
  now?: () => number;
  readClock?: () => ClockReading;
  phaseEnded: (alert: TimerAlert) => void;
  wakeSync?: () => void;
  checkBeforeCompletion?: () => Promise<unknown>;
  trackingAvailable?: () => boolean;
  prepareTrackerRecovery?: (destination: TrackedRun["destination"], trackerId: string, context: CommandContext) => Promise<RecoveryScope | undefined>;
};

export class TimerController {
  private snapshot = emptyTimer;
  private time = clock(emptyTimer.state, 0);
  private foreground = false;
  private disposed = false;
  private armedAlert: TimerAlert | null = null;
  private timeout?: ReturnType<typeof setTimeout>;
  private promptAt?: number;
  private activityWrite = 0;
  private activityWritePending = false;
  private latestActivity?: { session: number; generation: string; at: number };
  private readonly queue = new Queue();
  private readonly listeners = new Set<() => void>();
  private readonly clockListeners = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly replica: Replica,
    private readonly engine: Pick<SyncEngine, "enqueue"> &
      Partial<Pick<SyncEngine, "enqueueTimer" | "personalDataAvailable" | "subscribeStatus" | "supportsTimerTracking" | "boundTimerAccount">>,
    private readonly services: TimerServices,
  ) {
    const detachReplica = replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table, key }) =>
            (table === "timer_snapshot" && key !== "controller") || table === "sync_recovery" || table === "sync_catalog" || table === "timer_tracking_cache",
        )
      )
        void this.refresh().catch(() => undefined);
    });
    let active = this.active();
    const detachStatus = engine.subscribeStatus?.(() => {
      const changed = this.active();
      if (active === changed) return;
      active = changed;
      if (!active) this.hide();
      void this.refresh().catch(() => undefined);
    });
    this.unsubscribe = () => {
      detachReplica();
      detachStatus?.();
    };
  }

  private active() {
    return !this.disposed && !this.replica.restoredFromBackup && (this.engine.personalDataAvailable?.() ?? true);
  }

  private readClock(): ClockReading {
    return this.services.readClock?.() ?? { elapsedMs: performance.now(), wallMs: (this.services.now ?? Date.now)(), bootId: null };
  }

  private now(snapshot: TimerSnapshot, reading = this.readClock()) {
    return snapshot.sync ? timerNow(snapshot.sync.clock, reading) : reading.wallMs;
  }

  private readVisible = () => {
    const active = () => this.active();
    return this.replica.readSnapshot(function* (tx) {
      if (!active() || (yield* recoveryLocked(tx))) return emptyTimer;
      const current = yield* readTimer(tx);
      if (current.synced && (yield* readCatalogState(tx))?.reset) return emptyTimer;
      return current;
    });
  };

  private hide() {
    clearTimeout(this.timeout);
    const scheduled = this.armedAlert;
    this.armedAlert = null;
    if (scheduled) void this.services.alerts.cancelTimerAlert(scheduled.id).catch(() => undefined);
    this.publish(emptyTimer);
    this.updateClock();
  }

  getSnapshot = () => this.snapshot;
  isActive = () => this.active();
  trackingAvailable = () => this.active() && (this.services.trackingAvailable?.() ?? this.engine.supportsTimerTracking?.() ?? false);
  getClock = () => this.time;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  subscribeClock = (listener: () => void) => {
    this.clockListeners.add(listener);
    this.updateClock();
    return () => {
      this.clockListeners.delete(listener);
      this.updateClock();
    };
  };

  setForeground(foreground: boolean) {
    this.foreground = foreground;
    if (!foreground) {
      clearTimeout(this.timeout);
      const activity = this.latestActivity;
      return activity ? this.queue.add(() => this.persistActivity(activity)) : Promise.resolve();
    }
    return this.refresh();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.hide();
    this.unsubscribe();
  }

  setEnabled(enabled: boolean, synced = false) {
    return this.queue.add(async () => {
      if (!this.active()) return;
      await this.replica.write(function* (tx) {
        if (yield* recoveryLocked(tx)) return;
        const current = yield* readTimer(tx);
        yield* changeTimerCapability(tx, current, enabled, synced, "controller");
      });
      await this.reload();
    });
  }

  /** A slow GET may finish after a command receipt. Fence the observation it started from. */
  acceptRemote(state: TimerState, observed: TimerState | null) {
    return this.queue.add(async () => {
      if (!this.active()) return;
      const now = this.readClock().wallMs;
      const stopped = await this.replica.write(function* (tx) {
        if (yield* recoveryLocked(tx)) return false;
        const current = yield* readTimer(tx);
        if (!current.enabled || current.synced || current.pending.length || JSON.stringify(current.server) !== JSON.stringify(observed)) return false;
        if (current.server && state.rev === current.server.rev && state.writeId === current.server.writeId) {
          if (current.notice === "permissionRefused") yield* saveTimer(tx, { ...current, state, notice: "saveError" }, "controller");
          return false;
        }
        const stopped = !state.trackerId && state.sessionStart !== null && state.sessionStart === current.disabledSession;
        const completed = collectCompletions(current, advance(current.state, now, current.prefs).events);
        const firstRead = current.server === null;
        yield* saveTimer(
          tx,
          {
            ...completed,
            server: state,
            // Restore a disabled session as stopped even if the server still has its last running state.
            state: stopped ? reset(state, now) : state.status === "idle" ? { ...state, durations: { ...state.durations, ...current.durations } } : state,
            disabledSession: stopped ? current.disabledSession : undefined,
            notice: current.notice === "permissionRefused" ? "saveError" : firstRead || current.state.status === "idle" ? current.notice : "updated",
          },
          "controller",
        );
        return stopped;
      });
      if (stopped || this.foreground) await this.apply();
      await this.reload();
    });
  }

  refresh = () =>
    this.queue.add(async () => {
      if (this.disposed) return;
      if (this.foreground) await this.apply();
      await this.reload();
    });

  command = (action: TimerAction) => {
    const reading = this.readClock();
    return this.queue.add(async () => {
      if (!this.active() || !this.foreground) return;
      try {
        await this.apply(action, reading);
        await this.reload();
      } catch (error) {
        if (this.active()) this.publish({ ...this.snapshot, notice: "saveError" });
        throw error;
      }
    });
  };

  resolvePrompt = (prompt: TimerSessionPrompt, choice: PromptChoice) => this.command({ prompt, choice });

  private activityAt({ state, activity, sync }: TimerSnapshot) {
    const latest = this.latestActivity;
    const saved = activity?.session === state.sessionStart ? activity.at : 0;
    return latest && latest.session === state.sessionStart && latest.generation === sync?.context.generation ? Math.max(saved, latest.at) : saved;
  }

  private async persistActivity({ session, generation, at }: NonNullable<TimerController["latestActivity"]>) {
    if (!this.active()) return;
    const stored = await this.replica.write(function* (tx) {
      const current = yield* readTimer(tx);
      if (current.state.sessionStart !== session || current.sync?.context.generation !== generation ||
          current.state.status !== "running" || (current.activity?.session === session && current.activity.at >= at) ||
          (yield* recoveryLocked(tx))) return false;
      yield* saveTimer(tx, { ...current, activity: { session, at } }, "controller");
      return true;
    });
    if (stored) this.activityWrite = at;
  }

  noteActivity = () => {
    const snapshot = this.snapshot;
    const { state, prefs, sync } = snapshot;
    const session = state.sessionStart;
    const generation = sync?.context.generation;
    if (!this.foreground || !state.trackerId || state.status !== "running" || state.mode !== "stopwatch" || !prefs.idleMinutes ||
        session === null || state.runningSince === null || !generation) return;
    const at = this.now(snapshot);
    const idleDue = at - Math.max(state.runningSince, this.activityAt(snapshot)) >= prefs.idleMinutes * MINUTE;
    // Keep every interaction in memory. Give an already due prompt the previous activity time.
    if (!idleDue) this.latestActivity = { session, generation, at };
    if (this.activityWritePending || (!idleDue && at >= this.activityWrite && at - this.activityWrite < 15 * SECOND)) return;
    this.activityWritePending = true;
    void this.queue
      .add(async () => {
        if (!this.active() || !this.foreground) return;
        if (idleDue) {
          await this.apply();
          this.latestActivity = { session, generation, at };
        }
        if (this.latestActivity) await this.persistActivity(this.latestActivity);
        await this.reload();
      })
      .catch(() => undefined)
      .finally(() => { this.activityWritePending = false; });
  };

  private async apply(action?: TimerAction, reading?: ClockReading) {
    let checked = false;
    while (this.active()) {
      const current = await this.readVisible();
      if (!current.enabled || !current.server) return;
      const now = this.now(current, current.synced ? reading : undefined);
      if (current.synced) {
        const deadline = phaseAlert(current.state);
        if (!action && !checked && this.services.checkBeforeCompletion && deadline && deadline.fireAt <= now) {
          checked = true;
          // On return from suspension the browser may have stopped or paused this phase.
          await this.services.checkBeforeCompletion().catch(() => undefined);
          continue;
        }
        try {
          await this.applySynced(current, now, action);
          return;
        } catch (error) {
          if (error instanceof TimerChanged) continue;
          throw error;
        }
      }
      const moved = advance(current.state, now, current.prefs);
      let state = moved.state;
      let prefs = current.prefs;
      let durations = current.durations;
      const tracked = trackedTimer(current);
      if (action === "toggle" && !tracked) {
        state = current.state.status === "running" ? pause(state, now) : state.status === "paused" ? resume(state, now) : start(state, now);
      } else if (action === "stop" && !tracked) {
        state = stop(state, now);
      } else if (action === "skip" && !tracked && moved.state === current.state) {
        state = skip(state, now, prefs);
      } else if (action && typeof action === "object") {
        if ("autoStart" in action) prefs = { ...prefs, [action.autoStart]: action.enabled };
        else if (state.status === "idle" && "mode" in action) state = { ...state, mode: action.mode };
        else if (
          state.status === "idle" &&
          "duration" in action &&
          Number.isInteger(action.minutes) &&
          action.minutes >= 1 &&
          action.minutes <= durationLimits[action.duration]
        ) {
          durations = { ...durations, [action.duration]: action.minutes };
          state = { ...state, durations: { ...state.durations, ...durations } };
        }
      }
      const stopDisabled = !current.server.trackerId && current.server.sessionStart !== null && current.server.sessionStart === current.disabledSession;
      const userWrite = typeof action === "string" && state !== moved.state;
      if (state === current.state && prefs === current.prefs && !stopDisabled) return;

      if (state !== current.state && state.status === "idle") {
        state = { ...state, durations: { ...state.durations, ...durations } };
      }
      const completed = collectCompletions(current, moved.events);
      const next = { ...completed, state, prefs, durations, notice: action && !stopDisabled ? undefined : current.notice };
      try {
        if (stopDisabled || userWrite) {
          // The device API accepts idle and running. Keep the paused clock paired with its idle revision.
          const wireState = state.status === "paused" ? reset(state, now) : state;
          const baseRev = current.pending.length ? current.state.rev : current.server.rev;
          const prerequisite = current.pending.at(-1);
          await this.engine.enqueue(
            {
              type: wireState.status === "running" ? "timer.start" : "timer.stop",
              base: {},
              dependsOn: prerequisite ? [prerequisite] : [],
              payload: { id: "", input: { baseRev, state: wireState } },
            },
            {},
            undefined,
            function* (tx, id) {
              yield* expectTimer(tx, current);
              yield* saveTimer(
                tx,
                { ...next, disabledSession: undefined, state: { ...state, rev: baseRev + 1 }, pending: [...current.pending, id] },
                "controller",
              );
            },
          );
          this.services.wakeSync?.();
        } else {
          await this.replica.write(function* (tx) {
            yield* expectTimer(tx, current);
            yield* saveTimer(tx, next, "controller");
          });
        }
        return;
      } catch (error) {
        if (!(error instanceof TimerChanged)) throw error;
      }
    }
  }

  private async applySynced(current: TimerSnapshot, now: number, action?: TimerAction) {
    const { context } = current.sync!;
    const start = action && typeof action === "object" && "startTracker" in action ? action.startTracker : undefined;
    const trackerId = start?.id ?? current.state.trackerId;
    const tracking = this.trackingAvailable();
    if (start && !tracking) throw new Error("Tracker operations are unavailable.");
    if (!tracking && current.prompt) {
      const session = current.prompt.session;
      await this.replica.write(function* (tx) {
        yield* expectTimer(tx, current);
        if (yield* recoveryLocked(tx)) return;
        yield* resolveTimerPromptLogs(tx, context.generation, session, "review");
        yield* saveTimer(tx, { ...current, prompt: undefined }, "controller");
      });
      return;
    }
    const replica = this.replica;
    const access = tracking && trackerId ? await replica.readSnapshot((tx) => readTrackerAccess(tx, replica, context, trackerId)) : undefined;
    const { state } = current;
    const activity = this.activityAt(current);
    const deadline = state.mode === "countdown" ? phaseAlert(state)?.fireAt : undefined;
    const prompt =
      current.prompt ?? reviewLimit(state, Math.min(now, deadline ?? now), access?.tracker, current.prefs, activity, current.checkedPromptSession) ?? undefined;
    const plan = planSyncedTimer(current, now, action, tracking ? { tracker: access?.tracker, editable: !!access && !access.reason } : undefined, prompt);
    if (!plan) return;
    const { drafts, next, logs, boundaryDraft, manualLog } = plan;
    const accountId = start && this.engine.boundTimerAccount?.();
    const tracker = start && access?.tracker;
    let started: TrackedRun | undefined;
    if (start && accountId && tracker && next.state.sessionStart !== null && next.state.sessionStart !== state.sessionStart) {
      const observed = await replica.readSnapshot(function* (tx) {
        const workspaceId = yield* trackingWorkspace(tx, tracker.databaseId);
        if (!workspaceId) return;
        const [grant] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ? AND frame->>'role' IN ('editor', 'owner')", ["space:" + workspaceId]);
        return { workspaceId, workspaceGrant: !!grant };
      });
      if (observed) {
        const destination = { accountId, databaseId: tracker.databaseId, workspaceId: observed.workspaceId };
        const { minMinutes, maxHours, pomodoroLog } = tracker;
        const scope = observed.workspaceGrant && !start.comment && !Object.keys(start.fields).length
          ? await this.services.prepareTrackerRecovery?.(destination, tracker.id, context)
          : undefined;
        started = {
          trackerId: tracker.id,
          sessionStart: next.state.sessionStart,
          generation: context.generation,
          destination,
          workspaceGrant: observed.workspaceGrant,
          rules: { minMinutes, maxHours, pomodoroLog },
          scope,
        };
      }
    }
    const trackedRun = started ?? runFor(current.trackedRun, next.state, context.generation);
    const active = () => this.active();
    const trackingAvailable = this.trackingAvailable;
    const resolved = action && typeof action === "object" && "prompt" in action ? action : undefined;
    if (!drafts.length && !logs.length && !manualLog && !resolved) {
      await this.replica.write(function* (tx) {
        yield* expectTimer(tx, current);
        if (active() && !(yield* recoveryLocked(tx))) yield* saveTimer(tx, { ...next, trackedRun }, "controller");
      });
      return;
    }
    if (!this.engine.enqueueTimer) throw new Error("Timer journal unavailable.");
    await this.engine.enqueueTimer(
      drafts,
      current.sync!.context,
      function* (tx, ids, claim: ClaimTimerLog) {
        let shortLog = next.shortLog;
        if (resolved) yield* resolveTimerPromptLogs(tx, context.generation, resolved.prompt.session, resolved.choice === "discard" ? "discard" : "keep");
        const held = next.prompt?.kind === "max" ? next.prompt.session : undefined;
        for (const log of logs) {
          const run = runFor(current.trackedRun, log.state, context.generation);
          shortLog = (yield* claim(tx, { ...log, run, checkedPromptSession: next.checkedPromptSession }, context, ids[boundaryDraft], held)) ?? shortLog;
        }
        if (manualLog) {
          const prerequisite = ids[drafts.findLastIndex(({ type }) => type !== "timer.prefs.set")];
          const run = runFor(current.trackedRun, manualLog.state, context.generation);
          shortLog = (yield* claim(tx, { ...manualLog, run, checkedPromptSession: next.checkedPromptSession }, context, prerequisite)) ?? shortLog;
        }
        yield* saveTimer(
          tx,
          {
            ...next,
            trackedRun,
            shortLog,
            pending: [...current.pending, ...ids],
            pendingPrefs: drafts.at(-1)?.type === "timer.prefs.set" ? ids.at(-1) : current.pendingPrefs,
          },
          "controller",
        );
      },
      function* (tx) {
        if (!active()) throw new TimerChanged();
        yield* expectTimer(tx, current);
        if ((yield* readCatalogState(tx))?.reset || tracking !== trackingAvailable()) throw new TimerChanged();
        if (tracking && trackerId) {
          const latest = yield* readTrackerAccess(tx, replica, context, trackerId);
          if (JSON.stringify(latest) !== JSON.stringify(access)) throw new TimerChanged();
          if (started && (yield* trackingWorkspace(tx, started.destination.databaseId)) !== started.destination.workspaceId) throw new TimerChanged();
        }
      },
    );
    this.services.wakeSync?.();
  }

  private async reload() {
    const current = await this.readVisible();
    if (this.disposed) return;
    if (current === emptyTimer && this.snapshot !== emptyTimer) {
      this.hide();
      return;
    }
    const { state, prefs, sync } = current;
    const trackerId = state.trackerId;
    const context = sync?.context;
    this.promptAt = undefined;
    if (trackerId && context && this.trackingAvailable() && !current.prompt) {
      const { tracker } = await this.replica.readSnapshot((tx) => readTrackerAccess(tx, this.replica, context, trackerId));
      const schedule = timerPromptSchedule(state, tracker, prefs, this.activityAt(current), current.checkedPromptSession);
      this.promptAt = Math.min(schedule.maxAt ?? Infinity, schedule.idleAt ?? Infinity);
    }
    if (this.disposed) return;
    if (JSON.stringify(this.snapshot) !== JSON.stringify(current)) this.publish(current);
    this.updateClock();
    await this.reconcileAlerts(current);
  }

  private publish(snapshot: TimerSnapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private updateClock() {
    clearTimeout(this.timeout);
    const now = this.now(this.snapshot);
    const { state, enabled } = this.snapshot;
    const next = clock(state, now);
    if (next !== this.time) {
      this.time = next;
      for (const listener of this.clockListeners) listener();
    }
    if (!enabled || !this.foreground || this.disposed || state.status !== "running") return;
    const alarm = phaseAlert(state);
    const untilAlarm = alarm ? Math.max(1, alarm.fireAt - now) : Infinity;
    const untilPrompt = this.promptAt === undefined ? Infinity : Math.max(1, this.promptAt - now);
    const delay = Math.min(untilAlarm, untilPrompt, this.clockListeners.size ? nextClockUpdate(state, now) : Infinity);
    if (Number.isFinite(delay))
      this.timeout = setTimeout(() => {
        const current = this.now(this.snapshot);
        if ((alarm && alarm.fireAt <= current) || (this.promptAt !== undefined && this.promptAt <= current)) {
          void this.refresh().catch(() => {
            if (this.foreground && !this.disposed) this.timeout = setTimeout(() => this.updateClock(), SECOND);
          });
        } else this.updateClock();
      }, delay);
  }

  private async reconcileAlerts(current: TimerSnapshot) {
    const { alerts } = this.services;
    const phase = phaseAlert(current.state);
    const reading = this.readClock();
    const now = this.now(current, reading);
    const next =
      current.enabled && current.prefs.notify && phase && phase.fireAt > now && !current.completions.some(({ id }) => id === phase.id)
        ? current.sync
          ? { ...phase, fireAt: Math.ceil((reading.wallMs + phase.fireAt - now) / SECOND) * SECOND }
          : phase
        : null;
    const scheduled = current.scheduled;
    if (scheduled?.id !== next?.id || scheduled?.fireAt !== next?.fireAt || (!this.armedAlert && next)) {
      if (scheduled && scheduled.id !== next?.id && !current.completions.some(({ id }) => id === scheduled.id)) await alerts.cancelTimerAlert(scheduled.id);
      if (next && this.active()) {
        this.armedAlert = next;
        await alerts.scheduleTimerAlert(next).catch((error: unknown) => {
          this.armedAlert = null;
          throw error;
        });
      } else this.armedAlert = null;
      await this.replica.write(function* (tx) {
        const stored = yield* readTimer(tx);
        if (stored === emptyTimer) return;
        yield* saveTimer(tx, { ...stored, scheduled: next }, "controller");
      });
    }
    const signal = current.signal;
    if (!signal || !this.foreground || this.disposed) return;
    // The durable claim is shared by catch-up, clock ticks and reconciliation.
    const claimed = await this.replica.write(function* (tx) {
      const stored = yield* readTimer(tx);
      if (!stored.enabled || stored.signal?.id !== signal.id) return false;
      yield* saveTimer(tx, { ...stored, signal: null }, "controller");
      return true;
    });
    if (claimed && this.active() && (await alerts.completeTimerAlert(signal)) && this.active()) this.services.phaseEnded(signal);
  }
}
