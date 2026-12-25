import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The built-in plugin ships as plain JavaScript with no build step.
import { createTimer } from "../plugins/timer/assets/model.js";
// @ts-expect-error The built-in plugin ships as plain JavaScript with no build step.
import { defaults, initialState, MINUTE, reset, start } from "../plugins/timer/assets/engine.js";

const user = { id: "alice", name: "Alice", role: "member" };
const tracker = { id: "study", databaseId: "sessions", name: "Study", pickers: [], presets: {}, minMinutes: 0, maxHours: 8 };
const destination = { accountId: user.id, databaseId: tracker.databaseId, workspaceId: "personal" };
const key = "nibloft-timer:alice:snapshot";

function browser(state = initialState(), seed = {}, prefs = defaults) {
  const selection = state.trackerId ? { trackerId: state.trackerId, sessionStart: state.sessionStart, destination } : null;
  const values = new Map<string, string>([[key, JSON.stringify({ state, trackers: [tracker], prefs, selection, ...seed })]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const postMessage = vi.fn();
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage = postMessage;
    close = vi.fn();
  }
  const window = Object.assign(new EventTarget(), { BroadcastChannel: FakeChannel });
  const document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
  const navigator = { onLine: true };
  const server = { state, prefs, logFailures: 0, logStatus: 503, logCode: "error", dropReply: false, unreachable: 0, denied: false };
  let allowed = true;
  const put = vi.fn(async (_url: string, init: RequestInit) => {
    if (server.denied) {
      allowed = false;
      return Response.json({ error: "plugins_off" }, { status: 403 });
    }
    const { state: proposal, baseRev } = JSON.parse(String(init.body));
    if (server.state.rev !== baseRev) return Response.json({ state: server.state, error: "timer_conflict" }, { status: 409 });
    server.state = { ...proposal, rev: baseRev + 1 };
    if (server.dropReply) {
      server.dropReply = false;
      throw new TypeError("Connection lost after the write");
    }
    return Response.json({ state: server.state });
  });
  const postLog = vi.fn((entry: { entryId: string }) => {
    if (server.unreachable > 0) {
      server.unreachable--;
      throw new TypeError("Failed to fetch");
    }
    if (server.logFailures > 0) {
      server.logFailures--;
      return Response.json({ message: "Couldn’t log", error: server.logCode }, { status: server.logStatus });
    }
    return Response.json({ rowId: entry.entryId });
  });
  const sdk = {
    locale: "en",
    timerDrafts: {
      destination: async () => destination,
      mayUse: () => allowed,
      scope: async () => undefined,
      subscribe: () => () => {},
    },
    navigate: vi.fn(),
    onLive: vi.fn(() => () => {}),
    fetch: vi.fn(async (path: string, { method, body }: { method: string; body: unknown }) => {
      if (path === "/state" && method === "PUT") return put(path, { body: JSON.stringify(body) });
      if (path === "/state") return Response.json({ state: server.state });
      if (path === "/prefs") {
        if (method === "PUT") {
          const patch = body as Partial<typeof defaults>;
          server.prefs = { ...server.prefs, ...patch, durations: { ...server.prefs.durations, ...patch.durations } };
        }
        return Response.json({ prefs: server.prefs });
      }
      if (path === "/trackers") return Response.json({ trackers: [tracker] });
      if (path === "/log/bound") return postLog(body as { entryId: string });
      if (path === "/databases/sessions/columns") return Response.json({ title: "Sessions", properties: [] });
      throw new Error(`Unhandled request: ${path}`);
    }),
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  const model = createTimer(sdk, user, () => allowed);
  let stop = model.mount();
  return {
    model,
    server,
    put,
    postLog,
    postMessage,
    navigator,
    saved: () => JSON.parse(values.get(key)!),
    allow: () => {
      server.denied = false;
      allowed = true;
    },
    stop: () => stop(),
    reload: () => {
      stop();
      const model = createTimer(sdk, user, () => allowed);
      stop = model.mount();
      return model;
    },
    online: async () => {
      navigator.onLine = true;
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

function running(mode = "stopwatch", elapsed = 2 * MINUTE) {
  return { ...start({ ...initialState(), mode, trackerId: tracker.id }, Date.now() - elapsed), rev: 1 };
}

describe("timer client model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 10, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("writes updated preference durations to the browser's idle default Timer", async () => {
    const b = browser();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await b.model.updatePrefs({ durations: { focus: 50 } });
      expect(b.server.prefs.durations.focus).toBe(50);
      expect(b.server.state).toMatchObject({ status: "idle", rev: 1, durations: { ...defaults.durations, focus: 50 } });
    } finally {
      b.stop();
    }
  });

  it("adopts another device's timer on a 409", async () => {
    const b = browser();
    try {
      await vi.advanceTimersByTimeAsync(0);
      b.server.state = running();
      await b.model.command("start", "countdown");
      expect(b.model.current().state).toEqual(b.server.state);
      expect(b.model.current().writes).toEqual([]);
    } finally {
      b.stop();
    }
  });

  it("recognizes a matching stop from another device by its write id", async () => {
    const b = browser(running());
    try {
      await vi.advanceTimersByTimeAsync(0);
      b.server.state = { ...reset(b.server.state, Date.now()), rev: 2, writeId: "another-device" };
      await b.model.command("stop");
      expect(b.model.current().state).toEqual(b.server.state);
      expect(b.saved().queue).toEqual([expect.objectContaining({ review: true })]);
      expect(b.postLog).not.toHaveBeenCalled();
    } finally {
      b.stop();
    }
  });

  it("preserves offline entries and replays them after reopening the tab", async () => {
    const b = browser(running());
    try {
      b.navigator.onLine = false;
      await b.model.command("stop");
      const [item] = b.model.current().queue;
      expect(item).toMatchObject({ writeRev: 2, entry: { trackerId: tracker.id, focusMs: 2 * MINUTE } });
      expect(b.model.current().writes[0].effectsDone).toBe(true);
      expect(b.postLog).not.toHaveBeenCalled();
      const restored = b.reload();
      expect(restored.current().queue).toEqual([item]);
      await b.online();
      expect(b.postLog).toHaveBeenCalledExactlyOnceWith({ ...item.entry, destination });
      expect(restored.current().queue).toEqual([]);
      expect(b.server.state.status).toBe("idle");
    } finally {
      b.stop();
    }
  });

  it("holds an offline stop and its comment through a denied replay, then resumes after access returns", async () => {
    const b = browser(running());
    try {
      b.navigator.onLine = false;
      b.model.editComment("Keep this log");
      await b.model.command("stop");
      const before = b.saved();
      expect(before.queue[0].entry.comment).toBe("Keep this log");
      b.server.denied = true;
      await b.online();
      expect(b.put).toHaveBeenCalledOnce();
      expect(b.postLog).not.toHaveBeenCalled();
      await b.model.command("start", "countdown");
      expect(b.saved()).toEqual(before);
      expect(b.put).toHaveBeenCalledOnce();

      b.allow();
      const restored = b.reload();
      await vi.advanceTimersByTimeAsync(0);
      expect(b.postLog).toHaveBeenCalledExactlyOnceWith({ ...before.queue[0].entry, destination });
      expect(restored.current().queue).toEqual([]);
      expect(restored.current().writes).toEqual([]);
    } finally {
      b.stop();
    }
  });

  it("applies effects once when the server accepted a write but its acknowledgement was lost", async () => {
    const b = browser(running());
    try {
      await vi.advanceTimersByTimeAsync(0);
      b.server.dropReply = true;
      await b.model.command("stop");
      const [item] = b.model.current().queue;
      expect(b.model.current().writes[0].effectsDone).toBe(true);
      expect(b.postLog).not.toHaveBeenCalled();
      await b.online();
      expect(b.postLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryId: item.entry.entryId }));
      expect(b.model.current().queue).toEqual([]);
      expect(b.model.current().writes).toEqual([]);
    } finally {
      b.stop();
    }
  });

  it("broadcasts a phase signal only once for a replayed offline write", async () => {
    const b = browser(running("countdown", defaults.durations.countdown * MINUTE));
    try {
      b.navigator.onLine = false;
      await vi.advanceTimersByTimeAsync(0);
      expect(b.model.current().writes[0].effectsDone).toBe(true);
      const signals = () => b.postMessage.mock.calls.filter(([{ phaseEnd }]) => phaseEnd != null);
      expect(signals()).toHaveLength(1);
      await b.online();
      expect(signals()).toHaveLength(1);
      expect(b.postLog).toHaveBeenCalledOnce();
    } finally {
      b.stop();
    }
  });

  it("handles the short-entry error code without opening a review", async () => {
    const b = browser(running());
    try {
      b.server.logFailures = 1;
      b.server.logStatus = 422;
      b.server.logCode = "timer_short";
      await b.model.command("stop");
      expect(b.postLog).toHaveBeenCalledOnce();
      expect(b.model.current().queue).toEqual([]);
      expect(b.model.current().toast.message).toBe("Couldn’t log");
    } finally {
      b.stop();
    }
  });

  it("retains a conflicting offline stop separately from the next log", async () => {
    const b = browser(running());
    try {
      b.navigator.onLine = false;
      await b.model.command("stop");
      const stale = b.model.current().queue[0].entry;
      b.server.state = { ...b.server.state, rev: 2, comment: "Continued on another device" };
      await b.online();
      expect(b.model.current().state).toEqual(b.server.state);
      expect(b.saved().queue).toEqual([expect.objectContaining({ entry: stale, review: true })]);
      expect(b.postLog).not.toHaveBeenCalled();
      await b.model.command("stop");
      expect(b.postLog).toHaveBeenCalledOnce();
      expect(b.postLog.mock.calls[0][0].entryId).not.toBe(stale.entryId);
      expect(b.postLog.mock.calls[0][0]).toMatchObject({ comment: "Continued on another device" });
    } finally {
      b.stop();
    }
  });

  it.each([429, 503])("moves a persistently failing %s entry to review, then drains the rest", async (status) => {
    const makeEntry = (entryId: string) => ({ entryId, trackerId: tracker.id, focusMs: MINUTE });
    const first = makeEntry("first");
    const second = makeEntry("second");
    const b = browser(initialState(), { queue: [{ entry: first, destination }, { entry: second, destination }] });
    try {
      b.server.logFailures = 5;
      b.server.logStatus = status;
      for (let attempt = 0; attempt < 5; attempt++) await b.online();
      expect(b.postLog.mock.calls.map(([{ entryId }]) => entryId)).toEqual(["first", "first", "first", "first", "first", "second"]);
      expect(b.model.current().queue).toEqual([expect.objectContaining({ entry: first, attempts: 5, review: true })]);
      await b.model.review("first", first);
      expect(b.postLog).toHaveBeenLastCalledWith({ ...first, destination });
      expect(b.model.current().queue).toEqual([]);
    } finally {
      b.stop();
    }
  });

  it("waits out an unreachable server without sending entries to review", async () => {
    const entry = { entryId: "first", trackerId: tracker.id, focusMs: MINUTE };
    const b = browser(initialState(), { queue: [{ entry, destination }] });
    try {
      // More failures than the limit for server errors: an entry shelved for review would stay in the queue.
      b.server.unreachable = 8;
      for (let attempt = 0; attempt < 20 && b.postLog.mock.calls.length < 9; attempt++) await b.online();
      expect(b.postLog).toHaveBeenCalledTimes(9);
      expect(b.model.current().queue).toEqual([]);
    } finally {
      b.stop();
    }
  });

  it("advances a forgotten countdown and holds its log until Keep", async () => {
    const b = browser(running("countdown", 10 * MINUTE), { trackers: [{ ...tracker, maxHours: 0.1 }] });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(b.model.current().state.status).toBe("idle");
      expect(b.model.current().away.kind).toBe("max");
      expect(b.postLog).not.toHaveBeenCalled();
      await b.model.resolveAway("keep");
      expect(b.postLog).toHaveBeenCalledOnce();
      expect(b.model.current().away).toBeNull();
    } finally {
      b.stop();
    }
  });

  it("includes the uncommitted comment draft on stop", async () => {
    const b = browser(running());
    try {
      b.model.editComment("Just typed");
      await b.model.command("stop");
      expect(b.postLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ comment: "Just typed" }));
    } finally {
      b.stop();
    }
  });
});
