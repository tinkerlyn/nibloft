import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";
import { t, type DatabaseProperty } from "@nibloft/shared";
import type { ComputedCell, ComputedCells, EvaluationRow } from "@nibloft/shared/server/database-evaluation";
import { HttpError } from "./http.js";

/*
 * Reading a database computes the formulas of all its rows, and one thread serves everybody. Each cell has an allowance
 * (packages/shared/src/formula-work.ts), but thousands of rows can still take minutes. Such a read takes turns with the
 * other requests: after a short while it gives way, and is then run again from its start. What it had computed is kept,
 * and used again for the cells whose row, linked rows and columns are still the same, so that each run gets further.
 *
 * Every run reads the database anew, without a pause, inside its own transaction if it has one. The answer is that of the
 * last run: it never mixes values from before and after a change. Reads that don't take long run once, as they are.
 */

/**
 * How long a first run may compute, or if others are waiting for their next one; and a later run, which computes for at
 * least as long as it took to load.
 */
const FIRST_RUN_MS = 400;
const FIRST_RUN_WAITING_MS = 50;
const RUN_MS = 150;
const LONGEST_RUN_MS = 400;
/** Between two runs, others get at least this long, and up to as long as the run took while they have work to do. */
const PAUSE_MS = 10;
/** Units to compute between two looks at the clock (about 0.1 ms), and what a cell takes besides its formula. */
const LOOK_AFTER = 100_000;
const PER_CELL = 500;
/**
 * Longest text all formulas of an answer may give together: going through it, or writing it out, holds up others too.
 * Beyond, the answer has a message in place of every formula: a table is never refused for them, so they can be changed.
 */
const MAX_ANSWER_TEXT = 30_000_000;

class GiveWay extends Error {}
class TooMuchText extends Error {}

interface KeptRow {
  stamp: string;
  cells: Map<string, ComputedCell & { reads?: RelatedRead[] }>;
}
type RelatedRead = [databaseId: string, rowId: string, property: DatabaseProperty];
type ReadRelated = (...read: RelatedRead) => void;

/** What the runs of one read have computed. */
class Kept {
  /** All runs compute with the same time: a formula can read it, and a device is told which it was. */
  readonly now = Date.now();
  readonly tables = new Map<string, { stamp: string; rows: Map<string, KeptRow> }>();
}

class Run {
  private started = performance.now();
  private until: number | undefined;
  private units = 0;
  private text = 0;

  constructor(
    readonly kept: Kept | undefined,
    /** Compute no formula: together they give too much text. */
    readonly without = false,
    private readonly first = FIRST_RUN_MS,
  ) {}

  /** A cell of the answer. */
  add({ value }: ComputedCell) {
    if (value?.kind === "text") this.text += value.value.length;
    else if (value?.kind === "list") for (const item of value.value) this.text += item.length + 3;
    if (this.text > MAX_ANSWER_TEXT) throw new TooMuchText();
  }

  /** A cell that was computed and kept: the only moment to give way, so that every run gets further. */
  computed(cell: ComputedCell, units: number) {
    this.add(cell);
    this.units += units + PER_CELL;
    if (this.units < LOOK_AFTER) return;
    this.units = 0;
    const now = performance.now();
    this.until ??= now + (this.kept ? Math.min(Math.max(RUN_MS, now - this.started), LONGEST_RUN_MS) : this.first);
    if (now >= this.until) throw new GiveWay();
  }
}

const running = new AsyncLocalStorage<Run>();

/** Requests that wait for their next run, one after the other. */
let line: Promise<unknown> = Promise.resolve();
let waiting = 0;
async function pause(ran: number) {
  const until = performance.now() + ran;
  let busy: number;
  do {
    const before = performance.eventLoopUtilization();
    await new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS));
    busy = performance.eventLoopUtilization(before).utilization;
  } while (busy > 0.5 && performance.now() < until);
}

/**
 * Runs `read`, which computes formulas, taking turns with other requests if it takes long. It must be synchronous, and
 * fit to be started over: what it writes must be in a transaction of its own. It stops if whoever sent `req` has left.
 */
export async function inTurns<T>(read: () => T, req?: { raw: IncomingMessage }): Promise<T> {
  // Inside another one, it is that one that is started over.
  if (running.getStore()) return read();
  let without = false;
  const again = (error: unknown) => {
    if (error instanceof TooMuchText) without = true;
    else if (!(error instanceof GiveWay)) throw error;
  };
  const first = waiting ? FIRST_RUN_WAITING_MS : FIRST_RUN_MS;
  // Several that arrive together would otherwise start right after each other.
  if (waiting) await pause(first);
  try {
    return running.run(new Run(undefined, false, first), read);
  } catch (error) {
    again(error);
  }
  waiting++;
  try {
    await pause(first);
    const kept = new Kept();
    for (;;) {
      let started = 0;
      const run = line.then(() => {
        if (req?.raw.socket?.destroyed) throw new HttpError(499, "gone", t("error.internal"));
        started = performance.now();
        return running.run(new Run(kept, without), read);
      });
      const next = () => (started ? pause(performance.now() - started) : undefined);
      line = run.then(next, next);
      try {
        return await run;
      } catch (error) {
        again(error);
      }
    }
  } finally {
    waiting--;
  }
}

/** The time for formulas and what is told about them: the same for all runs of a read. */
export const turnNow = () => running.getStore()?.kept?.now ?? Date.now();

/** Whether this is a later run of a read: what counts once for it has been counted. */
export const startedOver = () => running.getStore()?.kept !== undefined;

export const stampOf = (value: unknown) => hash("sha1", JSON.stringify(value), "base64");

/**
 * The cells of a database, for the evaluator: computed ones are kept for the next run, if there is one. `stamp` stands
 * for everything they depend on besides their row; `rowStamp` for the row, before its formulas are computed. Undefined
 * outside `inTurns`, where nothing can be started over.
 */
export function computedCells(
  table: string,
  stamp: () => string,
  rowStamp: (row: EvaluationRow) => string,
  readRelated?: ReadRelated,
): { cells?: ComputedCells; readRelated?: ReadRelated } {
  const run = running.getStore();
  if (!run) return { readRelated };
  const { kept } = run;
  if (run.without) return { cells: { known: () => ({ value: { kind: "error", value: t("error.formulasTooLong") } }), keep: () => {} }, readRelated };
  if (!kept) return { cells: { known: () => undefined, keep: (_row, _id, cell, units) => run.computed(cell, units) }, readRelated };

  const current = stamp();
  let saved = kept.tables.get(table);
  if (saved?.stamp !== current) kept.tables.set(table, (saved = { stamp: current, rows: new Map() }));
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
          if (cell) run.add(cell);
          return cell;
        },
        keep(row, propertyId, cell, units) {
          rowOf(row).cells.set(propertyId, cell);
          run.computed(cell, units);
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
        run.add(cell);
        return cell;
      },
      keep(row, propertyId, cell, units) {
        const reads = noting.pop()!;
        rowOf(row).cells.set(propertyId, reads.size ? { ...cell, reads: [...reads.values()] } : cell);
        run.computed(cell, units);
      },
    },
    readRelated: note,
  };
}
