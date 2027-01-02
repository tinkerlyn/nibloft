import type { CellChange, ChangeContext, RowChangeKind } from "@nibloft/shared/row-events";
import type Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { atLeastAsFar } from "./event-depth.js";
import type { Delivery } from "./event-delivery.js";

/**
 * Events: how something in Nibloft reacts to a change without missing it or doing its work twice. How to write a handler is
 * in docs/TRACKER_CONTRACTS.md, "Writing a handler".
 *
 * This file is the first half, in the transaction of the change: each handler is asked whether it wants to know, and only if
 * one does is an event written, with a line for each handler that said yes. The second half, event-delivery.ts, works
 * through the lines. (events.ts is something else: the live updates of open tabs.)
 */

/** A change this many reactions away from a person is offered to nobody: the end of every loop. */
export const MAX_EVENT_DEPTH = 5;

/** Cells of a row by column id, as they are stored, its title among them. */
export type StoredCells = Readonly<Record<string, unknown>>;

/** A changed row, as handlers are asked about it. */
export interface RowOffer extends ChangeContext {
  /** The line of the change record. */
  changeId: number;
  at: number;
  kind: RowChangeKind;
  databaseId: string;
  rowId: string;
  /** What changed, long texts in full, of lists the ids removed and added. Null for a new row. */
  cells: Record<string, CellChange> | null;
  /** One of very many that a person changed at once by setting something up: nobody is to be told of each (`recordChanges`). */
  quiet?: true;
  /** All cells before and after. Read when asked for, so ask for nothing until the change looks interesting. Null: a new row. */
  readonly before: StoredCells | null;
  readonly after: StoredCells;
}

/** Something else that happened: a comment, a message from GitHub. */
export interface OtherOffer {
  /** A name of its own, such as `comment.created`. */
  kind: string;
  at: number;
  /** The page or row it is about. Deleted for good, it takes the event with it. */
  pageId: string | null;
  /** The space of what is about no page, if it has one. Without either, no handler of a feature for spaces hears of it. */
  workspaceId: string | null;
  actorId: string | null;
  depth: number;
  /** Ids, never titles: rights are checked when it is delivered. */
  content: unknown;
}

/** What a handler answers when it wants an event. */
export interface Wish<Decision> {
  /**
   * Kept as JSON until the delivery: what was decided with the values of this moment. Nobody's rights are applied to it, so
   * ids and names of rules, never a value that a person is told.
   */
  decision: Decision;
  /** Columns of the row to keep with the event, as they are now. A row that is only the other side of a link has none. */
  snapshot?: readonly string[];
  /** Of a feature for spaces: the space it is in now. Only for the order in which spaces have their turn. */
  space?: string;
}

/** What an event is about, for the question whether a feature may act there. */
export type About = Pick<OtherOffer, "pageId" | "workspaceId">;

export interface EventHandler<Decision = unknown> {
  /** Stored with each line: never rename it, never give it to another handler. Small letters, digits and hyphens. */
  name: string;
  /** What administrators read when a delivery was given up. */
  label: () => string;
  /**
   * `outside` if a second run would be seen outside Nibloft: an e-mail, a web request. After a backup is restored, waiting
   * deliveries of such a handler are given up instead of sent again.
   */
  reach: "inside" | "outside";
  /**
   * The question. Called once for each operation, in its transaction; what it returns is asked once for each changed row, and
   * says null for "no". Short, nothing outside, and it changes no row.
   */
  rows?: (tx: DbLike) => (change: RowOffer) => Wish<Decision> | null;
  /** The same for what isn't a change of a row (`announceEvent`). */
  others?: (tx: DbLike) => (event: OtherOffer) => Wish<Decision> | null;
  /** The work. Called at least once for each event it wanted, and again after a failure or a stop. */
  deliver: (delivery: Delivery<Decision>) => Promise<void> | void;
  /** How many rows it works on at once. 4 if not said. Of a feature for spaces: in each space. */
  parallel?: number;
  /** How long one attempt may take. 60 if not said. */
  seconds?: number;
  /**
   * Of a feature for spaces, and set by feature-work.ts alone: whether it may act there now. Asked with each effect and after
   * each failure, and by its `deliver` before anything else: no means that the event is done. Such a handler has its turn in each space by itself, so that none holds up another.
   */
  mayRun?: (db: DbLike, about: About) => boolean;
  /** Its events go as soon as they are done: a timer would leave thousands. */
  brief?: true;
}

