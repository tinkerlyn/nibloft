import type { MobileCommandOutcome } from "../../../reuse/contracts";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage";
import { advance, defaults, initialState, reset, type Durations, type TimerAlert, type TimerPreferences, type TimerState } from "./clock";
import { readTimerState } from "./wire";

export type TimerNotice = "disabled" | "conflict" | "updated" | "saveError" | "permissionRefused";
export type TimerSnapshot = {
  enabled: boolean;
  state: TimerState;
  server: TimerState | null;
  prefs: TimerPreferences;
  pending: string[];
  durations: Partial<Durations>;
  disabledSession?: number;
  notice?: TimerNotice;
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
  yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sent')", [
    JSON.stringify(ids),
  ]);
}

export function* receiveTimerOutcome(tx: WriteTransaction, id: string, now: number, outcome?: MobileCommandOutcome): Task<void> {
  if (outcome?.outcome !== "applied") {
    yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [id]);
  }
  const current = yield* readTimer(tx);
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
