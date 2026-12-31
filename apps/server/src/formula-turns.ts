import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { t, type DatabaseProperty } from "@nibloft/shared";
import type { ComputedCell, ComputedCells, EvaluationRow, TakenWork } from "@nibloft/shared/server/database-evaluation";
import { HttpError } from "./http.js";

/*
 * Reading a database computes the formulas of all its rows, and one thread serves everybody. Each cell has an allowance
 * (packages/shared/src/formula-work.ts), but thousands of rows can still take minutes, and many people can read at once.
 * So all these reads go through one queue (Turns), which leaves time for other requests between them:
 *
 * - A read runs at once if the queue is empty and has nothing to make up for. Most do, and are done after that one run.
 * - Otherwise it waits for its turn. A read that has just come is fresh: most are quick, so these go first, with a short
 *   run each. One that computes for longer gives way, and is later run again from its start. What it had computed is
 *   kept, and used again for the cells whose row, linked rows and columns are still the same, so that each run gets
 *   further. After a few turns of fresh reads there is one of a begun read, however many fresh ones come.
 * - Both go round by whose read it is: a person's, or a public link's, whoever looks at it. A turn of fresh reads goes on
 *   with others of the same person while they are quick, as when a page shows many databases. Begun ones of a person are
 *   finished one by one.
 *
 * Every run asks for access first, then reads the database anew, without a pause, inside its own transaction if it has
 * one. The answer is that of the last run: it never mixes values from before and after a change, and nobody gets one
 * they may no longer have.
 */

export const TURN_LIMITS = {
  /**
   * How long a run may compute after loading, in milliseconds: one that didn't have to wait; the first of a read that
   * did; and later ones, at least as long as it took to load, up to the longest.
   */
  firstRun: 400,
  freshRun: 50,
  run: 150,
  longestRun: 400,
  /** Turns of fresh reads for each of a begun one, if both wait. */
  freshTurns: 4,
  /** How long to wait for the next fresh read after one, before a begun one goes on: who asks one by one is soon back. */
  linger: 25,
  /** After runs of this long, others get a pause: at least this short, and up to as long as the runs while they need it. */
  owed: 50,
  pause: 10,
  /** Units to compute between two looks at the clock (about 0.1 ms). */
  lookAfter: 100_000,
  /**
   * A read ends after this many runs (5 minutes of work or more), or when all it had computed was of no use this many
   * times, since a column or the like had changed.
   */
  runs: 2_000,
  lost: 20,
  /** Reads that may wait for one person or public link, and requests that may wait for the same answer of a link. */
  waiting: 100,
  sharing: 1_000,
};
/** What a cell takes besides its formula, in units. */
const PER_CELL = 500;
/**
 * Longest text all formulas of an answer may give together: going through it, or writing it out, holds up others too.
 * Beyond, the answer has a message in place of every formula, so that the table opens and they can be changed.
 */
const MAX_ANSWER_TEXT = 30_000_000;

class GiveWay extends Error {}
class TooMuchText extends Error {}

/** A refusal that says when to ask again. */
export class TryAgain extends HttpError {
  constructor(status: 429 | 503, message: string, seconds: number) {
    super(status, status === 429 ? "too_many_requests" : "try_again", message, { retryAfter: seconds });
  }
}
const tooManyWaiting = () => new TryAgain(429, t("error.readsWaiting"), 5);
const stopping = () => new TryAgain(503, t("error.readsWaiting"), 5);

/** Why an answer has a message in place of its formulas. */
export type Withheld = "text" | "long";
const messageOf = (withheld: Withheld) => t(withheld === "text" ? "error.formulasTooLong" : "error.formulasTakeLong");
const refusalOf = (withheld: Withheld) =>
  withheld === "text" ? new HttpError(422, "formulas_too_long", messageOf(withheld)) : new TryAgain(503, messageOf(withheld), 60);

/**
 * What the cells are for. "published" ones decide which rows a public link shows: they are never withheld. Each has its
 * own kept cells, and its own count of the text.
 */
export type Pass = "answer" | "published" | "clock" | "device";

