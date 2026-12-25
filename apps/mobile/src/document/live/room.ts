import * as Y from "yjs";
import type { Socket, SocketClosed } from "../../connection/socket";
import { monotonic } from "../edit/send";
import type { Selection } from "../input/protocol";
import { caretOf, type Caret } from "./caret";
import { Peers, type Peer } from "./presence";
import { authFrame, awarenessFrame, awarenessId, keepAliveFrame, LIVE_VECTOR_LIMIT, readFrame, syncFrame } from "./protocol";

/** Presence is renewed this often, and access is read again: other clients forget one that does not within 30 seconds. */
export const HEARTBEAT = 15_000;
/** A caret that moves is sent at most this often; the server takes 20 updates a second. */
export const CARET_INTERVAL = 200;
/** A socket that has not been admitted by then is given up. The server waits 10 seconds for the first frame. */
export const CONNECT_TIMEOUT = 20_000;
/** A room without a reply to a state vector takes presence only once it is loaded, which it does not say. */
export const SETTLE_DELAY = 1_000;
/** A connection that comes back within this keeps the names on screen. */
export const PEERS_GRACE = 5_000;
const LASTING = 30_000;
const MINUTE = 60_000;
const LONGEST_BACKOFF = 60_000;

type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };

/** What a room asks of the account it belongs to (`LiveRooms`). */
export type LiveServices = {
  /** The page's restore generation while this iPad may show it and nothing about it is locked or being checked. */
  access(pageId: string): Promise<{ generation: string } | undefined>;
  /** The live routes the server advertises. */
  discovery(): { path: string; presence: boolean } | undefined;
  /** Whether the account is online and the app is not in the background. */
  online(): boolean;
  /** Opens a socket to the account's server (`ConnectionClient`, `openSocket`). */
  connect(
    path: string,
    live: {
      hello: (accessToken: string) => Promise<Uint8Array>;
      message: (bytes: Uint8Array) => void;
      closed: (event: SocketClosed) => void;
      rejected?: string;
      signal: AbortSignal;
    },
  ): Promise<Socket>;
  /** Who the person is to others on the page. */
  user(): { name: string; color: string };
  digest(text: string): Promise<Uint8Array>;
  randomBytes(length: number): Uint8Array;
  /** Asks the catalog to refresh, after the server says that access or the restore generation changed. */
  refresh?: () => Promise<unknown>;
  timers?: Timers;
  clock?: () => number;
  jitter?: () => number;
};

/** One place on screen that shows the page: the native editor or the read view. */
export type LiveTarget = {
  /** The page's text is on screen, from a copy this account may read. */
  shows(): boolean;
  /**
   * Reads the page soon, by the path every read takes; nothing of a live frame is applied. `lacks` tells whether the
   * copy on screen lacks what the frame brought, and is not asked while a read waits already.
   */
  read(lacks?: () => boolean): void;
  /** The editing document, for the caret and to tell the iPad's own changes from others'. */
  doc?(): Y.Doc | undefined;
  /** Whether the person can type there now: only then is a caret sent. */
  edits?(): boolean;
};

export type CloseAction = "again" | "token" | "refresh" | "unavailable" | "minute" | "stop";

const byReason = new Map<string, CloseAction>([
  ["access_token_expired", "token"],
  ["session_ended", "token"],
  ["bad_token", "token"],
  ["revalidate", "refresh"],
  ["mobile_generation_changed", "refresh"],
  ["document_unavailable", "unavailable"],
  // The account's next request ends the session, with its recovery: a socket's word alone does not.
  ["session_expired", "unavailable"],
  ["session_revoked", "unavailable"],
  ["retry_in_60", "minute"],
]);

/**
 * What to do about a closed connection, by the server's table. `denied` is the reason of a refused first frame, which
 * the close that follows repeats at most in part.
 *
 * - `again`: a fresh socket after a back-off.
 * - `token`: the same, with a renewed access token.
 * - `refresh`: the same, and the catalog and the page are read again.
 * - `unavailable`: like `refresh`, but not before a minute.
 * - `minute`: a fresh socket after a minute.
 * - `stop`: nothing until the page is opened again, the app returns or the connection does.
 */
