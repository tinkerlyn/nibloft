import { ConnectionError } from "../../connection/errors";
import type { Replica } from "../../storage";
import { copyStop } from "./copyState";
import { selectionKey } from "./selection";
import type { DatabaseSelection } from "./types";

/** How long after an answer a copy on screen is asked about again, in milliseconds. */
export const liveTiming = {
  interval: 4_000,
  /** With more copies on screen than fit in the interval, they take turns, one at a time: 60 requests a minute at most. */
  spacing: 1_000,
  /** After failures that pass by themselves the pause doubles, up to this. */
  longest: 60_000,
  /** After a lasting one, such as a database over the download limit. */
  stopped: 5 * 60_000,
};
/** Of the time a request took, its pause is at least this many times as long, up to `slowest`. */
const RESTRAINT = 4;
const slowest = 15_000;
/** A copy that gets no answer this often, as something else came between, is loaded again from the start. */
const maxMisses = 3;

export type LiveViewer = {
  /** Checked before each request and before its answer is stored. */
  allowed: (replica: Replica) => boolean;
  /** The copy can't be followed any more (its access ended, or it is no longer kept): load it again, or say why not. */
  lost: () => void;
};
type Outcome = "current" | "superseded" | "unavailable";
type Copy = { selection: DatabaseSelection; viewers: Set<LiveViewer>; due: number; failures: number; misses: number; again?: boolean };
type Dependencies = {
  /** The app is in front, with a connection to the account's server. */
  ready: () => boolean;
  /** Asks for what changed in a copy, and applies it. */
  ask: (selection: DatabaseSelection, controller: AbortController, allowed: LiveViewer["allowed"]) => Promise<Outcome>;
  /** Of a clock that nobody sets. */
  now?: () => number;
};

let holds = 0;
const held = new Set<() => void>();

/** While something is dragged, what is on screen stays as it is. Changes made elsewhere follow when the finger lifts. */
export function holdLive(): () => void {
  if (++holds === 1) for (const tell of held) tell();
  let holding = true;
  return () => {
    if (!holding) return;
    holding = false;
    if (--holds === 0) for (const tell of held) tell();
  };
}

/**
 * Follows the databases and rows on screen: asks for what changed in each every few seconds, while the app is in front and
 * online, and only as long as somebody looks at them. Panes that show the same one share it. One for each account.
 */
export class LiveCopies {
  private readonly copies = new Map<string, Copy>();
  private asking?: { copy: Copy; controller: AbortController };
  private timer?: ReturnType<typeof setTimeout>;
  private resting = false;
  private readonly now: () => number;

  constructor(private readonly dependencies: Dependencies) {
    this.now = dependencies.now ?? (() => performance.now());
  }

  /** `stopped`: its last refresh failed for a lasting reason. */
  watch(selection: DatabaseSelection, viewer: LiveViewer, stopped = false): () => void {
    const key = selectionKey(selection);
    let copy = this.copies.get(key);
    if (!copy) {
      copy = { selection, viewers: new Set(), due: this.now() + (stopped ? liveTiming.stopped : liveTiming.interval), failures: 0, misses: 0 };
      if (!this.copies.size) held.add(this.holdChanged);
      this.copies.set(key, copy);
    }
    const watched = copy;
    watched.viewers.add(viewer);
    this.schedule();
    return () => {
      if (!watched.viewers.delete(viewer) || watched.viewers.size) return;
      this.forget(watched);
      if (this.asking?.copy === watched) this.asking.controller.abort();
      this.schedule();
    };
  }

  /** Something of this database changed on the server just now: its copies are asked about at once, and then as before. */
  soon(databaseId: string) {
    for (const copy of this.copies.values()) {
      if (copy.selection.databaseId !== databaseId || copy.failures || copy.misses) continue;
      if (this.asking?.copy === copy) copy.again = true;
      else copy.due = this.now();
    }
    this.schedule();
  }

  /** The app came to the front or left it, or the connection came or went: stop at once, or catch up once. */
  changed() {
    if (!this.dependencies.ready()) {
      this.resting = true;
      this.asking?.controller.abort();
    } else if (this.resting) {
      this.resting = false;
      for (const copy of this.copies.values()) Object.assign(copy, { due: this.now(), failures: 0 });
    }
    this.schedule();
  }

  private readonly holdChanged = () => {
    if (holds) this.asking?.controller.abort();
    this.schedule();
  };

  private forget(copy: Copy) {
    const key = selectionKey(copy.selection);
    if (this.copies.get(key) !== copy) return false;
    this.copies.delete(key);
    if (!this.copies.size) held.delete(this.holdChanged);
    return true;
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.asking || holds || !this.copies.size) return;
    if (!this.dependencies.ready()) {
      this.resting = true;
      return;
    }
    const next = [...this.copies.values()].reduce((first, copy) => (copy.due < first.due ? copy : first));
    this.timer = setTimeout(() => void this.run(next), Math.max(0, next.due - this.now()));
  }

  private async run(copy: Copy) {
    const controller = new AbortController();
    const started = this.now();
    this.asking = { copy, controller };
    let outcome: Outcome | undefined;
    let failure: unknown;
    try {
      // Something may have changed since the timer was set, without anybody saying so.
      if (!this.dependencies.ready()) controller.abort();
      else outcome = await this.dependencies.ask(copy.selection, controller, (replica) => [...copy.viewers].some(({ allowed }) => allowed(replica)));
    } catch (error) {
      // Something else wrote to the account's copy in the meantime.
      if (error instanceof ConnectionError && error.code === "cancelled") outcome = "superseded";
      else failure = error;
    }
    this.asking = undefined;
    const at = this.now();
    if (outcome === "current") {
      copy.failures = copy.misses = 0;
      const pause = Math.min(slowest, RESTRAINT * (at - started));
      copy.due = copy.again ? at : at + Math.max(liveTiming.interval, liveTiming.spacing * this.copies.size, pause);
      copy.again = false;
    } else if (controller.signal.aborted) copy.due = at;
    else if (failure !== undefined) copy.due = at + this.pauseAfter(failure, ++copy.failures);
    else if (outcome === "superseded" && ++copy.misses < maxMisses) copy.due = at + liveTiming.spacing;
    else if (this.forget(copy)) for (const { lost } of copy.viewers) lost();
    this.schedule();
  }

  private pauseAfter(error: unknown, failures: number) {
    if (copyStop(error)) return liveTiming.stopped;
    const asked = (error instanceof ConnectionError && error.details.retryAfterMs) || 0;
    return Math.max(asked, Math.min(liveTiming.longest, liveTiming.interval * 2 ** failures));
  }
}