interface KeptRow {
  stamp: string;
  cells: Map<string, ComputedCell & { reads?: RelatedRead[] }>;
}
type RelatedRead = [databaseId: string, rowId: string, property: DatabaseProperty, from: string];
type ReadRelated = (...read: RelatedRead) => void;

/** What the runs of one read have computed. */
class Kept {
  readonly tables = new Map<string, { stamp: string; rows: Map<string, KeptRow> }>();
  /** How often a table had to be computed again from nothing. */
  lost = 0;
}

class Run {
  private started = performance.now();
  private until: number | undefined;
  private units = 0;
  private text = new Map<Pass, number>();

  constructor(
    /** All runs of a read compute with the time it was asked for: a formula can read it, and a device is told it. */
    readonly now: number,
    private readonly time: (loading: number) => number,
    readonly kept?: Kept,
    readonly again = false,
    readonly withheld?: Withheld,
  ) {}

  /** A cell of the answer. */
  add(pass: Pass, { value }: ComputedCell) {
    let text = this.text.get(pass) ?? 0;
    if (value?.kind === "text") text += value.value.length;
    else if (value?.kind === "list") for (const item of value.value) text += item.length + 3;
    else return;
    this.text.set(pass, text);
    if (text > MAX_ANSWER_TEXT) throw new TooMuchText();
  }

  /** A cell that was computed and kept: the only moment to give way, so that every run gets further. */
  computed(pass: Pass, cell: ComputedCell, units: number) {
    this.add(pass, cell);
    this.units += units + PER_CELL;
    if (this.units < TURN_LIMITS.lookAfter) return;
    this.units = 0;
    const now = performance.now();
    this.until ??= now + this.time(now - this.started);
    if (now >= this.until) throw new GiveWay();
  }
}

const running = new AsyncLocalStorage<Run>();

export interface Asked<A, T> {
  /** Whose read it is: all those of a person, or of a public link, take turns with each other. */
  owner: string;
  /** Whether it may still be answered. Asked at the start of every run, and before joining others: it must be quick. */
  access: () => A;
  /**
   * Must be synchronous, and fit to be started over: what it writes belongs in a transaction of its own, and what counts
   * once is counted if (!startedOver()).
   */
  read: (access: A) => T;
  /** Whether nobody waits for the answer any more. */
  gone?: () => boolean;
  /** Reads of the owner with the same name have the same answer for whoever has access: they are computed together. */
  same?: string;
  /** For which reasons the answer may have a message in place of its formulas. Otherwise the read is refused. */
  without?: readonly Withheld[];
  /** Never refused because others wait: the answer to a change that is saved already, or what a link needs for its files. */
  always?: boolean;
}

interface Waiter extends Pick<Asked<unknown, unknown>, "access" | "read" | "gone"> {
  /** Runs something as the request it came with: its language, its token, its plugin. */
  context: <R>(run: () => R) => R;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** A read that waits, with all the requests it will answer. */
interface Job {
  now: number;
  waiters: Waiter[];
  same?: string;
  without: readonly Withheld[];
  kept: Kept;
  runs: number;
  withheld?: Withheld;
}

/** Reads that wait, by whose they are, in the order of their turns. */
class Line {
  private readonly lists = new Map<string, { jobs: Job[]; newest: boolean }>();

