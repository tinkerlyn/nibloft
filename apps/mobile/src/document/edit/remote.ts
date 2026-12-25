import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../connection/client";
import { ConnectionError, isTerminal } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { MOBILE_DOCUMENT_SNAPSHOT_LIMIT, MOBILE_DOCUMENT_VECTOR_LIMIT, mobileDocumentChangesSchema, mobileDocumentSnapshotSchema } from "../../reuse/contracts";
import { base64url } from "../../sync/catalog";
import { DOCUMENT_REQUESTS_PER_MINUTE, monotonic, SENDER_REQUESTS_PER_MINUTE, SESSION_REQUESTS, type DocumentRequestBudget } from "./send";

/**
 * How the editing session learns of server changes while it is open: one change probe for every open page, every 10
 * seconds in the foreground and online, and at once when a page opens, the connection returns or the app returns to
 * the foreground; a snapshot difference for each page that changed. A page whose own send the server acknowledged
 * since its last pull skips the probe and fetches its snapshot directly: its sequence moved, and the update route's
 * reply carries a revision but no sequence, while the contract advances the saved sequence only after a snapshot.
 * A page's live room (`document/live`) says when someone else changes the page: `ask` then fetches its snapshot soon
 * instead of at the next probe. The room itself brings no text.
 */

/** An open page is probed this often. */
export const PROBE_INTERVAL = 10_000;
/**
 * Of the pages a live room asks to read, one is read this often, however much is typed there: nine in a minute, of the
 * session's ten requests (`SESSION_REQUESTS_PER_MINUTE`). The tenth is for the probe a page opened meanwhile makes;
 * without it that probe would make a live read wait for up to 5 seconds more.
 */
export const LIVE_READ_INTERVAL = 6_700;
/** The first read after a quiet time waits this long, for the changes that come with it. */
export const LIVE_READ_DELAY = 250;
/** The changes route compares up to 64 pages per request. */
export const PROBE_PAGES = 64;
/** The session's share of the 30 requests a minute: what the sender leaves it. */
export const SESSION_REQUESTS_PER_MINUTE = DOCUMENT_REQUESTS_PER_MINUTE - SENDER_REQUESTS_PER_MINUTE;
/** A larger state vector is not sent: the session asks for the full state. */
export const VECTOR_LIMIT = MOBILE_DOCUMENT_VECTOR_LIMIT;
/** The most decoded bytes a snapshot reply carries; a larger body opens read-only. */
export const SNAPSHOT_LIMIT = MOBILE_DOCUMENT_SNAPSHOT_LIMIT;

const MINUTE = 60_000;

export type BeforeSend = NonNullable<RequestOptions["beforeSend"]>;
export type DocumentPosition = { id: string; sequence: string };
export type RemoteSnapshot = { sequence: string; revision: string; update: Uint8Array; stateVector: Uint8Array };
export type RemoteWire = {
  changes(generation: string, documents: readonly DocumentPosition[], beforeSend: BeforeSend): Promise<{ changed: DocumentPosition[]; unavailable: string[] }>;
  /** With `stateVector`, what the server holds beyond it, deletions included; without, the full state. */
  snapshot(id: string, generation: string, stateVector: Uint8Array | undefined, beforeSend: BeforeSend): Promise<RemoteSnapshot>;
};

