import { monotonic } from "./edit/send";

/**
 * What a page says of typing that is not on the server yet (`edit/README.md`, "Unsent edits"). `waiting`: it has not
 * been sent, though it could have been by now. `offline`: this iPad has no connection to send it with.
 */
export type UnsentStatus = "waiting" | "offline";

/** A page's rows that the server has not acknowledged: the first one's sequence, and the last one's with its ID. */
export type UnsentRows = { first: number; last: number; lastId: string };

/**
 * When edits count as late. The sender lets an edit go 2 seconds after the last one, 10 seconds after the oldest at the
 * latest, and the answer takes a moment: with a connection that works, none of these is reached, however long someone
 * types. Offline nothing is on its way, so the oldest edit alone tells.
 */
const LAST_LATE = 5_000;
const OLDEST_LATE = 15_000;
const OFFLINE_LATE = 5_000;
/** The rows are read once in this time at most: they change with every keystroke, and the status in seconds. */
const READ_EVERY = 250;

type Timers = { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realTimers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as never) };

/** The clock and timers of `watchUnsent`, for tests that move their own. */
export type UnsentClock = [now?: () => number, timers?: Timers];

type Source = {
  /** The rows; `null` when the server has everything, and nothing while the page's edits are locked. */
  read: () => Promise<UnsentRows | null | undefined>;
  /** Calls back when the rows can have changed. `lost`: access to them came into question. */
  subscribe: (changed: (lost?: boolean) => void) => () => void;
  offline: () => boolean;
  subscribeOffline: (changed: () => void) => () => void;
};

/**
 * Follows a page's unsent rows. `show` is called with the status as it changes; `sent` is true when it goes because
 * nothing is left to send, never because the rows are locked. Once shown, it stays until then: more typing does not hide
 * it. It only reads what is stored, and asks the server for nothing.
 */
export function watchUnsent(source: Source, show: (status: UnsentStatus | undefined, sent: boolean) => void, ...[now = monotonic, timers = realTimers]: UnsentClock) {
  let stopped = false;
  let shown: UnsentStatus | undefined;
  /** Whether the rows were read since the page opened or its edits were unlocked. */
  let known = false;
  /** The page's rows, and for each last row read, when it was first seen. */
  let rows: UnsentRows | undefined;
  let seen: { sequence: number; at: number }[] = [];
  let editedAt = 0;
  let late = false;
  let reading = false;
  let again = false;
  let lost = 0;
  let dueTimer: unknown;
  let readTimer: unknown;
  let readAt = -Infinity;

  const publish = (status: UnsentStatus | undefined, sent = false) => {
    if (status === shown) return;
    shown = status;
    show(status, sent);
  };
  const check = () => {
    timers.clear(dueTimer);
    if (stopped || !rows) return;
    const offline = source.offline();
    if (!late) {
      const at = offline ? seen[0]!.at + OFFLINE_LATE : Math.min(editedAt + LAST_LATE, seen[0]!.at + OLDEST_LATE);
      const wait = at - now();
      if (wait > 0) {
        dueTimer = timers.set(check, wait);
        return;
      }
      late = true;
    }
    publish(offline ? "offline" : "waiting");
  };
  const forget = () => {
    timers.clear(dueTimer);
    rows = undefined;
    seen = [];
    late = false;
  };
  const take = (value: UnsentRows | null | undefined) => {
    const at = now();
    if (!value) {
      forget();
      known = value === null;
      publish(undefined, known);
      return;
    }
    const newest = seen.at(-1);
    // Rows that were there before are as old as they need to be offline. With a connection they are about to be sent.
    if (!known) seen = [{ sequence: value.last, at: at - OFFLINE_LATE }];
    else if (!newest || value.last > newest.sequence) seen.push({ sequence: value.last, at });
    while (seen.length > 1 && seen[0]!.sequence < value.first) seen.shift();
    if (value.lastId !== rows?.lastId) editedAt = at;
    known = true;
    rows = value;
    check();
  };
  const read = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        readAt = now();
        const began = lost;
        const value = await source.read();
        if (stopped) return;
        if (began === lost) take(value);
        else again = true;
      } while (again);
    } finally {
      reading = false;
    }
  };
  const soon = () => {
    if (readTimer !== undefined) return;
    readTimer = timers.set(() => {
      readTimer = undefined;
      void read().catch(() => undefined);
    }, Math.max(0, readAt + READ_EVERY - now()));
  };
  const stops = [
    source.subscribe((accessLost) => {
      if (accessLost) {
        // Nothing is said of rows that may no longer be read.
        lost++;
        forget();
        known = false;
        publish(undefined);
      }
      soon();
    }),
    source.subscribeOffline(check),
  ];
  void read().catch(() => undefined);
  return () => {
    stopped = true;
    timers.clear(dueTimer);
    timers.clear(readTimer);
    for (const stop of stops) stop();
  };
}
