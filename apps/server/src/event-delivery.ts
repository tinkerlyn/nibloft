import { AsyncResource } from "node:async_hooks";
import type { DeliveryReason, GivenUpDelivery } from "@nibloft/shared";
import type { ChangeContext, ChangeSource, RowEvent } from "@nibloft/shared/row-events";
import { and, desc, eq, inArray, lt, lte, notExists, sql } from "drizzle-orm";
import { newOperation } from "./change-context.js";
import type { Db, DbLike } from "./db/index.js";
import { eventDeliveries, events } from "./db/schema.js";
import { stepAfter, whileReacting } from "./event-depth.js";
import { eventHandlers, type EventHandler } from "./event-handlers.js";
import { eventForPerson, type PersonalEvent } from "./event-readers.js";

/**
 * The second half of events (the first: event-handlers.ts): a worker takes one line at a time, for a limited time, runs its
 * handler and marks it done. A server that stops in between takes the line again once that time is over, so a handler runs
 * at least once. What it changes in Nibloft it changes once: with the change it stores that it was made (`once`).
 *
 * Every step is a short transaction of its own, and none is open while a handler waits for something.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** After each failure the wait before the next attempt: ten attempts in a day. After the last one the line is given up. */
const WAITS = [10 * SECOND, MINUTE, 5 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 8 * HOUR];
export const MAX_ATTEMPTS = WAITS.length + 1;
const PARALLEL = 4;
const SECONDS = 60;
/** New lines wake the worker. This is for the others: a wait that is over, a line left behind by a stop. */
const LOOK_EVERY = 5 * SECOND;
const STOP_WITHIN = 5 * SECOND;
/** Of the JSON that `once` keeps: enough for a few ids. */
const MAX_RESULT = 2000;

/** What isn't a change of a row, as `announceEvent` was given it. */
export interface OtherEvent {
  id: number;
  at: number;
  kind: string;
  pageId: string | null;
  actorId: string | null;
  depth: number;
  content: unknown;
}

/** What a handler is given. */
export interface Delivery<Decision = unknown> {
  /** Which event it is, without what it holds. */
  event: Pick<OtherEvent, "id" | "at" | "kind" | "pageId" | "actorId" | "depth">;
  /**
   * What the handler decided when the event was written. A version of it from before an update of the server can come, too.
   * Nobody's rights are applied to it: not for a text that a person gets.
   */
  decision: Decision;
  /** 1 for the first. */
  attempt: number;
  /**
   * The same at each attempt, and never that of another delivery, not even after a backup was restored: for receivers outside,
   * and for the Idempotency-Key of Nibloft's own API.
   */
  key: string;
  /** Ends when the time of this attempt is over. Give it to whatever is waited for. */
  signal: AbortSignal;
  /**
   * The event as this person may know of it now, or null if they are not to be told. The only way to a person: rights,
   * hidden columns and related rows are taken care of.
   */
  forPerson: (userId: string) => PersonalEvent | null;
  /** All of it, whoever may read it. For work whose rights are checked elsewhere, never for a text that a person gets. */
  unfiltered: () => RowEvent | OtherEvent;
  /**
   * Changes something in Nibloft, once for each `effect`, however often the handler runs. The change and the note that it
   * was made are one transaction. Gives what `write` gave when it was done, now or at an earlier attempt, as JSON makes it:
   * the id of a new row, for a later step. That is kept with the delivery, so no more than a few ids.
   */
  once: <T>(effect: string, write: (tx: DbLike) => T) => T;
  /** `once` for a transaction of somebody else, which has to be open: false if it was done before. */
  claim: (tx: DbLike, effect: string) => boolean;
  /**
   * For changes of rows: `recordChanges(tx, delivery.context("automation", …), …)`. Says by what and as whom. That they are
   * one step further from the person is known without it.
   */
  context: (source: ChangeSource, actorId: string | null, executor?: ChangeContext["executor"]) => ChangeContext;
}

/** A failure that administrators read as it is. Its text must not hold anything of a cell, a title or an address. */
export class DeliveryError extends Error {}

/** Any other error may quote what it failed on, so only its kind is kept. The server's log has the whole. */
export function reasonOf(err: unknown): string {
  if (err instanceof DeliveryError) return err.message.slice(0, 300);
  if (!(err instanceof Error)) return "Error";
  const { code } = err as { code?: unknown };
  return typeof code === "string" && /^\w{1,60}$/.test(code) ? `${err.name} (${code})` : err.name.slice(0, 60);
}

type Line = typeof eventDeliveries.$inferSelect;
type Log = Record<"warn" | "error", (obj: unknown, msg?: string) => void>;