  get size() {
    return this.lists.size;
  }
  count(owner: string) {
    return this.lists.get(owner)?.jobs.length ?? 0;
  }
  add(owner: string, job: Job) {
    const list = this.lists.get(owner);
    if (list) list.jobs.push(job);
    else this.lists.set(owner, { jobs: [job], newest: true });
  }
  /** Whose turn it is: they go to the end of the round. */
  next(): string {
    const [owner, list] = this.lists.entries().next().value!;
    this.lists.delete(owner);
    this.lists.set(owner, list);
    return owner;
  }
  oldest(owner: string): Job {
    return this.lists.get(owner)!.jobs[0]!;
  }
  /**
   * The newest and the oldest in turn: what somebody asked for last is what they look at, even if much else of theirs
   * waits, and what they asked for first has its turn too.
   */
  takeEither(owner: string): Job {
    const list = this.lists.get(owner)!;
    const job = list.newest ? list.jobs.at(-1)! : list.jobs[0]!;
    list.newest = !list.newest;
    this.remove(owner, job);
    return job;
  }
  remove(owner: string, job: Job) {
    const { jobs } = this.lists.get(owner)!;
    jobs.splice(jobs.indexOf(job), 1);
    if (!jobs.length) this.lists.delete(owner);
  }
  clear(): Job[] {
    const all = [...this.lists.values()].flatMap(({ jobs }) => jobs);
    this.lists.clear();
    return all;
  }
}

/** The queue. A server has one. */
export class Turns {
  /** Not run yet. */
  private readonly fresh = new Line();
  /** Of each person only the first is run, until it is done: what they compute is kept in memory. */
  private readonly begun = new Line();
  /** Turns of fresh reads since the last one of a begun read. */
  private freshTurns = 0;
  private readonly same = new Map<string, Job>();
  private working = false;
  private closed = false;
  private endPause: (() => void) | undefined;
  private endLinger: (() => void) | undefined;
  /** How long runs have kept others waiting, less the time since. */
  private owed = 0;
  private ended = 0;

  async ask<A, T>(asked: Asked<A, T>): Promise<T> {
    const job = { now: Date.now(), without: asked.without ?? [], kept: new Kept() };
    let withheld: Withheld | undefined;
    // While the server stops, the answers to saved changes still leave if they are quick.
    const atOnce = this.closed || (!this.working && this.debt() < TURN_LIMITS.owed);
    if (atOnce) {
      try {
        return this.run(new Run(job.now, () => TURN_LIMITS.firstRun), () => asked.read(asked.access()));
      } catch (error) {
        if (error instanceof TooMuchText) withheld = withhold(job, "text");
        else if (!(error instanceof GiveWay)) throw error;
      }
      if (this.closed) throw stopping();
    } else asked.access();
    return new Promise<T>((resolve, reject) => {
      const waiter = { access: asked.access, read: asked.read, gone: asked.gone, context: AsyncLocalStorage.snapshot(), resolve, reject } as Waiter;
      const same = asked.same === undefined ? undefined : `${asked.owner}\n${asked.same}`;
      const found = same === undefined ? undefined : this.same.get(same);
      if (found) {
        if (found.waiters.length >= TURN_LIMITS.sharing && !asked.always) throw tooManyWaiting();
        found.waiters.push(waiter);
        return;
      }
      if (this.fresh.count(asked.owner) + this.begun.count(asked.owner) >= TURN_LIMITS.waiting && !asked.always) throw tooManyWaiting();
      const waiting: Job = { ...job, withheld, same, waiters: [waiter], runs: atOnce ? 1 : 0 };
      if (same !== undefined) this.same.set(same, waiting);
      (atOnce ? this.begun : this.fresh).add(asked.owner, waiting);
      if (!atOnce) this.endLinger?.();
      void this.work();
    });
  }

  /** Ends all that waits: the server stops. */
  close() {
    this.closed = true;
    for (const { waiters } of [...this.fresh.clear(), ...this.begun.clear()]) for (const waiter of waiters) waiter.reject(waiter.context(stopping));
    this.same.clear();
    this.endPause?.();
    this.endLinger?.();
  }

  private async work() {
    if (this.working) return;
    this.working = true;
    try {
      while (this.fresh.size || this.begun.size) {
        if (this.debt() >= TURN_LIMITS.owed) await this.pause();
        const more = this.freshTurns < TURN_LIMITS.freshTurns;
        if (this.freshTurns && more && !this.fresh.size) await this.linger();
        if (this.fresh.size && (more || !this.begun.size)) this.freshTurn();
        else if (this.begun.size) this.begunTurn();
      }
    } finally {
      this.working = false;
    }
  }

  private freshTurn() {
    this.freshTurns++;
    const owner = this.fresh.next();
    const until = performance.now() + TURN_LIMITS.freshRun;
    do {
      const job = this.fresh.takeEither(owner);
      if (!this.turn(job)) this.begun.add(owner, job);
    } while (this.fresh.count(owner) && performance.now() < until);
  }

