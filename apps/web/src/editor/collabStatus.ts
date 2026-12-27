/** The parts of a HocuspocusProvider (with its own socket) the editor's connection state is read from. */
export interface CollabProvider {
  isSynced: boolean;
  on(event: string, fn: (...args: never[]) => void): unknown;
  off(event: string, fn: (...args: never[]) => void): unknown;
  configuration: { websocketProvider: { status: string; webSocket: { close(): void } | null } };
}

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
 */
export function editorShows(
  { connected, loaded, live, denied }: CollabState,
  { online, reading, hasLocal, slow }: { online: boolean; reading: boolean; hasLocal: boolean; slow: boolean },
): { waiting: boolean; notice: "denied" | "offline" | "reconnecting" | "saving" | null } {
  const waiting = !loaded && !hasLocal && (reading || connected);
  if (denied) return { waiting, notice: "denied" };
  // Whether this device has the page is what "offline" tells: known once its copy is read.
  if (!connected && !(online && loaded)) return { waiting, notice: reading ? null : "offline" };
  // Online, coming back (the server reset the connection, or the page was closed on it), or slow to come the first time.
  if (loaded ? !live || !connected : hasLocal && slow) return { waiting, notice: "reconnecting" };
  return { waiting, notice: loaded && slow ? "saving" : null };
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
