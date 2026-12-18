import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryDelay, watchCollab, type CollabState } from "../src/editor/collabStatus";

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
let state: CollabState | undefined;
let denied: ReturnType<typeof vi.fn<() => void>>;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  provider = new FakeProvider();
  state = undefined;
  denied = vi.fn<() => void>();
  stop = watchCollab(provider, (s) => (state = s), denied);
  provider.socket("connected");
  provider.synced();
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the editor's connection", () => {
  it("is live once the server's copy is in", () => {
    expect(state).toEqual({ connected: true, live: true, denied: false });
  });

  it("is not live when the server closes the page on a socket that stays open, and resets the socket to come back", () => {
    provider.closed();
    expect(state).toEqual({ connected: true, live: false, denied: false });
    vi.runAllTimers();
    expect(provider.close).toHaveBeenCalledTimes(1);
    // The provider reconnects, is authorized again and synced: live again.
    provider.socket("disconnected");
    expect(state).toEqual({ connected: false, live: false, denied: false });
    provider.socket("connected");
    provider.synced();
    expect(state).toEqual({ connected: true, live: true, denied: false });
  });

  it("leaves a closed socket to reconnect by itself", () => {
    provider.socket("disconnected");
    expect(state).toEqual({ connected: false, live: false, denied: false });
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
    expect(state).toEqual({ connected: true, live: false, denied: true });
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
    expect(state).toEqual({ connected: true, live: true, denied: false });
  });

  it("waits at most 30 seconds between checks, and stops listening when the editor closes", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(retryDelay)).toEqual([0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    provider.closed();
    stop();
    vi.runAllTimers();
    expect(provider.close).not.toHaveBeenCalled();
    expect(provider.listening).toBe(0);
  });
});
