import type { Binding, Row, SqlConnection } from "./driver";
import { classify } from "./errors";

export interface Change {
  readonly table: string;
  readonly key?: string;
}

export type WriteResult = Awaited<ReturnType<SqlConnection["run"]>>;
const step = Symbol("replica SQL step");
type Step = { [step]: () => Promise<unknown> };
export type Task<T> = Generator<Step, T, unknown>;

export interface ReadTransaction {
  all<T extends Row>(sql: string, args?: readonly Binding[]): Task<T[]>;
}

export interface WriteTransaction extends ReadTransaction {
  run(change: Change, sql: string, args?: readonly Binding[]): Task<WriteResult>;
}

interface StorageTransaction extends WriteTransaction {
  runInternal(change: Change, sql: string, args?: readonly Binding[]): Task<WriteResult>;
  invalidate(change: Change): void;
  hasDataChanges: boolean;
  commitGuards?: (() => void)[];
}

const writers = new WeakMap<WriteTransaction, StorageTransaction>();

export function storageTransaction(tx: WriteTransaction): StorageTransaction {
  const internal = writers.get(tx);
  if (!internal) throw new TypeError("Expected an active replica write transaction.");
  return internal;
}

/** For cleanup racing synchronous, non-SQLite writes. Throw to roll back. */
export function guardCommit(tx: WriteTransaction, check: () => undefined) {
  (storageTransaction(tx).commitGuards ??= []).push(check);
}

/**
 * Runs `work` between two statements of a write, in the turn that asks for it and outside the callback: `work` may start
 * calls of the replica, and must not wait for them (a write comes behind this one). If it throws, the write rolls back.
 */
export function* betweenStatements<T>(work: () => T): Task<T> {
  return (yield { [step]: async () => work() }) as T;
}

export function checkReadStatement(sql: string) {
  // The reader connection enforces query_only, including for WITH RECURSIVE.
  // Limit requests to prepared query forms so connection-control SQL is absent.
  if (!/^\s*(SELECT|WITH)\b/i.test(sql) || /[;\0]/.test(sql)) {
    throw new Error("Expected one replica query with bound values.");
  }
}

function featureTarget(sql: string): string {
  const target = /^\s*(?:(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+([a-z_][a-z0-9_]*)(?=\s|\(|$)/i.exec(sql)?.[1];
  if (!target || /[;\0]/.test(sql)) throw new Error("Expected one replica mutation with a bare table name and bound values.");
  return target.toLowerCase();
}

const internalTables = new Set(["document_updates", "document_snapshots"]);

export function transactionContext(db: SqlConnection, changed: (change: Change) => void, writer: true): WriteTransaction;
export function transactionContext(db: SqlConnection, changed: (change: Change) => void, writer?: false): ReadTransaction;
export function transactionContext(db: SqlConnection, changed: (change: Change) => void, writer = false): ReadTransaction | WriteTransaction {
  const read: ReadTransaction = {
    *all<T extends Row>(sql: string, args?: readonly Binding[]): Task<T[]> {
      checkReadStatement(sql);
      return (yield {
        [step]: async () => {
          // A CTE can end in DML. Protect in-transaction reads with the same
          // SQLite setting as the separate reader, then restore writer mode.
          if (!writer || !/^\s*WITH\b/i.test(sql)) return db.all<T>(sql, args);
          await db.exec("PRAGMA query_only = ON");
          try {
            return await db.all<T>(sql, args);
          } finally {
            await db.exec("PRAGMA query_only = OFF");
          }
        },
      }) as T[];
    },
  };
  if (!writer) return read;
  const internal: StorageTransaction = {
    ...read,
    invalidate: changed,
    hasDataChanges: false,
    *run(change, sql, args) {
      const target = featureTarget(sql);
      if (target !== change.table || target.startsWith("replica_") || target.startsWith("sqlite_") || internalTables.has(target)) {
        throw new Error("Use the owning storage API to mutate a replica system table.");
      }
      return yield* internal.runInternal(change, sql, args);
    },
    *runInternal(change, sql, args) {
      const result = (yield { [step]: () => db.run(sql, args) }) as WriteResult;
      if (result.changes) {
        changed(change);
        if (change.table !== "replica_cursors") internal.hasDataChanges = true;
      }
      return result;
    },
  };
  const tx = { all: read.all, run: internal.run };
  writers.set(tx, internal);
  return tx;
}

export async function executeTask<T>(task: Task<T>, resume: <V>(fn: () => V) => V, betweenSteps?: () => Promise<void>): Promise<T> {
  try {
    let next = resume(() => task.next());
    while (!next.done) {
      if (!next.value || !(step in next.value)) throw new Error("Expected a replica SQL step.");
      // SQLITE_FULL can roll back inside SQLite. Never run more SQL steps
      // from the callback after a driver error.
      const value = await next.value[step]();
      if (betweenSteps) await betweenSteps();
      next = resume(() => task.next(value));
    }
    return next.value;
  } catch (error) {
    // Let synchronous finally blocks run without executing yielded SQL.
    try {
      resume(() => task.return(undefined as T));
    } catch (cleanupError) {
      throw new AggregateError([classify(error), cleanupError], "Replica callback and cleanup both failed.");
    }
    throw classify(error);
  }
}

export class Queue {
  #tail: Promise<unknown> = Promise.resolve();

  add<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  drain(): Promise<unknown> {
    return this.#tail;
  }
}
