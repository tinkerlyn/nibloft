import type { Replica } from "../storage";
import { retiredDocument } from "../storage/base/search";
import { indexStoredDocument, resumeSearchIndex, staleDocument } from "./indexing";

export type SearchTimers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };

/** How long after a page's last change its text is indexed, so that typing indexes nothing until it pauses. */
export const TYPING_PAUSE = 1_500;

const open = new WeakMap<Replica, UnsentSearch>();

/** The page closed and its rows are stored: search finds them now, without waiting for the pause. */
export function searchClosedPage(replica: Replica, pageId: string): void {
  open.get(replica)?.pageClosed(pageId);
}

/**
 * Keeps search in step with Document edits that wait to be sent. A page whose unsent rows or lock changed is due, and is
 * indexed (`indexStoredDocument`) once typing has paused, when it closes, or before a search reads the index. Which pages
 * are due is only held in memory: the rows are the durable record, each index says which of them it holds, and the first
 * pass of a launch compares the two for every page that has either. So typing writes nothing for search, and a search
 * never says it is updating because of it.
 *
 * What a lock or Discard took out of search (`retireDocumentSearch`) is rebuilt here at once.
 */
export class UnsentSearch {
  /** Pages to look at, with the timer that waits for a pause. Without one, the next pass takes the page. */
  private readonly due = new Map<string, unknown>();
  private running?: Promise<void>;
  private checked = false;

  /** `active`: the account may be read; the replica also has to be free of a restore, a recovery and a reset. */
  constructor(
    private readonly replica: Replica,
    private readonly active: () => boolean,
    private readonly timers: SearchTimers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  ) {
    open.set(replica, this);
    replica.subscribe(({ changes }) => {
      let retired = false;
      for (const { table, key } of changes) {
        if (table === "search_backfill" && key?.startsWith(retiredDocument)) retired = true;
        if (table !== "document_updates" && table !== "document_edits" && table !== "document_edit_holds") continue;
        if (key === undefined) this.checked = false;
        else this.changed(key);
      }
      if (retired) void resumeSearchIndex(replica, active).catch(() => undefined);
    });
    replica.closeSignal.addEventListener("abort", () => {
      for (const timer of this.due.values()) this.timers.clearTimeout(timer);
      this.due.clear();
    }, { once: true });
  }

  private changed(pageId: string) {
    if (this.replica.closeSignal.aborted) return;
    this.timers.clearTimeout(this.due.get(pageId));
    this.due.set(pageId, this.timers.setTimeout(() => {
      this.due.set(pageId, undefined);
      this.run();
    }, TYPING_PAUSE));
  }

  pageClosed(pageId: string) {
    if (!this.due.has(pageId)) return;
    this.timers.clearTimeout(this.due.get(pageId));
    this.due.set(pageId, undefined);
    this.run();
  }

  /** Compares every page that has unsent rows, or an index that holds some, as at launch and after a sync. */
  check(): Promise<void> {
    this.checked = false;
    return this.run();
  }

  /** Indexes every page that is due, before a search, also those whose pause is not over. */
  async flush(): Promise<void> {
    for (const [pageId, timer] of this.due) {
      this.timers.clearTimeout(timer);
      this.due.set(pageId, undefined);
    }
    if (this.waiting()) await this.run();
  }

  private waiting() {
    return !this.checked || [...this.due.values()].includes(undefined);
  }

  private readable = () => this.active() && !this.replica.restoredFromBackup && !this.replica.closeSignal.aborted;

  /** One pass at a time; it goes on while pages are due, so a call during it needs no other. */
  private run(): Promise<void> {
    return (this.running ??= Promise.resolve()
      .then(() => this.pass())
      .catch(() => undefined));
  }

  private async pass() {
    // What this pass does not get to, because a read or write failed, access is checked again or recovery holds the
    // account: it stays due for the next one. Search shows nothing in the last two cases.
    const left = new Set<string>();
    let unchecked = false;
    try {
      while (this.waiting() && this.readable()) {
        unchecked ||= !this.checked;
        this.checked = true;
        const everything = unchecked;
        for (const [pageId, timer] of [...this.due]) {
          if (timer !== undefined) continue;
          this.due.delete(pageId);
          left.add(pageId);
        }
        const typing = new Set(this.due.keys());
        const stale = await this.replica.readSnapshot(function* (tx) {
          if (!(yield* tx.all(eligible)).length) return;
          const pages = new Set(left);
          if (everything) for (const { page_id } of yield* tx.all<{ page_id: string }>(unsentPages)) if (!typing.has(page_id)) pages.add(page_id);
          const found: string[] = [];
          for (const pageId of pages) if (yield* staleDocument(tx, pageId)) found.push(pageId);
          return found;
        });
        if (!stale) return;
        unchecked = false;
        left.clear();
        for (const pageId of stale) left.add(pageId);
        for (const pageId of stale) {
          if (!(await this.index(pageId))) return;
          left.delete(pageId);
          // The event loop between two pages.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    } finally {
      // With the check of `waiting` that ended the pass: what is due from here on starts another.
      this.running = undefined;
      if (unchecked) this.checked = false;
      for (const pageId of left) if (!this.due.has(pageId)) this.due.set(pageId, undefined);
    }
  }

  private index(pageId: string): Promise<boolean> {
    const { readable } = this;
    return this.replica.write(function* (tx) {
      if (!readable() || !(yield* tx.all(eligible)).length) return false;
      const stored = yield* staleDocument(tx, pageId);
      if (stored) yield* indexStoredDocument(tx, pageId, stored, "indexed");
      return true;
    });
  }
}

const eligible = "SELECT 1 FROM sync_catalog WHERE reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)";
const unsentPages = `SELECT DISTINCT page_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0
  UNION SELECT page_id FROM search_links WHERE entry_key = 'searched'`;
