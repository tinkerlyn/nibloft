import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import { editorShows, keepUnsent, retryDelay, watchCollab, watchSaves, type CollabState, type CollabWatch } from "../src/editor/collabStatus";
import * as saved from "../src/lib/saved";

/** A provider with its own socket, emitting what HocuspocusProvider emits, in the same order. */
class FakeProvider {
  isSynced = false;
  hasUnsyncedChanges = false;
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
  unsynced(number: number) {
    this.hasUnsyncedChanges = number > 0;
    // The provider's own: with its last change confirmed, it is synced.
    if (!number) this.isSynced = true;
    this.emit("unsyncedChanges", { number });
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
    expect(editorShows(opening, { ...device, reading: true })).toMatchObject({ waiting: true, notice: null });
    expect(editorShows(opening, { ...device, hasLocal: true })).toMatchObject({ waiting: false, notice: null });
    expect(editorShows(opening, { ...device, hasLocal: true, slow: true })).toMatchObject({ waiting: false, notice: "reconnecting" });
    expect(editorShows(loaded, { ...device, hasLocal: true })).toMatchObject({ waiting: false, notice: null });
  });

  it("waits for the server when this device doesn't have the page", () => {
    expect(editorShows(opening, device)).toMatchObject({ waiting: true, notice: null });
    expect(editorShows(opening, { ...device, slow: true })).toMatchObject({ waiting: true, notice: null });
    expect(editorShows(loaded, device)).toMatchObject({ waiting: false, notice: null });
  });

  it("calls a page opened offline offline once its copy is read, not while it is", () => {
    const lost = { ...opening, connected: false };
    const offline = { ...device, online: false };
    expect(editorShows(lost, { ...offline, reading: true })).toMatchObject({ waiting: true, notice: null });
    expect(editorShows(lost, { ...offline, hasLocal: true })).toMatchObject({ waiting: false, notice: "offline" });
    expect(editorShows(lost, offline)).toMatchObject({ waiting: false, notice: "offline" });
  });

  it("keeps the text while the connection comes and goes", () => {
    expect(editorShows({ ...loaded, live: false }, device)).toMatchObject({ waiting: false, notice: "reconnecting" });
    expect(editorShows({ ...loaded, live: false, denied: true }, device)).toMatchObject({ waiting: false, notice: "denied" });
    expect(editorShows(loaded, { ...device, slow: true })).toMatchObject({ waiting: false, notice: "saving" });
  });

  it("takes no typing over text it doesn't have: the server's would come in beside it", () => {
    const refused = { ...opening, connected: false };
    // The socket is refused while the rest of the server answers, or nothing answers.
    expect(editorShows(refused, device).writable).toBe(false);
    expect(editorShows(refused, { ...device, online: false }).writable).toBe(false);
    expect(editorShows(refused, { ...device, hasLocal: true }).writable).toBe(true);
    expect(editorShows({ ...loaded, connected: false, live: false }, { ...device, online: false }).writable).toBe(true);
    expect(editorShows({ ...loaded, denied: true }, { ...device, hasLocal: true }).writable).toBe(false);
  });
});