  private begunTurn() {
    this.freshTurns = 0;
    const owner = this.begun.next();
    const job = this.begun.oldest(owner);
    if (this.turn(job)) this.begun.remove(owner, job);
  }

  /** Runs a read once more, and answers all who wait for it if that was enough. */
  private turn(job: Job): boolean {
    const done = this.answered(job);
    if (done && job.same !== undefined) this.same.delete(job.same);
    return done;
  }

  private answered(job: Job): boolean {
    const fail = (error: unknown) => {
      for (const waiter of job.waiters) waiter.reject(error);
      return true;
    };
    if (!job.withheld && (job.runs >= TURN_LIMITS.runs || job.kept.lost > TURN_LIMITS.lost)) {
      try {
        job.withheld = withhold(job, "long");
      } catch (error) {
        return fail(error);
      }
    }
    const fresh = job.runs++ === 0;
    // Whoever has left, or lost access, doesn't get the answer: then it is computed for the next one, if there is.
    while (job.waiters.length) {
      const waiter = job.waiters[0]!;
      let admitted = false;
      try {
        const answer = waiter.context(() => {
          if (waiter.gone?.()) throw new HttpError(499, "gone", t("error.internal"));
          const time = fresh ? () => TURN_LIMITS.freshRun : (loading: number) => Math.min(Math.max(TURN_LIMITS.run, loading), TURN_LIMITS.longestRun);
          return this.run(new Run(job.now, time, job.kept, !fresh, job.withheld), () => {
            const access = waiter.access();
            admitted = true;
            return waiter.read(access);
          });
        });
        waiter.resolve(answer);
        for (const other of job.waiters.slice(1)) {
          try {
            other.context(other.access);
            other.resolve(answer);
          } catch (error) {
            other.reject(error);
          }
        }
        return true;
      } catch (error) {
        if (!admitted) {
          job.waiters.shift();
          waiter.reject(error);
          continue;
        }
        if (error instanceof GiveWay) return false;
        if (!(error instanceof TooMuchText)) return fail(error);
        try {
          job.withheld = withhold(job, "text");
          return false;
        } catch (refusal) {
          return fail(refusal);
        }
      }
    }
    return true;
  }

  private run<T>(run: Run, read: () => T): T {
    const started = performance.now();
    this.owed = this.debt();
    try {
      return running.run(run, read);
    } finally {
      this.ended = performance.now();
      this.owed += this.ended - started;
    }
  }

  private debt() {
    return Math.max(0, this.owed - (performance.now() - this.ended));
  }

  private async linger() {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, TURN_LIMITS.linger);
      this.endLinger = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.endLinger = undefined;
  }

  private async pause() {
    const until = performance.now() + this.debt();
    let busy: number;
    do {
      const before = performance.eventLoopUtilization();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TURN_LIMITS.pause);
        this.endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      busy = performance.eventLoopUtilization(before).utilization;
    } while (busy > 0.5 && performance.now() < until && !this.closed);
    this.endPause = undefined;
    this.owed = 0;
  }
}

function withhold(job: Pick<Job, "without" | "withheld">, reason: Withheld): Withheld {
  // Even without them it was too much: what decides on published rows.
  if (job.withheld || !job.without.includes(reason)) throw refusalOf(reason);
  return reason;
}

/** The time for formulas, filters and what is told about them: the same for all runs of a read. */
export const turnNow = () => running.getStore()?.now ?? Date.now();

/** Whether formulas are computed in a read of the queue, and not in what holds up others for as long as it takes. */
export const inTurn = () => running.getStore() !== undefined;

/**
 * What holds up others for as long as its formulas take. In tests, computing them outside a read is an error, so that a
 * new route that forgets app.reads is noticed; `computingOutside` marks what does so knowingly.
 */
export const outsideReads = { forbidden: false };
/**
 * Told what each computed cell took, the cell itself included, with a name for its column (columnName). Stops all of it
 * by throwing.
 */
