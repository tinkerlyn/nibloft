import type { Replica } from "../../../storage";
import { Queue } from "../../../storage/transaction";
import type { SyncEngine } from "../../../sync";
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
  resume,
  skip,
  start,
  stop,
  type Durations,
  type TimerAlert,
  type TimerMode,
  type TimerState,
} from "./clock";
import { collectCompletions, discardTimerTail, emptyTimer, expectTimer, readTimer, saveTimer, TimerChanged, type TimerSnapshot } from "./store";

type TimerAction =
  | "toggle"
  | "stop"
  | "skip"
  | { mode: TimerMode }
  | { duration: keyof Durations; minutes: number }
  | { autoStart: "autoStartBreaks" | "autoStartFocus"; enabled: boolean };
export function trackedTimer(snapshot: TimerSnapshot) {
  return Boolean(snapshot.server?.trackerId && (snapshot.server.status !== "idle" || snapshot.state.status !== "idle"));
}

type TimerServices = {
  alerts: TimerAlerts;
  now?: () => number;
  phaseEnded: (alert: TimerAlert) => void;
  wakeSync?: () => void;
};

export class TimerController {
  private snapshot = emptyTimer;
  private time = clock(emptyTimer.state, 0);
  private foreground = false;
  private disposed = false;
  private timeout?: ReturnType<typeof setTimeout>;
  private readonly queue = new Queue();
  private readonly listeners = new Set<() => void>();
  private readonly clockListeners = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly replica: Replica,
    private readonly engine: Pick<SyncEngine, "enqueue">,
    private readonly services: TimerServices,
  ) {
    this.unsubscribe = replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => table === "timer_snapshot" && key !== "controller")) void this.refresh().catch(() => undefined);
    });
  }

  private now() {
    return (this.services.now ?? Date.now)();
  }

  getSnapshot = () => this.snapshot;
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
      return Promise.resolve();
    }
    return this.refresh();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timeout);
    this.unsubscribe();
  }

  setEnabled(enabled: boolean) {
    return this.queue.add(async () => {
      if (this.disposed) return;
      await this.replica.write(function* (tx) {
        const current = yield* readTimer(tx);
        if (current.enabled === enabled) return;
        if (!enabled) yield* discardTimerTail(tx, current.pending);
        yield* saveTimer(
          tx,
          {
            ...current,
            enabled,
            pending: [],
            state: reset(current.state, 0),
            server: null,
            disabledSession: enabled ? current.disabledSession : (current.state.sessionStart ?? current.server?.sessionStart ?? current.disabledSession),
            signal: null,
            notice: !enabled && (current.state.status !== "idle" || current.notice === "permissionRefused") ? "disabled" : current.notice,
          },
          "controller",
        );
      });
      await this.reload();
    });
  }

  /** A slow GET may finish after a command receipt. Fence the observation it started from. */
  acceptRemote(state: TimerState, observed: TimerState | null) {
    return this.queue.add(async () => {
      if (this.disposed) return;
      const now = this.now();
      const stopped = await this.replica.write(function* (tx) {
        const current = yield* readTimer(tx);
        if (!current.enabled || current.pending.length || JSON.stringify(current.server) !== JSON.stringify(observed)) return false;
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

  command = (action: TimerAction) =>
    this.queue.add(async () => {
      if (this.disposed || !this.foreground) return;
      try {
        await this.apply(action);
        await this.reload();
      } catch (error) {
        this.publish({ ...this.snapshot, notice: "saveError" });
        throw error;
      }
    });

  private async apply(action?: TimerAction) {
    while (!this.disposed) {
      const current = await this.replica.readSnapshot(readTimer);
      if (!current.enabled || !current.server) return;
      const now = this.now();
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

  private async reload() {
    const current = await this.replica.readSnapshot(readTimer);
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
    const now = this.now();
    const { state, enabled } = this.snapshot;
    const next = clock(state, now);
    if (next !== this.time) {
      this.time = next;
      for (const listener of this.clockListeners) listener();
    }
    if (!enabled || !this.foreground || this.disposed || state.status !== "running") return;
    const alarm = phaseAlert(state);
    const untilAlarm = alarm ? Math.max(1, alarm.fireAt - now) : Infinity;
    const delay = Math.min(untilAlarm, this.clockListeners.size ? nextClockUpdate(state, now) : Infinity);
    if (Number.isFinite(delay))
      this.timeout = setTimeout(() => {
        if (alarm && alarm.fireAt <= this.now()) {
          void this.refresh().catch(() => {
            if (this.foreground && !this.disposed) this.timeout = setTimeout(() => this.updateClock(), SECOND);
          });
        } else this.updateClock();
      }, delay);
  }

  private async reconcileAlerts(current: TimerSnapshot) {
    const { alerts } = this.services;
    const phase = phaseAlert(current.state);
    const next =
      current.enabled && current.prefs.notify && phase && phase.fireAt > this.now() && !current.completions.some(({ id }) => id === phase.id) ? phase : null;
    const scheduled = current.scheduled;
    if (scheduled?.id !== next?.id || scheduled?.fireAt !== next?.fireAt) {
      if (scheduled && scheduled.id !== next?.id && !current.completions.some(({ id }) => id === scheduled.id)) await alerts.cancelTimerAlert(scheduled.id);
      if (next) await alerts.scheduleTimerAlert(next);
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
    if (claimed && (await alerts.completeTimerAlert(signal)) && !this.disposed) this.services.phaseEnded(signal);
  }
}