function decode(value: string) {
  const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

/** The snapshot and changes routes of the mobile API, as the editing session uses them. */
export function documentRemoteWire(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): RemoteWire {
  return {
    async changes(incarnation, documents, beforeSend) {
      const account = await connection.pinAccount(identity);
      const response = await account.request(`${mobileApiPrefix}/documents/changes`, { method: "POST", body: { incarnation, documents }, beforeSend });
      const changes = mobileDocumentChangesSchema.parse(response.notModified ? null : response.data);
      const asked = new Set(documents.map(({ id }) => id));
      if (changes.incarnation !== incarnation || ![...changes.changed.map(({ id }) => id), ...changes.unavailable].every((id) => asked.delete(id))) {
        throw new Error("Invalid Document changes.");
      }
      return { changed: changes.changed, unavailable: changes.unavailable };
    },
    async snapshot(id, incarnation, stateVector, beforeSend) {
      const account = await connection.pinAccount(identity);
      const query = new URLSearchParams({ id, incarnation });
      if (stateVector) query.set("stateVector", base64url(stateVector));
      const response = await account.request(`${mobileApiPrefix}/documents/snapshot?${query}`, { beforeSend });
      const snapshot = mobileDocumentSnapshotSchema.parse(response.notModified ? null : response.data);
      if (snapshot.id !== id || snapshot.incarnation !== incarnation) throw new Error("Invalid Document snapshot.");
      return { sequence: snapshot.sequence, revision: snapshot.revision, update: decode(snapshot.update), stateVector: decode(snapshot.stateVector) };
    },
  };
}

/** Thrown at dispatch when the account's requests or the session's share filled up after the wait. */
export class RequestsFull extends Error {
  constructor() {
    super("The Document request budget is full.");
  }
}

/**
 * The editing session's requests: recorded in the account's `DocumentRequestBudget` as they leave, after their last
 * check, like the sender's and the downloads', under `SESSION_REQUESTS`, so that the sender keeps its 20 a minute
 * however many the session makes. The session waits while the account's 30 a minute are used up, and makes at most
 * 10 a minute itself, the share the sender leaves it.
 */
export class SessionRequests {
  private made: number[] = [];

  constructor(
    readonly account: DocumentRequestBudget,
    private clock: () => number = monotonic,
    readonly limit = SESSION_REQUESTS_PER_MINUTE,
  ) {}

  /** The monotonic time from which one more request fits the account's budget and the session's share; 0 if now. */
  next(): number {
    const now = this.clock();
    this.made = this.made.filter((at) => at > now - MINUTE);
    const own = this.made.length < this.limit ? 0 : this.made[this.made.length - this.limit]! + MINUTE;
    return Math.max(own, this.account.next());
  }

  /** Counts a request the download queue makes for a live room in the session's share; it records it for the account. */
  count() {
    this.made.push(this.clock());
  }

  /**
   * The hook a request runs before it leaves: `check` first (is the request still wanted), then the budget, which
   * records the request as it leaves. Retries inside the connection layer run it again and are recorded too.
   */
  beforeSend(check: () => void = () => {}): BeforeSend {
    return Object.assign(async () => check(), {
      checkAtDispatch: () => {
        check();
        if (this.next()) throw new RequestsFull();
        this.account.take(SESSION_REQUESTS);
        this.made.push(this.clock());
      },
    });
  }
}

type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
const realTimers: Timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as never) };

/** An open page as the poller sees it. */
export type PolledPage = {
  readonly pageId: string;
  /** The restore generation and the sequence to probe with, or undefined while the page must not be probed. */
  position(): { generation: string; sequence: string; epoch?: number } | undefined;
  /** The server's sequence moved, or a live room says that the text did. Resolves once the page fetched and stored what changed, or gave up. */
  changed(sequence: string): Promise<void>;
  /** The page knows its sequence moved (its own send was acknowledged): it fetches its snapshot without a probe. */
  pending?(): boolean;
  /** The server no longer lets this account read the page in this generation. */
  unavailable(): void | Promise<void>;
};

/** A page that a live room asks to read: an open page, or one in the read view. */
export type AskedPage = Pick<PolledPage, "pageId" | "changed"> & Partial<Pick<PolledPage, "position">>;

export type PollerOptions = {
  wire: RemoteWire;
  requests: SessionRequests;
  /** Whether the account is online and the app in the foreground. */
  active(): boolean;
  /** Asks the catalog to refresh, after the server reports an unreadable page or a new restore generation. */
  refresh?: () => Promise<unknown>;
  timers?: Timers;
  clock?: () => number;
};

