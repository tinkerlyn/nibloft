import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorShows, retryDelay, watchCollab, type CollabState, type CollabWatch } from "../src/editor/collabStatus";

/** A provider with its own socket, emitting what HocuspocusProvider emits, in the same order. */
class FakeProvider {
  isSynced = false;
  close = vi.fn();
  configuration = { websocketProvider: { status: "connecting", webSocket: { close: this.close } as { close(): void } | null } };
  private listeners = new Map<string, Set<(arg?: unknown) => void>>();
  on(event: string, fn: (...args: never[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn as (arg?: unknown) => void);
  }
  off(event: string, fn: (...args: never[]) => void) {
    this.listeners.get(event)?.delete(fn as (arg?: unknown) => void);
  }
  private emit(event: string, arg?: unknown) {
    for (const fn of this.listeners.get(event) ?? []) fn(arg);
  }
  socket(status: "connecting" | "connected" | "disconnected") {
    this.configuration.websocketProvider.status = status;
    this.emit("status", { status });
    // A closed socket closes its pages: the provider hears it after the socket's status.
    if (status === "disconnected") this.closed();
  }
  synced() {
    this.isSynced = true;
    this.emit("synced", { state: true });
  }
  /** The server closed this page (or the socket closed): the provider is no longer synced. */
  closed() {
    this.isSynced = false;
    this.emit("close", { event: { code: 1000, reason: "" } });
  }
  refused() {
    this.emit("authenticationFailed", { reason: "forbidden" });
  }
  get listening() {
    return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}

let provider: FakeProvider;
let watch: CollabWatch;
let state: CollabState | undefined;
let denied: ReturnType<typeof vi.fn<() => void>>;
let stop: () => void;

/** Watches a provider the way PageEditor reads it (useSyncExternalStore): the latest state after each change. */
function follow(p: FakeProvider, onDenied?: () => void) {
  const w = watchCollab(p, onDenied);
  w.subscribe(() => (state = w.get()));
  return w;
}

beforeEach(() => {
  vi.useFakeTimers();
  provider = new FakeProvider();
  state = undefined;
  denied = vi.fn<() => void>();
  watch = follow(provider, denied);
  stop = () => watch.stop();
  provider.socket("connected");
  provider.synced();
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the editor's connection, from the start", () => {
  it("reads the provider and its socket as they are when the editor starts following them", () => {
    const opening = new FakeProvider();
    expect(watchCollab(opening).get()).toEqual({ connected: true, loaded: false, live: false, denied: false });
    const failed = new FakeProvider();
    failed.socket("disconnected");
    expect(watchCollab(failed).get()).toEqual({ connected: false, loaded: false, live: false, denied: false });
    const ready = new FakeProvider();
    ready.socket("connected");
    ready.synced();
    expect(watchCollab(ready).get()).toEqual({ connected: true, loaded: true, live: true, denied: false });
  });

  it("shows offline a page opened while the server can't be reached, even if its socket failed before", async () => {
    vi.useRealTimers();
    // Use the workspace server's ws implementation, which emits close after a refused connection on Node 22.
    const WebSocketPolyfill = createRequire(new URL("../../server/package.json", import.meta.url))("ws");
    // A port nothing listens on: the first attempt fails at once, like a browser without network.
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    const document = new Y.Doc();
    let disconnected!: () => void;
    const failed = new Promise<void>((resolve) => (disconnected = resolve));
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: `ws://127.0.0.1:${port}/collab`,
      WebSocketPolyfill,
      onStatus: ({ status }) => {
        if (status === "disconnected") disconnected();
      },
    });
    const real = new HocuspocusProvider({ websocketProvider, name: "page", document, token: "session" });
    real.attach();
    try {
      await failed;
      expect(real.configuration.websocketProvider.status).toBe("disconnected");
      const late = watchCollab(real);
      expect(late.get()).toMatchObject({ connected: false, loaded: false });
      late.stop();
    } finally {
      real.destroy();
      websocketProvider.destroy();
      document.destroy();
    }
  }, 3000);
});