export function closeAction({ code, reason }: SocketClosed, denied?: string): CloseAction {
  if (denied !== undefined) return byReason.get(denied) ?? "again";
  switch (code) {
    case 0:
      // Not a close frame: the network's failure, or the end of the account's session on this iPad.
      return reason === "signed_out" ? "stop" : "again";
    case 4000:
      return byReason.get(reason) ?? "refresh";
    case 4205:
      return "refresh";
    case 4401:
    case 1009:
      return "stop";
    case 4403:
    case 4429:
      return byReason.get(reason) ?? "again";
    default:
      return "again";
  }
}

/** One connection to the room. Its events are ignored once it is no longer the room's. */
type Link = {
  generation: string;
  abort: AbortController;
  socket?: Socket;
  token?: string;
  clientId?: number;
  clock: number;
  denied?: string;
  /** When the server admitted it. */
  since?: number;
  /** The room is loaded: it takes presence now. */
  ready?: boolean;
  /** What the server holds, once it said so. */
  held?: Map<number, number>;
  sent?: { state: string; at: number };
  /** The admission's deadline, then the wait for the room to load. */
  timer?: unknown;
  beat?: unknown;
};

export class LivePane {
  /** What the person selected last here, and whether the text has the keyboard's focus. */
  selection?: { value: Selection; focused: boolean; at: number };

  constructor(
    private readonly room: LiveRoom,
    readonly target: LiveTarget,
  ) {}

  /** Who else is on the page. */
  readonly peers = (): readonly Peer[] => this.room.peers;
  readonly subscribe = (listener: () => void): (() => void) => this.room.subscribe(listener);

  /** The page came on screen or went, or may be edited now or no more. */
  update() {
    this.room.changed();
  }

  select(value: Selection, focused: boolean) {
    this.selection = { value, focused, at: this.room.now() };
    this.room.present();
  }

  close() {
    this.room.leave(this);
  }
}

/**
 * One page's live room while the page is on screen. It tells the iPad that others changed the page, so that the text is
 * read soon (`LiveTarget.read`) instead of at the next poll, and who is there; and tells them who is on the iPad and
 * where their caret is. It never applies a frame to the page and stores nothing.
 */
export class LiveRoom {
  private readonly panes = new Set<LivePane>();
  private readonly listeners = new Set<() => void>();
  private readonly people = new Peers();
  /** The client IDs this device had in the room: a former one can still be there while the server drops it. */
  private readonly own = new Set<number>();
  private link?: Link;
  private failures = 0;
  /** Monotonic time before which no socket is opened: `retryAt` a back-off, which `wake` ends; `notBefore` the server's wait. */
  private retryAt = 0;
  private notBefore = 0;
  private stopped = false;
  private rejected?: string;
  private retry?: unknown;
  private grace?: unknown;
  private caretTimer?: unknown;
  private caret?: Caret;
  private settling = false;
  private again = false;
  private closed = false;

  constructor(
    readonly pageId: string,
    private readonly services: LiveServices,
    /** Whether the account may open one more socket: the server admits four a device. */
    private readonly admits: (room: LiveRoom) => boolean,
    private readonly left: (room: LiveRoom) => void,
  ) {}

  get peers() {
    return this.people.list;
  }

  /** Whether a socket is open or opening. */
  get connected() {
    return !!this.link;
  }

  now() {
    return (this.services.clock ?? monotonic)();
  }