/**
 * One poller per account: a single change probe for every open page, so that an open page without changes costs one
 * request per 10 seconds however many pages are open (up to 64 per request). Pages whose sequence moved fetch their
 * snapshot one after another, each waiting for the budget; a page that knows its sequence moved fetches it without
 * being probed, so a page being typed on costs one request per 10 seconds too.
 */
export class DocumentPoller {
  private pages = new Set<PolledPage>();
  private timer?: { handle: unknown; at: number };
  private running?: Promise<void>;
  private again = false;
  /** Monotonic time of the next routine probe; 0 probes at once. */
  private due = 0;
  /** `Retry-After` of the last 429. */
  private waitUntil = 0;
  private destroyed = false;
  /** Pages a live room asked to read, the longest waiting first, and whether each still lacks what it was asked for. */
  private asked = new Map<AskedPage, (() => boolean) | undefined>();
  private askedAt = 0;
  private lastAsked = -Infinity;
  /** When each open page was read because its room asked: such a page is not probed as well. */
  private readLive = new WeakMap<AskedPage, number>();

  constructor(private options: PollerOptions) {}

  private get timers() {
    return this.options.timers ?? realTimers;
  }

  private now() {
    return (this.options.clock ?? monotonic)();
  }

  add(page: PolledPage) {
    this.pages.add(page);
    this.wake();
  }

  remove(page: PolledPage) {
    this.pages.delete(page);
    this.forget(page);
  }

  /**
   * Reads a page soon, as its live room says that someone changed it: without a probe, as the snapshot route has text the
   * server has not saved yet, for which the page's sequence does not move. `lacks`: whether the page lacks the change; it
   * is not asked while a read waits already, which will bring it.
   */
  ask(page: AskedPage, lacks?: () => boolean) {
    if (this.destroyed || this.asked.has(page) || (lacks && !lacks())) return;
    if (!this.asked.size) this.askedAt = this.now();
    this.asked.set(page, lacks);
    if (!this.running) this.arm();
  }

  /** The page closed: what its room asked for is not read. */
  forget(page: AskedPage) {
    this.asked.delete(page);
    if (!this.pages.size && !this.asked.size) this.disarm();
  }

  /** Probes at once: a page opened, the connection returned or the app returned to the foreground. */
  wake() {
    if (this.destroyed) return;
    this.due = 0;
    this.readLive = new WeakMap();
    if (this.running) this.again = true;
    else this.arm();
  }

  /** Resolves when the budget allows one more session request, or rejects once the poller is destroyed. */
  async acquire(): Promise<void> {
    for (;;) {
      if (this.destroyed) throw new ConnectionError("cancelled");
      const at = Math.max(this.options.requests.next(), this.waitUntil);
      const now = this.now();
      if (at <= now) return;
      await new Promise<void>((resolve) => this.timers.setTimeout(resolve, at - now));
    }
  }

  /** A 429 from the snapshot route makes every session request wait for `Retry-After`. */
  throttled(error: unknown): boolean {
    if (!(error instanceof ConnectionError) || error.details.status !== 429) return false;
    this.waitUntil = Math.max(this.waitUntil, this.now() + (error.details.retryAfterMs ?? MINUTE));
    return true;
  }

  /** Resolves when no probe is running. */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  destroy() {
    this.destroyed = true;
    this.pages.clear();
    this.asked.clear();
    this.disarm();
  }

  private disarm() {
    if (this.timer) this.timers.clearTimeout(this.timer.handle);
    this.timer = undefined;
  }

  private arm() {
    if (this.destroyed || this.running) return;
    const at = Math.max(Math.min(this.pages.size ? this.due : Infinity, this.askDue()), this.waitUntil);
    if (at === Infinity || (this.timer && this.timer.at <= at)) return;
    this.disarm();
    const handle = this.timers.setTimeout(
      () => {
        this.timer = undefined;
        this.running = this.run()
          .catch(() => undefined)
          .finally(() => {
            this.running = undefined;
            if (this.again) {
              this.again = false;
              this.due = 0;
            }
            this.arm();
          });
      },
      Math.max(0, at - this.now()),
    );
    this.timer = { handle, at };
  }