/** A wish as it is stored. */
interface Answer {
  handler: EventHandler;
  decision: string;
  snapshot: readonly string[];
  columns: string | null;
  space: string | null;
}
type EventLog = { error: (obj: unknown, msg?: string) => void };

export class EventHandlers {
  readonly all = new Map<string, EventHandler>();
  /** Set by the worker. Called in the transaction, so it only looks for work once that is over. */
  wake: () => void = () => undefined;
  log: EventLog = console;
  private inserts?: { event: Database.Statement; delivery: Database.Statement };

  constructor(private readonly client: Database.Database) {}

  register<Decision>(handler: EventHandler<Decision>) {
    // It is part of `key`, which goes into an Idempotency-Key.
    if (!/^[a-z0-9-]{1,60}$/.test(handler.name)) throw new Error(`An event handler can't be named ${handler.name}`);
    if (this.all.has(handler.name)) throw new Error(`There is an event handler named ${handler.name} already`);
    this.all.set(handler.name, handler as EventHandler);
  }

  /**
   * What to call with each changed row of an operation. Null: nobody has a question about it. `restored`: it is asked late,
   * after a backup came back, so what reaches outside is given up (`giveUpOutsideDeliveries`).
   */
  askAboutRows(tx: DbLike, depth: number, { restored = false } = {}): ((change: RowOffer) => void) | null {
    const asked = this.questions(depth, (handler) => handler.rows?.(tx));
    if (!asked.length) return null;
    return (change) => {
      const answers = this.answers(asked, change);
      if (!answers.length) return;
      const { changeId, at, kind, databaseId, rowId, cells, source, operationId, causeId, actorId, executor } = change;
      const columns = source === "other_side" ? [] : answers.flatMap((answer) => answer.snapshot);
      const snapshot = columns.length ? Object.fromEntries(columns.map((id) => [id, change.after[id] ?? null])) : null;
      const content = { operationId, source, causeId, executor, databaseId, cells, snapshot };
      const event = this.write({ at, kind, pageId: rowId, workspaceId: null, actorId, depth, changeId, content }, rowId, answers);
      if (restored) giveUpOutsideDeliveries(this.client, Date.now(), event);
    };
  }

  /** Whether anybody wanted it. */
  announce(tx: DbLike, event: OtherOffer, order: string | null): boolean {
    const asked = this.questions(event.depth, (handler) => handler.others?.(tx));
    const answers = asked.length ? this.answers(asked, event) : [];
    if (answers.length) this.write({ ...event, changeId: null }, order ?? event.pageId, answers);
    return answers.length > 0;
  }

  private questions<Offer>(depth: number, question: (handler: EventHandler) => ((offer: Offer) => Wish<unknown> | null) | undefined) {
    if (!this.all.size || depth >= MAX_EVENT_DEPTH) return [];
    const asked: [EventHandler, (offer: Offer) => Wish<unknown> | null][] = [];
    for (const handler of this.all.values()) {
      const ask = this.safely(handler, () => question(handler));
      if (ask) asked.push([handler, ask]);
    }
    return asked;
  }

  private answers<Offer>(asked: [EventHandler, (offer: Offer) => Wish<unknown> | null][], offer: Offer) {
    const answers: Answer[] = [];
    for (const [handler, ask] of asked) {
      const answer = this.safely(handler, (): Answer | null => {
        const wish = ask(offer);
        if (!wish) return null;
        const snapshot = [...(wish.snapshot ?? [])];
        const decision = JSON.stringify(wish.decision ?? null) as string | undefined;
        if (decision === undefined) throw new TypeError("A decision has to be JSON");
        return { handler, decision, snapshot, columns: snapshot.length ? JSON.stringify(snapshot) : null, space: wish.space ?? null };
      });
      if (answer) answers.push(answer);
    }
    return answers;
  }