  private get timers(): Timers {
    return this.services.timers ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as never) };
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  join(target: LiveTarget): LivePane {
    const pane = new LivePane(this, target);
    this.panes.add(pane);
    this.changed();
    return pane;
  }

  leave(pane: LivePane) {
    if (!this.panes.delete(pane)) return;
    if (this.panes.size) return this.changed();
    this.destroy();
    this.left(this);
  }

  /** Something the connection depends on may have changed. */
  changed() {
    if (!this.wanted()) this.disconnect();
    void this.settle();
    this.present();
  }

  /** The app or the connection is back: a connection that waited is tried again at once. */
  wake() {
    this.failures = 0;
    this.retryAt = 0;
    this.stopped = false;
    this.changed();
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.disconnect();
    this.listeners.clear();
    this.panes.clear();
  }

  private wanted() {
    return !this.closed && !this.stopped && this.services.online() && !!this.services.discovery() && [...this.panes].some(({ target }) => target.shows());
  }

  /** Closes the connection and forgets who was there: the server drops this device's presence with its socket. */
  private disconnect() {
    const link = this.link;
    this.link = undefined;
    if (link) this.release(link);
    this.clear("retry");
    this.clear("grace");
    this.clear("caretTimer");
    this.caret = undefined;
    if (this.people.clear()) this.publish();
  }

  private release(link: Link) {
    link.abort.abort();
    link.socket?.close();
    this.timers.clearTimeout(link.timer);
    this.timers.clearTimeout(link.beat);
  }

  private clear(timer: "retry" | "grace" | "caretTimer") {
    if (this[timer] !== undefined) this.timers.clearTimeout(this[timer]);
    this[timer] = undefined;
  }

  private publish() {
    for (const listener of [...this.listeners]) listener();
  }

  /** Brings the connection in line with what is wanted and allowed now. Access is read before every connection. */
  private async settle() {
    if (this.settling) {
      this.again = true;
      return;
    }
    this.settling = true;
    try {
      do {
        this.again = false;
        if (!this.wanted()) continue;
        const access = await this.services.access(this.pageId).catch(() => undefined);
        if (this.again) continue;
        if (!this.wanted() || !access || (this.link && this.link.generation !== access.generation)) this.disconnect();
        if (access && this.wanted() && !this.link) this.open(access.generation);
      } while (this.again);
    } finally {
      this.settling = false;
    }
  }

  private open(generation: string) {
    this.clear("retry");
    const wait = Math.max(this.retryAt, this.notBefore) - this.now();
    if (wait > 0) {
      this.retry = this.timers.setTimeout(() => {
        this.retry = undefined;
        void this.settle();
      }, wait);
      return;
    }
    const discovery = this.services.discovery();
    if (!discovery || !this.admits(this)) return;
    const link: Link = { generation, abort: new AbortController(), clock: 0 };
    this.link = link;
    const current = () => this.link === link;
    link.timer = this.timers.setTimeout(() => this.ended(link, { code: 0, reason: "", error: "timeout" }), CONNECT_TIMEOUT);
    const nonce = Array.from(this.services.randomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    this.services
      .connect(discovery.path, {
        rejected: this.rejected,
        signal: link.abort.signal,
        hello: async (token) => {
          link.token = token;
          link.clientId = awarenessId(await this.services.digest(`${token}:${nonce}`));
          return authFrame(this.pageId, `${token}.${generation}.${nonce}`);
        },
        message: (bytes) => {
          if (!current()) return;
          try {
            this.receive(link, bytes);
          } catch {
            // A frame this iPad cannot read says nothing: the page is read anyway, by polling.
          }
        },
        closed: (event) => this.ended(link, event),
      })
      .then(
        (socket) => {
          link.socket = socket;
          if (!current()) socket.close();
        },
        () => this.ended(link, { code: 0, reason: "", error: "connect" }),
      );
  }

  /** The connection ended, or never came to be. */
  private ended(link: Link, event: SocketClosed) {
    if (this.link !== link) return;
    this.link = undefined;
    this.release(link);
    this.clear("caretTimer");
    this.caret = undefined;
    const now = this.now();
    if (link.since !== undefined && now - link.since >= LASTING) this.failures = 0;
    const action = closeAction(event, link.denied);
    if (action === "stop") {
      this.stopped = true;
      return this.disconnect();
    }
    // The names stay for a moment, as the server ends every connection with its access token, within 12 minutes.
    this.people.age();
    this.clear("grace");
    this.grace = this.timers.setTimeout(() => this.forgetOld(), PEERS_GRACE);
    if (action === "token") this.rejected = link.token;
    const first = action === "token" && this.failures === 0;
    this.retryAt = now + (first ? 0 : Math.min(LONGEST_BACKOFF, 1_000 * 2 ** this.failures) * (0.5 + (this.services.jitter ?? Math.random)()));
    this.failures++;
    if (action === "minute" || action === "unavailable") this.notBefore = now + MINUTE;
    if (action === "refresh" || action === "unavailable") {
      this.read();
      void this.services.refresh?.().catch(() => undefined);
    }
    void this.settle();
  }

  private forgetOld() {
    this.clear("grace");
    if (this.people.dropOld()) this.publish();
  }

  private receive(link: Link, bytes: Uint8Array) {
    const frame = readFrame(this.pageId, bytes);
    switch (frame?.type) {
      case "denied":
        link.denied = frame.reason;
        return;
      case "authenticated":
        return this.admitted(link);
      case "awareness":
        if (this.people.apply(frame.entries, this.own, this.now())) this.publish();
        return;
      case "vector":
        link.held = frame.clocks;
        return this.loaded(link);
      case "update": {
        // What the server holds has grown by this.
        if (link.held) for (const [client, clock] of Y.parseUpdateMeta(frame.update).to) link.held.set(client, Math.max(clock, link.held.get(client) ?? 0));
        this.read(frame.update);
        if (link.ready) this.present();
      }
    }
  }

  private admitted(link: Link) {
    if (link.since !== undefined) return;
    link.since = this.now();
    this.rejected = undefined;
    this.own.add(link.clientId!);
    this.timers.clearTimeout(link.timer);
    link.timer = this.timers.setTimeout(() => this.loaded(link), SETTLE_DELAY);
    this.clear("grace");
    this.grace = this.timers.setTimeout(() => this.forgetOld(), SETTLE_DELAY);
    const doc = this.doc();
    const vector = doc && Y.encodeStateVector(doc);
    // The reply says what the iPad lacks. Without one, only a read can tell.
    if (vector && vector.length <= LIVE_VECTOR_LIMIT) link.socket?.send(syncFrame(this.pageId, vector));
    else this.read();
    const beat = (count: number) => {
      link.beat = this.timers.setTimeout(() => {
        if (this.link !== link) return;
        if (this.people.expire(this.now())) this.publish();
        if (this.services.discovery()?.presence) this.send(link);
        else if (count % 2) link.socket?.send(keepAliveFrame(this.pageId));
        beat(count + 1);
        // Permission to show the page offline, and with it to be there, can run out without a word from the server.
        void this.settle();
      }, HEARTBEAT);
    };
    beat(0);
  }

  private loaded(link: Link) {
    if (this.link !== link || link.ready) return;
    link.ready = true;
    this.timers.clearTimeout(link.timer);
    this.present();
  }

  private doc(): Y.Doc | undefined {
    for (const { target } of this.panes) {
      const doc = target.doc?.();
      if (doc && !doc.isDestroyed) return doc;
    }
  }

  /** Asks each pane for a read, unless its document already holds all of `update`, as it does the iPad's own edits. */
  private read(update?: Uint8Array) {
    for (const { target } of this.panes) {
      target.read(
        update &&
          (() => {
            const doc = target.doc?.();
            return !doc || doc.isDestroyed || !holds(doc, update);
          }),
      );
    }
  }

  /** Sends this person's presence if it changed: their name, and their caret where they edit the page. */
  present() {
    const link = this.link;
    if (!link?.ready || !this.services.discovery()?.presence) return;
    if (this.caretTimer !== undefined) return;
    const wait = (link.sent?.at ?? -Infinity) + CARET_INTERVAL - this.now();
    if (wait > 0) {
      this.caretTimer = this.timers.setTimeout(() => {
        this.caretTimer = undefined;
        this.present();
      }, wait);
      return;
    }
    const before = link.sent?.state;
    if (this.state(link) !== before) this.send(link);
  }

  private state(link: Link): string {
    const pane = [...this.panes]
      .filter(({ target, selection }) => selection?.focused && target.shows() && target.edits?.())
      .sort((a, b) => b.selection!.at - a.selection!.at)[0];
    const doc = pane?.target.doc?.();
    // Undefined: the caret stands on text the server does not have yet. It moves when the text arrives (`receive`).
    this.caret = doc && !doc.isDestroyed ? (caretOf(doc, pane!.selection!.value, link.held) ?? this.caret) : undefined;
    return JSON.stringify({ user: this.services.user(), ...(this.caret && { cursor: this.caret }) });
  }

  private send(link: Link) {
    if (!link.ready || !link.socket) return;
    const state = this.state(link);
    link.sent = { state, at: this.now() };
    link.socket.send(awarenessFrame(this.pageId, link.clientId!, ++link.clock, state));
  }
}

/** Whether `doc` has all of an update: its own edits come back from the room, and need no read. */
function holds(doc: Y.Doc, update: Uint8Array): boolean {
  try {
    const { to } = Y.parseUpdateMeta(update);
    // Others' typing is known by its clocks alone; deletions need the whole comparison.
    for (const [client, clock] of to) if (Y.getState(doc.store, client) < clock) return false;
    return Y.snapshotContainsUpdate(Y.snapshot(doc), update);
  } catch {
    return false;
  }
}