  private askDue() {
    return this.asked.size ? Math.max(this.askedAt + LIVE_READ_DELAY, this.lastAsked + LIVE_READ_INTERVAL) : Infinity;
  }

  private async run() {
    if (this.askDue() <= this.now()) await this.readAsked();
    if (this.pages.size && this.due <= this.now()) await this.probe();
  }

  /** Reads the page that waited longest. The others, and changes that come from now on, wait for their turn. */
  private async readAsked() {
    this.lastAsked = this.now();
    // Pages keep their place while the app is not active: it reads them when it is again.
    if (!this.options.active()) return;
    const [[page, lacks]] = this.asked as unknown as [[AskedPage, (() => boolean) | undefined]];
    this.asked.delete(page);
    if (page.position && !page.position()) return;
    await page.changed("").catch(() => undefined);
    // After a read that failed, the page is probed as if it had not been asked for.
    if (!lacks?.()) this.readLive.set(page, this.now());
  }

  /** The page needs no probe: a read that its room asked for waits, or is not older than a probe would be. */
  private followed(page: PolledPage) {
    return this.asked.has(page) || this.now() - (this.readLive.get(page) ?? -Infinity) < PROBE_INTERVAL;
  }

  private async probe() {
    const started = this.now();
    this.due = started + PROBE_INTERVAL;
    if (!this.options.active()) return;
    const byGeneration = new Map<string, Map<string, { page: PolledPage; sequence: string; epoch?: number }>>();
    const direct: { page: PolledPage; sequence: string }[] = [];
    for (const page of this.pages) {
      const position = page.position();
      if (!position || this.followed(page)) continue;
      if (page.pending?.()) {
        direct.push({ page, sequence: position.sequence });
        continue;
      }
      const pages = byGeneration.get(position.generation) ?? new Map();
      pages.set(page.pageId, { page, sequence: position.sequence, epoch: position.epoch });
      byGeneration.set(position.generation, pages);
    }
    for (const { page, sequence } of direct) {
      if (!this.options.active()) return;
      if (this.pages.has(page)) await page.changed(sequence).catch(() => undefined);
    }
    for (const [generation, pages] of byGeneration) {
      const entries = [...pages.values()];
      for (let offset = 0; offset < entries.length; offset += PROBE_PAGES) {
        const batch = entries.slice(offset, offset + PROBE_PAGES);
        let result: Awaited<ReturnType<RemoteWire["changes"]>>;
        try {
          await this.acquire();
          if (!this.options.active()) return;
          // The next routine probe is 10 seconds after this one leaves, however long it waited for the budget.
          if (!offset) this.due = this.now() + PROBE_INTERVAL;
          result = await this.options.wire.changes(
            generation,
            batch.map(({ page, sequence }) => ({ id: page.pageId, sequence })),
            this.options.requests.beforeSend(() => {
              if (this.destroyed || !this.options.active()) throw new ConnectionError("cancelled");
            }),
          );
        } catch (error) {
          if (error instanceof RequestsFull) this.due = Math.min(this.due, this.options.requests.next());
          else if (this.throttled(error)) this.due = Math.max(this.due, this.waitUntil);
          else if (error instanceof ConnectionError && error.details.serverCode === "mobile_generation_changed") {
            await this.options.refresh?.().catch(() => undefined);
          } else if (error instanceof ConnectionError && isTerminal(error)) this.due = Infinity;
          return;
        }
        if (result.unavailable.length) {
          for (const id of result.unavailable) {
            const entry = pages.get(id);
            if (!entry || !this.pages.has(entry.page)) continue;
            const position = entry.page.position();
            if (position?.generation === generation && position.epoch === entry.epoch) await entry.page.unavailable();
          }
          await this.options.refresh?.().catch(() => undefined);
        }
        for (const { id, sequence } of result.changed) {
          const entry = pages.get(id);
          if (entry && this.pages.has(entry.page)) await entry.page.changed(sequence).catch(() => undefined);
        }
      }
    }
  }
}