describe("what the page says of its saves", () => {
  const PAGE = "saves";
  let marks: ReturnType<typeof vi.spyOn>;
  let slow: ReturnType<typeof vi.fn<(slow: boolean) => void>>;
  let doc: Y.Doc;
  const type = (text = "a") => doc.getText("t").insert(0, text);
  const unsynced = (number: number) => provider.unsynced(number);
  const open = (account = "ann") => watchSaves(PAGE, account, provider, doc, slow);

  beforeEach(() => {
    vi.useFakeTimers();
    marks = vi.spyOn(saved, "markSaved");
    slow = vi.fn<(slow: boolean) => void>();
    provider = new FakeProvider();
    doc = new Y.Doc();
  });
  afterEach(() => {
    marks.mockRestore();
    vi.useRealTimers();
  });

  /** What this device kept of the page comes in from its storage. */
  const fromDevice = () => {
    const kept = new Y.Doc();
    kept.getText("t").insert(0, "kept");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(kept), Object.create(IndexeddbPersistence.prototype));
  };

  it("doesn't call a page saved that was only opened", () => {
    const stop = open();
    fromDevice();
    unsynced(1);
    unsynced(0);
    expect(marks).not.toHaveBeenCalled();
    type();
    unsynced(1);
    expect(marks).not.toHaveBeenCalled();
    unsynced(0);
    expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
    stop();
  });

  it("calls it saved once what was typed offline is sent, also after leaving the page and coming back", () => {
    let stop = open();
    type();
    unsynced(1);
    stop();
    expect(marks).not.toHaveBeenCalled();
    provider = new FakeProvider();
    doc = new Y.Doc();
    stop = open();
    fromDevice();
    unsynced(1);
    unsynced(0);
    expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
    stop();
  });

  it("tells what became of it when the page was kept open meanwhile, and nothing of a page that was only read", () => {
    let stop = open();
    unsynced(0);
    type();
    unsynced(1);
    stop();
    // Back before the server has it.
    stop = open();
    vi.advanceTimersByTime(1500);
    expect(slow).toHaveBeenCalledWith(true);
    stop();
    // Confirmed while nobody looked.
    unsynced(0);
    expect(marks).not.toHaveBeenCalled();
    stop = open();
    expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
    stop();
    slow.mockClear();
    unsynced(1);
    stop = open();
    vi.advanceTimersByTime(1500);
    expect(slow).not.toHaveBeenCalledWith(true);
    stop();
    expect(marks).toHaveBeenCalledOnce();
  });

  it("says nothing to the next account in this tab of what the last one left unsent, nor keeps it with its copy", async () => {
    const stop = open();
    type();
    unsynced(1);
    stop();
    provider = new FakeProvider();
    doc = new Y.Doc();
    const set = vi.fn();
    const kept = { whenSynced: Promise.resolve(), get: async () => undefined, set, del: async () => {} } as unknown as Parameters<typeof keepUnsent>[4];
    const stops = [open("bob"), keepUnsent(PAGE, "bob", provider, doc, kept)];
    await vi.advanceTimersByTimeAsync(0);
    unsynced(1);
    unsynced(0);
    expect(marks).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    stops.forEach((stop) => stop());
    // Still Ann's, once she is back.
    provider = new FakeProvider();
    const back = open("ann");
    unsynced(0);
    expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
    back();
  });

  describe("after a full reload", () => {
    /** What y-indexeddb keeps of a page, which outlives the tab. `load` puts the kept text in the document. */
    const device = () => {
      const store = new Map<unknown, unknown>();
      return () => {
        let load!: () => void;
        const whenSynced = new Promise<IndexeddbPersistence>((resolve) => {
          load = () => (fromDevice(), resolve(null as never));
        });
        const kept = {
          whenSynced,
          get: async (key: unknown) => store.get(key),
          set: async (key: unknown, value: unknown) => void store.set(key, value),
          del: async (key: unknown) => void store.delete(key),
        } as unknown as Parameters<typeof keepUnsent>[4];
        return { kept, load };
      };
    };
    type Fresh = Pick<typeof import("../src/editor/collabStatus"), "watchSaves" | "keepUnsent">;
    /** The page in a tab that knows nothing of an earlier one: its own copy of the module. */
    const reopen = async (journal: ReturnType<ReturnType<typeof device>>) => {
      vi.resetModules();
      const tab = (await import("../src/editor/collabStatus")) as Fresh;
      marks.mockRestore();
      marks = vi.spyOn(await import("../src/lib/saved"), "markSaved");
      provider = new FakeProvider();
      doc = new Y.Doc();
      const stops = [tab.watchSaves(PAGE, "ann", provider, doc, slow), tab.keepUnsent(PAGE, "ann", provider, doc, journal.kept)];
      return () => stops.forEach((stop) => stop());
    };
    const settle = () => vi.advanceTimersByTimeAsync(0);

    it("calls saved what an earlier tab typed offline, once it is sent, and only once", async () => {
      const open = device();
      let stop = await reopen(open());
      type();
      unsynced(1);
      await settle();
      stop();
      let journal = open();
      stop = await reopen(journal);
      journal.load();
      await settle();
      unsynced(1);
      expect(marks).not.toHaveBeenCalled();
      unsynced(0);
      expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
      await settle();
      stop();
      // Sent by now: the next reload only opens the page.
      stop = await reopen((journal = open()));
      journal.load();
      await settle();
      unsynced(1);
      unsynced(0);
      expect(marks).not.toHaveBeenCalled();
      stop();
    });

    it("also when the server had it before this device's copy was read to the end", async () => {
      const open = device();
      let stop = await reopen(open());
      type();
      unsynced(1);
      await settle();
      stop();
      const journal = open();
      stop = await reopen(journal);
      journal.load();
      unsynced(1);
      unsynced(0);
      await settle();
      expect(marks).toHaveBeenCalledExactlyOnceWith(PAGE, true);
      stop();
    });

    it("says nothing of a page whose text was all sent", async () => {
      const open = device();
      let stop = await reopen(open());
      type();
      unsynced(1);
      unsynced(0);
      await settle();
      stop();
      const journal = open();
      stop = await reopen(journal);
      journal.load();
      await settle();
      unsynced(1);
      unsynced(0);
      expect(marks).not.toHaveBeenCalled();
      stop();
    });
  });

  it("says a save is slow after a while, until it is done", () => {
    const stop = open();
    unsynced(1);
    vi.advanceTimersByTime(1000);
    unsynced(2);
    expect(slow).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(slow).toHaveBeenLastCalledWith(true);
    unsynced(0);
    expect(slow).toHaveBeenLastCalledWith(false);
    stop();
    expect(provider.listening).toBe(0);
  });

  it("shows a save for a moment, not again when the page is opened later", () => {
    const last = { at: Date.now(), own: true };
    expect(saved.savedShownFor(last)).toBe(2000);
    expect(saved.savedShownFor({ ...last, own: false })).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(saved.savedShownFor(last)).toBe(0);
  });
});
