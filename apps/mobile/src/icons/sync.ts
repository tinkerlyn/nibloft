import { ConnectionError, isUnreachable } from "../connection/errors";
import {
  customIconImages,
  downloadIcon,
  fetchLibrary,
  parseLibrary,
  releaseStale,
  resolveLibrary,
  withCachedImages,
  type CustomIcon,
  type LibraryRemote,
  type LibraryReplica,
} from "./library";

/*
 * One account's custom icon library on this device, shared by every window of the account: the saved list, the
 * images already cached, and the work of bringing both up to date. The list is fetched when the account connects and
 * when the picker opens (at most once a minute). Images are fetched only when something asks to draw them: a page
 * icon on screen, a recently used icon, or a cell of the picker's Custom tab scrolled into view.
 */

export type LibraryState = { icons?: CustomIcon[]; images: ReadonlyMap<string, string> };

export type LibrarySyncDeps = {
  replica: () => Promise<LibraryReplica & { restoredFromBackup?: boolean }>;
  remote: LibraryRemote;
  readSaved: () => string | null | undefined;
  writeSaved: (json: string) => void;
  /**
   * Whether the account is still signed in on this device. Signing out clears its device preferences as soon as the
   * connection lets go of it, which can be before its windows unmount: from then on nothing is written.
   */
  active?: () => boolean;
  now?: () => number;
  /** Runs `run` after `ms`; returns a cancel. */
  later?: (run: () => void, ms: number) => () => void;
};

/** A list fetched (or tried) less than this long ago is fresh enough when the picker opens again. */
export const listInterval = 60_000;
/** Images fetched per minute at most, well under the server's own limit for them. */
export const downloadsPerMinute = 50;
/** How long to wait after "too many requests" when the server gives no time. */
export const throttledWait = 60_000;

const noImages: ReadonlyMap<string, string> = new Map();
const minute = 60_000;

const defaultLater = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

