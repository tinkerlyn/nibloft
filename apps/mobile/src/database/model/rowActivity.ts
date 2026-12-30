import { ConnectionError } from "../../connection/errors";
import type { ActivityFilter } from "../../reuse/activity";
import type { Replica } from "../../storage";
import type { ReadTransaction, Task } from "../../storage/transaction";
import { liveTiming } from "./live";
import { frameBodies, frameKey, readableProjection } from "./replica";
import { forgetRowActivity, readRowActivity, rowActivityTable, writeRowActivity, type ActivityAnswer } from "./rowActivityStore";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport } from "./types";

export type { ActivityAnswer } from "./rowActivityStore";

/** Read again at once when the row changes: 500 entries. Who looked further back gets them with "Show older" again. */
const MOST_PAGES = 10;
/** Waited for when the server asks for it. */
const LONGEST_WAIT = 60_000;

/**
 * What a list depends on, as far as this iPad hears of it: the row as the server has it, and the comments on it. Undefined
 * while the server doesn't have the row, or nothing of its copy may be read.
 */
function* basisOf(tx: ReadTransaction, key: string, rowId: string): Task<{ basis: string; fence: number } | undefined> {
  const projection = yield* readableProjection(tx, key);
  if (!projection) return;
  const [row] = yield* frameBodies(tx, key, [frameKey("row", rowId)]);
  if (row?.type !== "row") return;
  const threads = yield* tx.all<{ thread: string }>("SELECT thread FROM personal_comment_threads WHERE page_id = ? ORDER BY id", [rowId]);
  return { basis: JSON.stringify([row.row, threads.map(({ thread }) => thread)]), fence: projection.fence };
}

const watched = new Set([rowActivityTable, "database_frames", "database_selections", "personal_comment_threads", "sync_catalog", "sync_recovery"]);

export type ActivitySeen = { basis?: string; kept?: ActivityAnswer };

/** Asks the server for the activity of rows and keeps the last answer beside the copy the row is in. */
export class RowActivity {
  constructor(
    private readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
    readonly now: () => number,
  ) {}

  supported() {
    return !!this.transport.activity && this.transport.supportsActivity?.() === true;
  }

  /** What is kept for a row, and whether something it depends on changed: once now and after each commit that may matter. */
  observe(selection: DatabaseSelection, rowId: string, receive: (seen: ActivitySeen) => void): () => void {
    const { replica, canRead } = this;
    const key = selectionKey(selection);
    let active = true;
    let revision = 0;
    const load = () => {
      const reading = ++revision;
      const give = (seen: ActivitySeen) => {
        if (active && reading === revision) receive(canRead() ? seen : {});
      };
      if (!canRead() || replica.restoredFromBackup) return give({});
      void replica
        .readSnapshot(function* (tx): Task<ActivitySeen> {
          const now = yield* basisOf(tx, key, rowId);
          return now ? { basis: now.basis, kept: yield* readRowActivity(tx, key, rowId) } : {};
        })
        .then(give, () => give({}));
    };
    const stop = replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => watched.has(table))) load();
    });
    load();
    return () => {
      active = false;
      stop();
    };
  }

  /**
   * The newest `pages` of a row's list, or with `after` the next one of that. All of what happened is kept, a filtered list
   * isn't. Undefined when there is nothing for this account: the row is gone, or the server doesn't have it yet.
   */
  async load(
    selection: DatabaseSelection,
    rowId: string,
    { filter, pages = 1, after }: { filter: ActivityFilter; pages?: number; after?: ActivityAnswer },
    signal: AbortSignal,
  ): Promise<ActivityAnswer | undefined> {
    const { replica, transport, canRead, now } = this;
    if (!this.supported() || !canRead() || replica.restoredFromBackup) return;
    const key = selectionKey(selection);
    const start = await replica.readSnapshot((tx) => basisOf(tx, key, rowId));
    if (!start) return;
    const session = transport.pinnedSession?.() ?? (await transport.session(signal));
    const entries = new Map(after?.entries.map((entry) => [entry.id, entry]));
    let next = after?.next ?? null;
    let unrecorded = false;
    try {
      for (let page = 0; page < (after ? 1 : Math.min(pages, MOST_PAGES)); page++) {
        const answer = await this.ask({ rowId, filter, cursor: next }, session, signal);
        for (const entry of answer.entries) entries.set(entry.id, entry);
        ({ next, unrecorded } = answer);
        if (next === null) break;
      }
    } catch (error) {
      const { status } = error instanceof ConnectionError ? error.details : {};
      if (status !== 403 && status !== 404) throw error;
      await replica.write((tx) => forgetRowActivity(tx, key, rowId));
      return;
    }
    // Some were already there, and stay as old as they are.
    const answer: ActivityAnswer = { entries: [...entries.values()], next, unrecorded, readAt: after?.readAt ?? now() };
    if (filter !== "all") return signal.aborted ? undefined : answer;
    return replica.write(function* (tx) {
      // The copy may have been cleared or refused, or the row gone from it, while the request ran: nothing is kept then, or shown.
      const current = yield* basisOf(tx, key, rowId);
      if (signal.aborted || !canRead() || !current || current.fence !== start.fence) return;
      yield* writeRowActivity(tx, key, rowId, answer);
      return answer;
    });
  }

  private async ask(what: { rowId: string; filter: ActivityFilter; cursor: string | null }, session: string, signal: AbortSignal) {
    try {
      return await this.transport.activity!(what, session, signal);
    } catch (error) {
      const wait = error instanceof ConnectionError ? error.details.retryAfterMs : undefined;
      if (wait === undefined || wait > LONGEST_WAIT) throw error;
      await pause(wait, signal);
      return this.transport.activity!(what, session, signal);
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done, failed) => {
    const stopped = () => {
      clearTimeout(timer);
      failed(new ConnectionError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stopped);
      done();
    }, ms);
    if (signal.aborted) stopped();
    else signal.addEventListener("abort", stopped, { once: true });
  });
}

