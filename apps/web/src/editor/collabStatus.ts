import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { markSaved } from "../lib/saved";

/** The parts of a HocuspocusProvider (with its own socket) the editor's connection state is read from. */
export interface CollabProvider {
  isSynced: boolean;
  hasUnsyncedChanges: boolean;
  on(event: string, fn: (...args: never[]) => void): unknown;
  off(event: string, fn: (...args: never[]) => void): unknown;
  configuration: { websocketProvider: { status: string; webSocket: { close(): void } | null } };
}
type SavingProvider = Pick<CollabProvider, "isSynced" | "hasUnsyncedChanges" | "on" | "off">;

export const collabUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collab`;

/**
 * The editor's connection, as the person should see it.
 * - `connected`: the socket is open. In the starting state, a socket still opening counts too (it isn't lost yet);
 *   after the first change of status, only an open one does.
 * - `loaded`: the server's copy came in at least once (the page can be shown as it is).
 * - `live`: the server has the page open for this editor, authorized and synced: what is typed is sent and saved.
 * - `denied`: the server refused the page (put in the trash, access taken away): what is typed is not saved.
 */
export interface CollabState {
  connected: boolean;
  loaded: boolean;
  live: boolean;
  denied: boolean;
}

/**
 * What the editor shows with its text, given this device's copy of the page (`reading`: it is being read, a matter of
 * milliseconds; `hasLocal`: it has the text) and whether an exchange with the server takes long (`slow`).
 * - `waiting`: there is no text to show yet. With this device's copy, the text shows at once, whatever the server does.
 * - `notice`: the word on the connection, if there is something to say.
 * - `writable`: whether what is typed goes to the page's own text. A page this device doesn't have, whose server can't be
 *   reached, looks empty: what is typed there would mix with its real text once that comes.
 */
export function editorShows(
  { connected, loaded, live, denied }: CollabState,
  { online, reading, hasLocal, slow }: { online: boolean; reading: boolean; hasLocal: boolean; slow: boolean },
): { waiting: boolean; notice: "denied" | "offline" | "reconnecting" | "saving" | null; writable: boolean } {
  const waiting = !loaded && !hasLocal && (reading || connected);
  const writable = !denied && (loaded || hasLocal || (online && connected));
  if (denied) return { waiting, notice: "denied", writable };
  // Whether this device has the page is what "offline" tells: known once its copy is read.
  if (!connected && !(online && loaded)) return { waiting, notice: reading ? null : "offline", writable };
  // Online, coming back (the server reset the connection, or the page was closed on it), or slow to come the first time.
  if (loaded ? !live || !connected : hasLocal && slow) return { waiting, notice: "reconnecting", writable };
  return { waiting, notice: loaded && slow ? "saving" : null, writable };
}

/**
 * Pages with something typed here that the server hasn't confirmed: still so after leaving the page and coming back. By
 * account: the next one to sign in in this tab has not typed it.
 */
const unsent = new Set<string>();
const unsentKey = (accountId: string | undefined, pageId: string) => `${accountId}:${pageId}`;

/** Typed here: neither the server's nor what this device kept. */
const isTyped = (origin: unknown, provider: SavingProvider) => origin !== provider && !(origin instanceof IndexeddbPersistence);

/**
 * Follows what is typed into a page until the server has it: marks the page as saved then, and says when an exchange with
 * the server takes long (`onSlow`). Not for a page only opened, whose first exchange ends the same way.
 */
export function watchSaves(pageId: string, accountId: string | undefined, provider: SavingProvider, doc: Y.Doc, onSlow: (slow: boolean) => void): () => void {
  const key = unsentKey(accountId, pageId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onUnsynced = ({ number }: { number: number }) => {
    if (number) return void (timer ??= setTimeout(() => onSlow(true), 1500));
    clearTimeout(timer);
    timer = undefined;
    onSlow(false);
    if (unsent.delete(key)) markSaved(pageId, true);
  };
  const onUpdate = (_: Uint8Array, origin: unknown) => {
    if (origin === provider) {
      if (provider.isSynced) markSaved(pageId, false);
    } else if (isTyped(origin, provider)) unsent.add(key);
  };
  provider.on("unsyncedChanges", onUnsynced);
  doc.on("update", onUpdate);
  // Typed before the page was left, and kept open since (document-pool.ts): what became of it meanwhile is told now.
  if (provider.isSynced && unsent.has(key)) onUnsynced({ number: Number(provider.hasUnsyncedChanges) });
  return () => {
    clearTimeout(timer);
    onSlow(false);
    provider.off("unsyncedChanges", onUnsynced);
    doc.off("update", onUpdate);
  };
}

const UNSENT = "unsent";

/**
 * Keeps, beside this device's copy of the page, whether it has something the server hasn't confirmed: so a page that was
 * reloaded is still called saved (`watchSaves`) once what was typed before is sent.
 */
export function keepUnsent(
  pageId: string,
  accountId: string | undefined,
  provider: SavingProvider,
  doc: Y.Doc,
  kept: Pick<IndexeddbPersistence, "whenSynced" | "get" | "set" | "del">,
) {
  const key = unsentKey(accountId, pageId);
  let stopped = false;
  let marked = false;
  const mark = (next: boolean) => {
    if (marked === next) return;
    marked = next;
    // Without it only the word "Saved" is missing after a reload.
    void Promise.resolve(next ? kept.set(UNSENT, 1) : kept.del(UNSENT)).catch(() => {});
  };
  const onUpdate = (_: Uint8Array, origin: unknown) => {
    if (isTyped(origin, provider)) mark(true);
  };
  const onUnsynced = ({ number }: { number: number }) => {
    if (!number) mark(false);
  };
  if (unsent.has(key)) mark(true);
  doc.on("update", onUpdate);
  provider.on("unsyncedChanges", onUnsynced);
  // Read once the kept text is in the document: from then on, the provider counts it as unsent until the server has it.
  void kept.whenSynced
    .then(() => kept.get(UNSENT))
    .then((found) => {
      if (stopped || !found) return;
      marked = true;
      if (provider.isSynced && !provider.hasUnsyncedChanges) {
        mark(false);
        markSaved(pageId, true);
      } else unsent.add(key);
    })
    .catch(() => {});
  return () => {
    stopped = true;
    doc.off("update", onUpdate);
    provider.off("unsyncedChanges", onUnsynced);
  };
}

/** The connection of one provider, for `useSyncExternalStore`: `get` always returns the current state. */
export interface CollabWatch {
  get(): CollabState;
  subscribe(listener: () => void): () => void;
  stop(): void;
}

/** Waits before resetting the socket again, after a reset that didn't bring the page back: 1 s, 2 s, 4 s… up to 30 s. */
export const retryDelay = (attempt: number) => (attempt === 0 ? 0 : Math.min(30_000, 1_000 * 2 ** (attempt - 1)));

/**
 * Follows a provider's connection and brings it back by itself where it can. Start it as soon as the provider is made:
 * a refusal is only known from its event. The starting state is read from the provider and its socket, so a socket that
 * already failed (opened offline) shows as such.
 *
 * The server can close one page on a socket that stays open (older servers do so when a page is moved or put in the
 * trash, and when it is locked): the provider then stops syncing that page without asking for it again, while the
 * socket still reads as connected. The socket is reset here, so the provider reconnects, is authorized again and sends
 * what was typed meanwhile, or is refused. A refusal is checked again later, with a growing delay (a page restored
 * from the trash, a share given back).
 */
export function watchCollab(provider: CollabProvider, onDenied?: () => void): CollabWatch {
  const socket = provider.configuration.websocketProvider;
  let state: CollabState = {
    connected: socket.status !== "disconnected",
    loaded: provider.isSynced,
    live: provider.isSynced,
    denied: false,
  };
  const listeners = new Set<() => void>();
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (change: Partial<CollabState>) => {
    const next = { ...state, ...change };
    if (next.connected === state.connected && next.loaded === state.loaded && next.live === state.live && next.denied === state.denied) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Still open, but not syncing this page: closing it makes the provider reconnect (it keeps trying while wanted).
      if (socket.status === "connected" && !provider.isSynced) socket.webSocket?.close();
    }, retryDelay(attempts++));
  };
  const onStatus = ({ status }: { status: string }) => set({ connected: status === "connected" });
  const onSynced = () => {
    attempts = 0;
    clearTimeout(timer);
    set({ loaded: true, live: true, denied: false });
  };
  const onClose = () => {
    set({ live: false });
    // The socket closed: it reconnects by itself. Only the page was closed: the socket is reset.
    if (socket.status === "connected") reset();
  };
  const onFailed = () => {
    set({ live: false, denied: true });
    onDenied?.();
    attempts = Math.max(attempts, 1);
    reset();
  };
  provider.on("status", onStatus);
  provider.on("synced", onSynced);
  provider.on("close", onClose);
  provider.on("authenticationFailed", onFailed);
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      clearTimeout(timer);
      listeners.clear();
      provider.off("status", onStatus);
      provider.off("synced", onSynced);
      provider.off("close", onClose);
      provider.off("authenticationFailed", onFailed);
    },
  };
}