describe("the editor's connection", () => {
  it("is live once the server's copy is in", () => {
    expect(state).toEqual({ connected: true, loaded: true, live: true, denied: false });
  });

  it("is not live when the server closes the page on a socket that stays open, and resets the socket to come back", () => {
    provider.closed();
    expect(state).toEqual({ connected: true, loaded: true, live: false, denied: false });
    vi.runAllTimers();
    expect(provider.close).toHaveBeenCalledTimes(1);
    // The provider reconnects, is authorized again and synced: live again.
    provider.socket("disconnected");
    expect(state).toEqual({ connected: false, loaded: true, live: false, denied: false });
    provider.socket("connected");
    provider.synced();
    expect(state).toEqual({ connected: true, loaded: true, live: true, denied: false });
  });

  it("leaves a closed socket to reconnect by itself", () => {
    provider.socket("disconnected");
    expect(state).toEqual({ connected: false, loaded: true, live: false, denied: false });
    vi.runAllTimers();
    expect(provider.close).not.toHaveBeenCalled();
  });

  it("does not reset a socket that came back meanwhile", () => {
    provider.closed();
    provider.synced();
    vi.runAllTimers();
    expect(provider.close).not.toHaveBeenCalled();
    expect(state?.live).toBe(true);
  });

  it("shows a refused page as not saved, asks why, and checks again later with a growing delay", () => {
    provider.socket("disconnected");
    provider.socket("connected");
    provider.refused();
    expect(state).toEqual({ connected: true, loaded: true, live: false, denied: true });
    expect(denied).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(retryDelay(1));
    expect(provider.close).toHaveBeenCalledTimes(1);
    provider.socket("disconnected");
    provider.socket("connected");
    provider.refused();
    vi.advanceTimersByTime(retryDelay(1));
    expect(provider.close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(retryDelay(2) - retryDelay(1));
    expect(provider.close).toHaveBeenCalledTimes(2);
    // Restored, or shared again: accepted, and live.
    provider.socket("disconnected");
    provider.socket("connected");
    provider.synced();
    expect(state).toEqual({ connected: true, loaded: true, live: true, denied: false });
  });

  it("waits at most 30 seconds between checks, and stops listening when the editor closes", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(retryDelay)).toEqual([0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    provider.closed();
    stop();
    stop = () => {};
    vi.runAllTimers();
    expect(provider.close).not.toHaveBeenCalled();
    expect(provider.listening).toBe(0);
  });
});

describe("what the editor shows while a page opens", () => {
  const opening: CollabState = { connected: true, loaded: false, live: false, denied: false };
  const loaded: CollabState = { connected: true, loaded: true, live: true, denied: false };
  const device = { online: true, reading: false, hasLocal: false, slow: false };

  it("shows a page this device has at once, and says nothing of the connection unless it is slow to come", () => {
    expect(editorShows(opening, { ...device, reading: true })).toEqual({ waiting: true, notice: null });
    expect(editorShows(opening, { ...device, hasLocal: true })).toEqual({ waiting: false, notice: null });
    expect(editorShows(opening, { ...device, hasLocal: true, slow: true })).toEqual({ waiting: false, notice: "reconnecting" });
    expect(editorShows(loaded, { ...device, hasLocal: true })).toEqual({ waiting: false, notice: null });
  });

  it("waits for the server when this device doesn't have the page", () => {
    expect(editorShows(opening, device)).toEqual({ waiting: true, notice: null });
    expect(editorShows(opening, { ...device, slow: true })).toEqual({ waiting: true, notice: null });
    expect(editorShows(loaded, device)).toEqual({ waiting: false, notice: null });
  });

  it("calls a page opened offline offline once its copy is read, not while it is", () => {
    const lost = { ...opening, connected: false };
    const offline = { ...device, online: false };
    expect(editorShows(lost, { ...offline, reading: true })).toEqual({ waiting: true, notice: null });
    expect(editorShows(lost, { ...offline, hasLocal: true })).toEqual({ waiting: false, notice: "offline" });
    expect(editorShows(lost, offline)).toEqual({ waiting: false, notice: "offline" });
  });

  it("keeps the text while the connection comes and goes", () => {
    expect(editorShows({ ...loaded, live: false }, device)).toEqual({ waiting: false, notice: "reconnecting" });
    expect(editorShows({ ...loaded, live: false, denied: true }, device)).toEqual({ waiting: false, notice: "denied" });
    expect(editorShows(loaded, { ...device, slow: true })).toEqual({ waiting: false, notice: "saving" });
  });
});