export class IconLibrarySync {
  private state: LibraryState = { images: noImages };
  private readonly listeners = new Set<() => void>();
  private readonly controller = new AbortController();
  private readonly now: () => number;
  private readonly later: (run: () => void, ms: number) => () => void;
  private online = false;
  private listing?: Promise<void>;
  private listed = false;
  private lastList = -Infinity;
  private downloading?: Promise<void>;
  private again = false;
  /** Icon ids something asked to draw that are not on this device yet. */
  private readonly wanted = new Set<string>();
  /** Ids whose image failed since the last list: tried again after the next one. */
  private readonly failed = new Set<string>();
  /** When each image fetch of the last minute started. */
  private started: number[] = [];
  private pausedUntil = 0;
  private wake?: () => void;
  /** Settles once the saved list has been matched with the images already on this device. */
  private cached: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LibrarySyncDeps) {
    this.now = deps.now ?? Date.now;
    this.later = deps.later ?? defaultLater;
  }

  get stopped() {
    return this.controller.signal.aborted;
  }

  readonly getSnapshot = () => this.state;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Shows the saved list at once, then with the images already on this device. */
  start() {
    const saved = parseLibrary(this.read());
    if (!saved) return;
    this.publish(saved.icons);
    this.cached = this.deps
      .replica()
      .then((replica) => withCachedImages(replica, saved.icons))
      .then((icons) => {
        // A list fetched meanwhile is newer.
        if (!this.listed) this.publish(icons);
      })
      .catch(() => undefined);
  }

  setOnline(online: boolean) {
    this.online = online;
    if (online) this.pump();
  }

  /** Fetches the list, unless one was fetched (or tried) less than a minute ago. */
  readonly refresh = (force = false) => {
    if (this.stopped || !this.online || this.listing || (!force && this.now() - this.lastList < listInterval)) return;
    // A failed attempt waits as long as a successful one before the next.
    this.lastList = this.now();
    this.listing = this.list()
      .catch(() => undefined)
      .finally(() => {
        this.listing = undefined;
      });
  };

  /** Asks for the images of these icon values (`icon:<id>`) to be fetched, if they are not on this device. */
  readonly want = (values: Iterable<string | null | undefined>) => {
    if (this.stopped) return;
    let added = false;
    for (const value of values) {
      if (!value?.startsWith("icon:")) continue;
      const id = value.slice("icon:".length);
      if (this.wanted.has(id) || this.state.images.has(value)) continue;
      this.wanted.add(id);
      added = true;
    }
    if (added) this.pump();
  };

  /** Whether the library lists this icon value, so this device can fetch and keep its image. */
  lists(value: string) {
    return !!this.state.icons?.some((icon) => "icon:" + icon.id === value);
  }

  /** Resolves once no list or image fetch is running. */
  async settled() {
    while (this.listing || this.downloading) await (this.listing ?? this.downloading);
  }

  /** Stops all work for good: nothing is fetched, saved or shown after this. */
  stop() {
    this.controller.abort();
    this.wake?.();
    this.wake = undefined;
    this.listeners.clear();
  }

  /** Stopped, or the account signed out: then it stops for good. */
  private ended() {
    if (!this.stopped && this.deps.active?.() === false) this.stop();
    return this.stopped;
  }

  private read() {
    try {
      return this.deps.readSaved();
    } catch {
      return null;
    }
  }

  private publish(icons: CustomIcon[] | undefined) {
    if (this.stopped) return;
    this.state = { icons, images: icons ? customIconImages(icons) : noImages };
    for (const listener of this.listeners) listener();
  }

  private async list() {
    const signal = this.controller.signal;
    const replica = await this.deps.replica();
    // A device restored from a backup waits until the account is set up again.
    if (replica.restoredFromBackup || signal.aborted) return;
    const fetched = await fetchLibrary(this.deps.remote, signal);
    if (this.ended()) return;
    const library = resolveLibrary(fetched, this.state.icons);
    try {
      this.deps.writeSaved(JSON.stringify(library));
    } catch {
      // Without the saved list the picker waits for the next online refresh.
    }
    await releaseStale(replica, library, signal);
    const icons = await withCachedImages(replica, library.icons);
    if (signal.aborted) return;
    this.listed = true;
    this.failed.clear();
    this.publish(icons);
    this.pump();
  }

  private pump() {
    if (this.stopped || !this.online || this.wake) return;
    if (this.downloading) {
      // Asked while the loop may already be past its last check: run it once more when it ends.
      this.again = true;
      return;
    }
    this.again = false;
    this.downloading = this.drain()
      .catch(() => undefined)
      .finally(() => {
        this.downloading = undefined;
        if (this.again) this.pump();
      });
  }

  private next() {
    return this.state.icons?.find((icon) => !icon.uri && this.wanted.has(icon.id) && !this.failed.has(icon.id));
  }

  private sleep(ms: number) {
    this.wake = this.later(
      () => {
        this.wake = undefined;
        this.pump();
      },
      Math.max(ms, 1_000),
    );
  }

  private async drain() {
    const signal = this.controller.signal;
    // Icons drawn at launch ask before the saved list knows which images are already here: never fetch those again.
    await this.cached;
    if (!this.next()) return;
    const replica = await this.deps.replica();
    if (replica.restoredFromBackup) return;
    for (let icon = this.next(); icon && !this.ended() && this.online; icon = this.next()) {
      const now = this.now();
      if (now < this.pausedUntil) return this.sleep(this.pausedUntil - now);
      this.started = this.started.filter((time) => now - time < minute);
      if (this.started.length >= downloadsPerMinute) return this.sleep(minute - (now - this.started[0]!));
      this.started.push(now);
      let uri: string;
      try {
        uri = await downloadIcon(replica, this.deps.remote, icon, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ConnectionError && error.code === "throttled") {
          // Stop at the first refusal and resume once the server allows it again.
          this.pausedUntil = this.now() + (error.details.retryAfterMs ?? throttledWait);
          return this.sleep(this.pausedUntil - this.now());
        }
        // Offline: wait for the next connection or request. Anything else: try again after the next list.
        if (error instanceof ConnectionError && isUnreachable(error)) return;
        this.failed.add(icon.id);
        continue;
      }
      if (signal.aborted) return;
      this.wanted.delete(icon.id);
      const id = icon.id;
      this.publish(this.state.icons?.map((entry) => (entry.id === id && entry.sha256 === icon.sha256 ? { ...entry, uri } : entry)));
    }
  }
}

const libraries = new Map<string, { sync: IconLibrarySync; users: number }>();

/**
 * The account's library, shared by every window showing it. Each user releases it when it unmounts, signs out, or the
 * server stops offering custom icons; the last release stops all its work.
 */
export function acquireIconLibrary(key: string, create: () => IconLibrarySync) {
  let entry = libraries.get(key);
  if (!entry) {
    entry = { sync: create(), users: 0 };
    libraries.set(key, entry);
    entry.sync.start();
  }
  const held = entry;
  held.users++;
  let released = false;
  return {
    sync: held.sync,
    release() {
      if (released) return;
      released = true;
      if (--held.users > 0) return;
      if (libraries.get(key) === held) libraries.delete(key);
      held.sync.stop();
    },
  };
}