export type Spend = (taken: TakenWork, column: string) => void;
export const columnName = (table: string, propertyId: string) => `${table}\n${propertyId}`;
let outside: { spend?: Spend } | undefined;
export function computingOutside<T>(compute: () => T, spend?: Spend): T {
  const before = outside;
  outside = { spend };
  try {
    return compute();
  } finally {
    outside = before;
  }
}

/** Whether this is a later run of a read: what counts once for it has been counted. */
export const startedOver = () => running.getStore()?.again === true;

/** Whether this answer has a message in place of its formulas: nothing may be decided by them then. */
export const formulasWithheld = () => running.getStore()?.withheld;

/** Refuses what would need the formulas of an answer that has none. */
export function requireFormulas() {
  const withheld = formulasWithheld();
  if (withheld) throw refusalOf(withheld);
}

export const stampOf = (value: unknown) => hash("sha1", JSON.stringify(value), "base64");

/**
 * The cells of a database, for the evaluator: computed ones are kept for the next run, if there is one. `table` names
 * them among those of the pass, `stamp` stands for everything they depend on besides their row, and `rowStamp` for the
 * row, before its formulas are computed. Undefined outside a turn, where nothing can be started over.
 */
export function computedCells(
  pass: Pass,
  table: string,
  stamp: () => string,
  rowStamp: (row: EvaluationRow) => string,
  readRelated?: ReadRelated,
): { cells?: ComputedCells; readRelated?: ReadRelated } {
  const run = running.getStore();
  if (!run) {
    if (outsideReads.forbidden && !outside) throw new Error("Formulas are computed outside a read of the queue: see app.reads (database-reads.ts).");
    const spend = outside?.spend;
    return { cells: spend && { known: () => undefined, keep: (_row, id, _cell, units, days) => spend({ units: units + PER_CELL, days }, columnName(table, id)) }, readRelated };
  }
  const { kept, withheld } = run;
  if (withheld && pass !== "published") return { cells: { known: () => ({ value: { kind: "error", value: messageOf(withheld), limit: true } }), keep: () => {} }, readRelated };
  if (!kept) return { cells: { known: () => undefined, keep: (_row, _id, cell, units) => run.computed(pass, cell, units) }, readRelated };

  const current = stamp();
  const name = `${pass}\n${table}`;
  let saved = kept.tables.get(name);
  if (saved?.stamp !== current) {
    if (saved?.rows.size) kept.lost++;
    kept.tables.set(name, (saved = { stamp: current, rows: new Map() }));
  }
  const { rows } = saved;
  const seen = new Map<EvaluationRow, KeptRow>();
  const rowOf = (row: EvaluationRow) => {
    let found = seen.get(row);
    if (!found) {
      const stamp = rowStamp(row);
      found = rows.get(row.id);
      if (found?.stamp !== stamp) rows.set(row.id, (found = { stamp, cells: new Map() }));
      seen.set(row, found);
    }
    return found;
  };
  if (!readRelated)
    return {
      cells: {
        known(row, propertyId) {
          const cell = rowOf(row).cells.get(propertyId);
          if (cell) run.add(pass, cell);
          return cell;
        },
        keep(row, propertyId, cell, units) {
          rowOf(row).cells.set(propertyId, cell);
          run.computed(pass, cell, units);
        },
      },
    };
  // What the cells being computed have read: a cell can compute another one, and has then read the same.
  const noting: Map<string, RelatedRead>[] = [];
  const note: ReadRelated = (...read) => {
    readRelated(...read);
    const [databaseId, rowId, property] = read;
    for (const reads of noting) reads.set(`${databaseId}\n${rowId}\n${property.id}`, read);
  };
  return {
    cells: {
      known(row, propertyId) {
        const cell = rowOf(row).cells.get(propertyId);
        if (!cell) {
          noting.push(new Map());
          return undefined;
        }
        cell.reads?.forEach((read) => note(...read));
        run.add(pass, cell);
        return cell;
      },
      keep(row, propertyId, cell, units) {
        const reads = noting.pop()!;
        rowOf(row).cells.set(propertyId, reads.size ? { ...cell, reads: [...reads.values()] } : cell);
        run.computed(pass, cell, units);
      },
    },
    readRelated: note,
  };
}