export type ActivityState = {
  filter: ActivityFilter;
  /** Undefined: nothing is known. */
  list?: ActivityAnswer;
  /** The first answer, or a newer one, is on its way. */
  loading: boolean;
  /** Older ones are on their way. */
  older: boolean;
  /** The last question got no answer. */
  failed: boolean;
  /** When what is shown was loaded: there may be something newer. */
  oldFrom?: number;
};

/**
 * The list of one row while its section is on screen: what is kept, at once, and what the server says, when it is asked for and
 * whenever the row or its comments change. It asks nothing by itself: a change is what the page heard of anyway.
 */
export class ActivityFeed {
  private readonly listeners = new Set<() => void>();
  private readonly pages: Record<ActivityFilter, number> = { all: 1, changes: 1, comments: 1 };
  /** Of the filtered lists, for as long as the section is there. */
  private readonly filtered = new Map<ActivityFilter, ActivityAnswer>();
  private seen: ActivitySeen | undefined;
  private filter: ActivityFilter = "all";
  private online = false;
  private running: { controller: AbortController; more: boolean } | undefined;
  private again = false;
  private rest = 0;
  private failed = false;
  /** The filters the server has answered since the connection is there. */
  private readonly answered = new Set<ActivityFilter>();
  private state: ActivityState = { filter: "all", loading: true, older: false, failed: false };
  private readonly stop: () => void;
  private closed = false;

  constructor(
    private readonly source: RowActivity,
    private readonly selection: DatabaseSelection,
    private readonly rowId: string,
  ) {
    this.stop = source.observe(selection, rowId, (seen) => {
      const before = this.seen;
      this.seen = seen;
      // Lists that name what may not be read any more are gone from this iPad: from the screen too.
      const lost = !!before?.kept && !seen.kept;
      if (lost) this.filtered.clear();
      if (before && (before.basis !== seen.basis || (lost && !this.failed))) this.ask();
      else if (!before) this.ask();
      this.tell();
    });
  }

  readonly getSnapshot = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  setOnline(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    if (online) this.ask(true);
    else {
      this.running?.controller.abort();
      this.running = undefined;
      this.answered.clear();
    }
    this.tell();
  }

  setFilter(filter: ActivityFilter) {
    if (this.filter === filter) return;
    this.filter = filter;
    this.failed = false;
    this.ask(true);
    this.tell();
  }

  retry() {
    this.ask(true);
    this.tell();
  }

  showOlder() {
    const list = this.shown();
    if (!this.online || this.running || !list?.next) return;
    void this.run(list);
    this.tell();
  }

  close() {
    this.closed = true;
    this.running?.controller.abort();
    this.stop();
    this.listeners.clear();
  }

  /** `now`: a person asked for it. A question under way is left for it, and it isn't held back. */
  private ask(now = false) {
    if (this.closed || !this.online || !this.seen?.basis || !this.source.supported()) return;
    if (this.running && !now) {
      this.again = true;
      return;
    }
    this.running?.controller.abort();
    if (now) this.rest = 0;
    void this.run();
  }

  private async run(after?: ActivityAnswer) {
    const controller = new AbortController();
    const { signal } = controller;
    const running = { controller, more: !!after };
    this.running = running;
    this.again = false;
    const { filter } = this;
    try {
      const wait = after ? 0 : this.rest - this.source.now();
      if (wait > 0) await pause(wait, signal);
      // What changed during the wait is in the answer.
      this.again = false;
      const answer = await this.source.load(this.selection, this.rowId, { filter, pages: this.pages[filter], after }, signal);
      if (signal.aborted) return;
      this.failed = !answer;
      if (answer) {
        if (after) this.pages[filter]++;
        // It is told by the copy, but only after this: what is shown must not go back meanwhile.
        if (filter === "all") this.seen = { ...this.seen, kept: answer };
        else this.filtered.set(filter, answer);
        this.answered.add(filter);
      }
    } catch {
      if (signal.aborted) return;
      this.failed = true;
    } finally {
      if (this.running === running) {
        this.running = undefined;
        // At most as many questions as a page on screen asks about its copy.
        this.rest = this.source.now() + this.pages[filter] * liveTiming.spacing;
      }
    }
    if (this.running) return;
    if (this.again) this.ask();
    this.tell();
  }

  private shown(): ActivityAnswer | undefined {
    const { filter, filtered } = this;
    const kept = this.seen?.kept;
    if (filter === "all" || filtered.has(filter)) return filter === "all" ? kept : filtered.get(filter);
    // Until the server has answered: what of the kept ones is of that kind.
    return kept && { ...kept, next: null, unrecorded: false, entries: kept.entries.filter(({ type }) => (type === "comment") === (filter === "comments")) };
  }

  private tell() {
    if (this.closed) return;
    const list = this.shown();
    const current = this.online && this.answered.has(this.filter) && !this.failed;
    const loading = !!this.running && !this.running.more;
    const next: ActivityState = {
      filter: this.filter,
      list,
      loading: !this.seen || loading,
      older: !!this.running?.more,
      failed: this.failed && !loading,
      oldFrom: list && !current && !loading ? list.readAt : undefined,
    };
    const { state } = this;
    if ((Object.keys(next) as (keyof ActivityState)[]).every((name) => next[name] === state[name])) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