  /** A mistake in a handler's question, or in its answer, must not cost a person their change. */
  private safely<T>(handler: EventHandler, ask: () => T): T | null {
    try {
      return ask();
    } catch (err) {
      // With a full or broken disk the change itself is already undone.
      if (!this.client.inTransaction) throw err;
      this.log.error({ err, handler: handler.name }, "An event handler could not say whether it wants a change");
      return null;
    }
  }

  private write(event: OtherOffer & { changeId: number | null }, stream: string | null, answers: Answer[]) {
    this.inserts ??= {
      event: this.client.prepare("INSERT INTO events (at, kind, page_id, workspace_id, actor_id, depth, change_id, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      delivery: this.client.prepare(
        "INSERT INTO event_deliveries (event_id, handler, stream, space, outside, next_at, decision, columns) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ),
    };
    const { at, kind, pageId, workspaceId, actorId, depth, changeId, content } = event;
    const id = this.inserts.event.run(at, kind, pageId, workspaceId, actorId, depth, changeId, JSON.stringify(content ?? null)).lastInsertRowid;
    const now = Date.now();
    for (const { handler, decision, columns, space } of answers)
      this.inserts.delivery.run(id, handler.name, stream ?? `event ${id}`, space, handler.reach === "outside" ? 1 : 0, now, decision, columns);
    this.wake();
    return Number(id);
  }
}

const byConnection = new WeakMap<Database.Database, EventHandlers>();
let asked: EventHandlers | null = null;

/** The handlers of a connection. Tests have several servers in one process. */
export function eventHandlers(client: Database.Database): EventHandlers {
  let handlers = byConnection.get(client);
  if (!handlers) {
    const made = (handlers = new EventHandlers(client));
    byConnection.set(client, made);
    // A Drizzle transaction doesn't name its connection, so the connection is asked.
    client.function("nibloft_event_handlers", () => ((asked = made), null));
  }
  return handlers;
}

/**
 * Says that something happened that isn't a change of a row, in the transaction in which it is written down. Events with the
 * same `order` arrive one after the other: that is the page if nothing else is said, so a comment on a row and its changes
 * keep their order. What a handler announces is a reaction, also if `depth` isn't given. `workspaceId` is for what is about a space and
 * no page of it. Gives whether anybody wanted it.
 */
export function announceEvent(
  tx: DbLike,
  event: Pick<OtherOffer, "kind" | "content"> & Partial<Pick<OtherOffer, "pageId" | "workspaceId" | "actorId" | "depth">> & { order?: string },
): boolean {
  if (event.kind.startsWith("row.")) throw new Error("Changes of rows are announced by the change record");
  asked = null;
  tx.get(sql`SELECT nibloft_event_handlers()`);
  const { order = null, kind, content, pageId = null, actorId = null } = event;
  const workspaceId = pageId === null ? (event.workspaceId ?? null) : null;
  const { depth } = atLeastAsFar({ depth: event.depth ?? 0, causeId: null });
  return asked!.announce(tx, { kind, at: Date.now(), pageId, workspaceId, actorId, depth, content }, order);
}

/**
 * After a backup was restored: what was waiting to go outside may have gone out since the backup was made. It is given up,
 * and administrators decide. What happens inside Nibloft goes on: what it had done came back with the backup, too. The same
 * for the rows that handlers still have to be asked about. `event`: only the deliveries of this one.
 */
export function giveUpOutsideDeliveries(client: Database.Database, now = Date.now(), event: number | null = null): number {
  // The tests of older migrations open a database from before events.
  const has = (table: string) => client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (event === null && has("unannounced_rows")) client.prepare("UPDATE unannounced_rows SET restored = 1").run();
  if (!has("event_deliveries")) return 0;
  return client
    .prepare(
      `UPDATE event_deliveries SET state = 'given_up', error = 'restored', finished_at = ?
       WHERE state = 'waiting' AND outside = 1 ${event === null ? "" : "AND event_id = ?"}`,
    )
    .run(now, ...(event === null ? [] : [event])).changes;
}