function readEvent(db: DbLike, line: Line): RowEvent | OtherEvent | null {
  const event = db.select().from(events).where(eq(events.id, line.eventId)).get();
  if (!event) return null;
  const { content: stored, changeId, pageId, ...head } = event;
  const content = JSON.parse(stored) as unknown;
  if (changeId === null) return { ...head, pageId, content };
  const { snapshot, ...rest } = content as Pick<RowEvent, "snapshot">;
  const columns = line.columns && (JSON.parse(line.columns) as string[]);
  const own = snapshot && columns ? Object.fromEntries(columns.map((id) => [id, snapshot[id] ?? null])) : null;
  return { ...head, ...rest, rowId: pageId, changeId, snapshot: own } as RowEvent;
}

export function createEventDelivery(db: Db, log: Log) {
  const handlers = eventHandlers(db.$client);
  const busy = new Map<string, Set<Promise<void>>>();
  let stopping: Promise<void> | undefined;
  let woken = false;
  let turn: Promise<unknown> = Promise.resolve();

  /**
   * For the state of a line: doesn't wait until the disk has it. If the power goes, the line is as it was a moment before and
   * is delivered again, which can happen anyway. Effects and all other changes do wait, and take what is before them along.
   */
  const lightly = <T>(write: () => T): T => {
    const usual = db.$client.pragma("synchronous", { simple: true }) as number;
    db.$client.pragma("synchronous = NORMAL");
    try {
      return write();
    } finally {
      db.$client.pragma(`synchronous = ${usual}`);
    }
  };

  const held = (line: Line) => and(eq(eventDeliveries.id, line.id), eq(eventDeliveries.state, "waiting"), eq(eventDeliveries.attempts, line.attempts));

  // The first line that is due, with none before it for the same row that is still to be done.
  const next = db.$client
    .prepare<[string, number], number>(
      `SELECT d.id FROM event_deliveries d
       WHERE d.handler = ? AND d.state = 'waiting' AND d.next_at <= ? AND NOT EXISTS (
         SELECT 1 FROM event_deliveries e
         WHERE e.handler = d.handler AND e.stream = d.stream AND e.event_id < d.event_id AND e.state = 'waiting')
       ORDER BY d.next_at, d.id LIMIT 1`,
    )
    .pluck();

  function take(handler: EventHandler): Line | null {
    for (;;) {
      const now = Date.now();
      const id = next.get(handler.name, now);
      if (id === undefined) return null;
      // Due still: another server on the same folder, during an update, may have taken it since.
      const waiting = and(eq(eventDeliveries.id, id), eq(eventDeliveries.state, "waiting"), lte(eventDeliveries.nextAt, now));
      const line = db
        .update(eventDeliveries)
        .set({
          attempts: sql`${eventDeliveries.attempts} + 1`,
          nextAt: now + (handler.seconds ?? SECONDS) * SECOND,
        })
        .where(and(waiting, lt(eventDeliveries.attempts, MAX_ATTEMPTS)))
        .returning()
        .get();
      if (line) return line;
      // Taken ten times, and the last time nobody came back: the server stopped each time, perhaps because of it.
      db.update(eventDeliveries)
        .set({ state: "given_up", error: "interrupted" satisfies DeliveryReason, finishedAt: now })
        .where(waiting)
        .run();
    }
  }

  function deliveryOf(line: Line, event: RowEvent | OtherEvent, handler: EventHandler, signal: AbortSignal): Delivery {
    const { id, at, kind, actorId, depth } = event;
    const [pageId, causeId] = "rowId" in event ? [event.rowId, event.changeId] : [event.pageId, null];
    /** What was done so far, with what it gave. */
    const effectsIn = (tx: DbLike) => {
      // Else a stop between the note and the change would lose the change.
      if (!db.$client.inTransaction) throw new Error("`claim` belongs in the transaction of the change");
      const now = tx.select({ effects: eventDeliveries.effects }).from(eventDeliveries).where(held(line)).get();
      if (!now) throw new DeliveryError("too_late");
      return JSON.parse(now.effects) as Record<string, unknown>;
    };
    const note = (tx: DbLike, effect: string, result: unknown) =>
      tx
        .update(eventDeliveries)
        .set({ effects: JSON.stringify({ ...effectsIn(tx), [effect]: result }) })
        .where(eq(eventDeliveries.id, line.id))
        .run();
    const claim = (tx: DbLike, effect: string) => {
      if (Object.hasOwn(effectsIn(tx), effect)) return false;
      note(tx, effect, null);
      return true;
    };
    return {
      event: { id, at, kind, pageId, actorId, depth },
      decision: JSON.parse(line.decision) as unknown,
      attempt: line.attempts,
      key: `${handler.name}-${id}-${at.toString(36)}`,
      signal,
      forPerson: (userId) => eventForPerson(db, userId, event),
      unfiltered: () => event,
      claim,
      once: <T>(effect: string, write: (tx: DbLike) => T) =>
        db.transaction(
          (tx) => {
            if (!claim(tx, effect)) return effectsIn(tx)[effect] as T;
            const result = write(tx);
            // It would go on after the transaction, and what fails there would not undo the note.
            if (typeof (result as { then?: unknown } | null | undefined)?.then === "function")
              throw new Error("A change stored with `once` can't wait for anything");
            const kept = JSON.stringify(result ?? null) as string | undefined;
            if (kept === undefined || kept.length > MAX_RESULT) throw new Error("`once` keeps what it gives back: ids, as JSON");
            // As it will be read at a later attempt, so that a handler can't depend on more.
            const again = JSON.parse(kept) as T;
            if (again !== null) note(tx, effect, again);
            return again;
          },
          { behavior: "immediate" },
        ),
      context: (source, by, executor = null) => newOperation(source, by, { executor, ...stepAfter(depth, causeId) }),
    };
  }

  async function run(handler: EventHandler, line: Line) {
    const event = readEvent(db, line);
    // Its row was deleted for good a moment ago, and the event with it.
    if (!event) return;
    const over = new AbortController();
    const timer = setTimeout(() => over.abort(new DeliveryError("timeout" satisfies DeliveryReason)), (handler.seconds ?? SECONDS) * SECOND);
    try {
      const late = new Promise<never>((_, reject) => over.signal.addEventListener("abort", () => reject(over.signal.reason as Error)));
      const step = stepAfter(event.depth, "rowId" in event ? event.changeId : null);
      const answer = whileReacting(step, async () => handler.deliver(deliveryOf(line, event, handler, over.signal)));
      await Promise.race([answer, late]);
      lightly(() => db.update(eventDeliveries).set({ state: "done", error: null, finishedAt: Date.now() }).where(held(line)).run());
    } catch (err) {
      const last = line.attempts >= MAX_ATTEMPTS;
      log.warn({ err, handler: handler.name, event: event.id, attempt: line.attempts }, last ? "Gave up delivering an event" : "Couldn't deliver an event");
      const now = Date.now();
      const then = last ? { state: "given_up" as const, finishedAt: now } : { nextAt: now + WAITS[line.attempts - 1]! };
      lightly(() =>
        db
          .update(eventDeliveries)
          .set({ error: reasonOf(err), ...then })
          .where(held(line))
          .run(),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** One line after the other, until none is due. */
  async function work(handler: EventHandler) {
    for (;;) {
      // Requests go first: one line for all handlers together, then whatever else the server has to do.
      await (turn = turn.then(() => new Promise((resolve) => setImmediate(resolve))));
      if (stopping) return;
      const line = lightly(() => take(handler));
      if (!line) return;
      // There is one, so perhaps another for somebody else to do meanwhile.
      start(handler);
      await run(handler, line);
    }
  }

  function start(handler: EventHandler) {
    let own = busy.get(handler.name);
    if (!own) busy.set(handler.name, (own = new Set()));
    if (stopping || own.size >= (handler.parallel ?? PARALLEL)) return;
    const mine: Promise<void> = work(handler)
      // The line is taken again when its time is over.
      .catch((err) => log.error({ err, handler: handler.name }, "The delivery of events stumbled"))
      .finally(() => own.delete(mine));
    own.add(mine);
  }

  // Bound to the start of the server. Else a delivery would run with what belongs to the request that caused it: its
  // language, the limits of its token.
  const look = AsyncResource.bind(() => {
    woken = false;
    for (const handler of handlers.all.values()) start(handler);
  });
  handlers.log = log;
  handlers.wake = () => {
    if (woken || stopping) return;
    woken = true;
    // Writes are synchronous, so by then the transaction is over.
    setImmediate(look);
  };
  let timer: NodeJS.Timeout | undefined;

  return {
    register: <Decision>(handler: EventHandler<Decision>) => handlers.register(handler),
    handlers: handlers.all as ReadonlyMap<string, EventHandler>,
    /** Something may be due: looks for it soon. */
    look: handlers.wake,
    start() {
      look();
      timer = setInterval(look, LOOK_EVERY).unref();
    },
    /**
     * Takes nothing more, and gives what is under way a moment to end. Before the server is closed, as a handler may need its
     * API. A second call waits for the same.
     */
    stop(): Promise<void> {
      return (stopping ??= (async () => {
        clearInterval(timer);
        let limit: NodeJS.Timeout | undefined;
        const enough = new Promise((resolve) => (limit = setTimeout(resolve, STOP_WITHIN)));
        await Promise.race([Promise.all([...busy.values()].flatMap((own) => [...own])), enough]);
        clearTimeout(limit);
      })());
    },
    /** Looks for work, and resolves once nothing more is due (for tests). */
    async idle() {
      look();
      for (let all; (all = [...busy.values()].flatMap((own) => [...own])).length;) await Promise.all(all);
    },
  };
}

export type EventDelivery = ReturnType<typeof createEventDelivery>;

// --- For administrators ---

const LISTED = 200;

/** What was given up, latest first. Neither what an event holds nor which row it is about: administrators may not be able to read it. */
export function listGivenUp(db: DbLike, handlers: ReadonlyMap<string, EventHandler>): GivenUpDelivery[] {
  const lines = db
    .select({
      id: eventDeliveries.id,
      handler: eventDeliveries.handler,
      attempts: eventDeliveries.attempts,
      error: eventDeliveries.error,
      at: events.at,
      givenUpAt: eventDeliveries.finishedAt,
    })
    .from(eventDeliveries)
    .innerJoin(events, eq(events.id, eventDeliveries.eventId))
    .where(eq(eventDeliveries.state, "given_up"))
    .orderBy(desc(eventDeliveries.finishedAt), desc(eventDeliveries.id))
    .limit(LISTED)
    .all();
  const iso = (time: number) => new Date(time).toISOString();
  return lines.map(({ handler, at, givenUpAt, ...line }) => ({
    ...line,
    handler: handlers.get(handler)?.label() ?? handler,
    at: iso(at),
    givenUpAt: iso(givenUpAt!),
  }));
}

const givenUp = (id: number) => and(eq(eventDeliveries.id, id), eq(eventDeliveries.state, "given_up"));

/** Ten more attempts, beginning now. What was already done in Nibloft is not done again. */
export const retryDelivery = (db: DbLike, id: number): boolean =>
  !!db.update(eventDeliveries).set({ state: "waiting", attempts: 0, nextAt: Date.now(), error: null, finishedAt: null }).where(givenUp(id)).run().changes;

export const dismissDelivery = (db: DbLike, id: number): boolean =>
  db.transaction((tx) => removeLines(tx, tx.select({ id: eventDeliveries.id }).from(eventDeliveries).where(givenUp(id)).all())) > 0;

/** An event goes with its last line. */
function removeLines(tx: DbLike, lines: { id: number }[]): number {
  if (!lines.length) return 0;
  const gone = tx
    .delete(eventDeliveries)
    .where(
      inArray(
        eventDeliveries.id,
        lines.map(({ id }) => id),
      ),
    )
    .returning({ eventId: eventDeliveries.eventId })
    .all();
  const others = tx.select({ id: eventDeliveries.id }).from(eventDeliveries).where(eq(eventDeliveries.eventId, events.id));
  tx.delete(events)
    .where(
      and(
        inArray(
          events.id,
          gone.map(({ eventId }) => eventId),
        ),
        notExists(others),
      ),
    )
    .run();
  return gone.length;
}

// --- Cleaning up ---

const KEPT = { done: 14 * DAY, given_up: 90 * DAY } as const;
const CHUNK = 500;

/**
 * Deletes what was done 14 days ago, and what was given up 90 days ago. Called every hour, in small portions with room for
 * others in between. A line whose handler this server doesn't have any more is given up after a day.
 */
export async function cleanEvents(db: DbLike, handlers: ReadonlyMap<string, EventHandler>, now = Date.now()): Promise<number> {
  const names = db.selectDistinct({ name: eventDeliveries.handler }).from(eventDeliveries).where(eq(eventDeliveries.state, "waiting")).all();
  for (const { name } of names) {
    if (handlers.has(name)) continue;
    db.update(eventDeliveries)
      .set({ state: "given_up", error: "no_handler" satisfies DeliveryReason, finishedAt: now })
      .where(and(eq(eventDeliveries.handler, name), eq(eventDeliveries.state, "waiting"), lt(eventDeliveries.nextAt, now - DAY)))
      .run();
  }
  let removed = 0;
  for (const state of ["done", "given_up"] as const) {
    for (;;) {
      const lines = db.transaction((tx) => {
        const old = tx
          .select({ id: eventDeliveries.id })
          .from(eventDeliveries)
          .where(and(eq(eventDeliveries.state, state), lt(eventDeliveries.finishedAt, now - KEPT[state])))
          .limit(CHUNK)
          .all();
        return removeLines(tx, old);
      });
      removed += lines;
      if (lines < CHUNK) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return removed;
}
