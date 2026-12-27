import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { acquire, release, warm } from "../src/editor/document-pool";
import { surfaceLiveEvent } from "../src/lib/live";
import * as authorization from "../src/lib/offline-authorization";
import { changingSession } from "../src/lib/session-change";

// Documents kept open while nobody looks at them (src/editor/document-pool.ts), with a connection that only pretends.
// What the connection itself does is in access-check-reuse.test.ts, and what the server does in the server's
// collab-aside.test.ts.

vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));
vi.mock("../src/editor/authorized-collab", () => ({ authorizedCollab: (...args: unknown[]) => new Connection(...args) }));

type Listener = (event: never) => void;
class Provider {
  listeners = new Map<string, Set<Listener>>();
  isSynced = false;
  hasUnsyncedChanges = false;
  authorizedScope: string | undefined;
  forceSync = vi.fn();
  on(event: string, fn: Listener) {
    this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(fn));
  }
  off(event: string, fn: Listener) {
    this.listeners.get(event)?.delete(fn);
  }
  emit(event: string, detail: unknown = {}) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(detail as never);
  }
  get following() {
    return [...this.listeners.values()].reduce((sum, { size }) => sum + size, 0);
  }
}
class Connection {
  provider = new Provider();
  pageId: string;
  doc: Y.Doc;
  aside: boolean;
  destroyed = false;
  constructor(...[, pageId, doc, , , , aside]: unknown[]) {
    Object.assign(this, { pageId, doc, aside });
    this.pageId = pageId as string;
    this.doc = doc as Y.Doc;
    this.aside = aside as boolean;
    opened.push(this);
  }
  isLive = () => this.provider.isSynced && !this.destroyed;
  setAside = (next: boolean) => void (this.aside = next);
  setEditable = () => {};
  copy = () => null;
  reconnect = vi.fn();
  destroy = () => void (this.destroyed = true);
  /** The server let it in, and its text is there. */
  load(scope = "read-write") {
    this.provider.authorizedScope = scope;
    this.provider.isSynced = true;
    this.provider.emit("synced");
    return this;
  }
  type() {
    this.provider.hasUnsyncedChanges = true;
    this.provider.emit("unsyncedChanges", { number: 1 });
  }
  confirm() {
    this.provider.hasUnsyncedChanges = false;
    this.provider.emit("unsyncedChanges", { number: 0 });
  }
  lose() {
    this.provider.isSynced = false;
    this.provider.emit("close");
  }
}
let opened: Connection[];
let win: EventTarget;
/** Each test starts past every pause and limit of the one before. */
let start = Date.now();

const open = (pageId: string, canWrite = true) => {
  const document = acquire(pageId, "alice", canWrite);
  return { document, connection: opened.at(-1)! };
};
/** Opened, loaded and left. */
const leave = (pageId: string, canWrite = true) => {
  const { document, connection } = open(pageId, canWrite);
  connection.load(canWrite ? "read-write" : "readonly");
  release(document);
  return connection;
};
const point = (pageId: string) => {
  const settled = vi.fn();
  const before = opened.length;
  void warm(pageId, "alice").then(settled);
  return { connection: opened[before], settled };
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const kept = () => opened.filter(({ destroyed }) => !destroyed).map(({ pageId }) => pageId);

beforeEach(() => {
  vi.useFakeTimers({ now: (start += 600_000) });
  opened = [];
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { protocol: "https:", host: "notes.example" });
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  authorization.beginAuthorization("alice", false, false);
  authorization.acceptAuthorization(undefined, "unsupported");
  authorization.acceptAuthorization("space", "unsupported");
});
afterEach(async () => {
  await pass(60_000);
  expect(opened.filter((connection) => !connection.destroyed && connection.aside)).toEqual([]);
  authorization.endAuthorization();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a Document that was just left", () => {
  it("is the one shown on coming back, and the server is asked whether it is still the newest", () => {
    const { document, connection } = open("one");
    connection.load();
    release(document);
    expect(connection).toMatchObject({ aside: true, destroyed: false });
    expect(acquire("one", "alice", true)).toBe(document);
    expect(opened).toHaveLength(1);
    expect(connection.aside).toBe(false);
    expect(connection.provider.forceSync).toHaveBeenCalledOnce();
  });

  it("has its connection opened again if nothing answers on it", async () => {
    const all = [leave("one"), leave("two"), leave("three")] as const;
    const [, alive, closed] = all;
    for (const { pageId } of all) acquire(pageId, "alice", true);
    await pass(100);
    alive.provider.emit("message");
    // It connects again by itself.
    closed.lose();
    await pass(4_900);
    expect(all.map(({ reconnect }) => reconnect.mock.calls.length)).toEqual([1, 0, 0]);
    expect(all.map(({ provider }) => provider.following)).toEqual([0, 0, 0]);
  });

  it("goes after 30 seconds, with its text", async () => {
    const connection = leave("one");
    await pass(29_000);
    expect(connection.destroyed).toBe(false);
    await pass(1_000);
    expect(connection.destroyed).toBe(true);
    expect(connection.doc.isDestroyed).toBe(true);
    expect(connection.provider.following).toBe(0);
    expect(open("one").connection).not.toBe(connection);
  });

  it("doesn't count after a sleep, whatever the timers say", () => {
    const connection = leave("one");
    vi.setSystemTime(Date.now() + 31_000);
    expect(open("one").connection).not.toBe(connection);
    expect(connection.destroyed).toBe(true);
  });

  it("makes room for newer ones, the oldest first", () => {
    for (const id of ["one", "two", "three", "four", "five"]) leave(id);
    expect(kept()).toEqual(["three", "four", "five"]);
  });

  it("is one of two when it was open side by side: the last one left stays", () => {
    const [left, right] = [open("one"), open("one")];
    expect(left.document).not.toBe(right.document);
    left.connection.load();
    right.connection.load();
    release(left.document);
    expect(right.connection.destroyed).toBe(false);
    release(right.document);
    expect([left.connection.destroyed, right.connection.destroyed]).toEqual([true, false]);
  });

  it("isn't kept without a working connection", () => {
    const { document, connection } = open("one");
    release(document);
    expect(connection.destroyed).toBe(true);
    const offline = open("two");
    offline.connection.load().lose();
    release(offline.document);
    expect(offline.connection.destroyed).toBe(true);
  });

  it("goes with its connection, and doesn't open it again", () => {
    const connection = leave("one");
    connection.lose();
    expect(connection.destroyed).toBe(true);
    expect(opened).toHaveLength(1);
  });

  it("is opened anew after a change of role, and for another account", () => {
    const writer = leave("one");
    expect(open("one", false).connection).not.toBe(writer);
    expect(writer.destroyed).toBe(true);
    const mine = leave("two");
    acquire("two", "bob", true);
    expect(mine.destroyed).toBe(true);
  });
});

describe("text the server hasn't confirmed", () => {
  it("keeps the document past its time, until it is confirmed", async () => {
    const { document, connection } = open("one");
    connection.load().type();
    release(document);
    await pass(40_000);
    expect(connection.destroyed).toBe(false);
    connection.confirm();
    expect(connection.destroyed).toBe(true);
  });

  it("keeps it when there are too many, too", () => {
    const { document, connection } = open("typed");
    connection.load().type();
    release(document);
    for (const id of ["one", "two", "three", "four"]) leave(id);
    expect(kept()).toEqual(["typed", "two", "three", "four"]);
    connection.confirm();
    expect(kept()).toEqual(["two", "three", "four"]);
  });

  it("is waited for a minute at most: this device has it", async () => {
    const { document, connection } = open("one");
    connection.load().type();
    release(document);
    await pass(60_000);
    expect(connection.destroyed).toBe(true);
  });

  it("is still being sent when the page is opened again meanwhile, and not asked for twice", () => {
    const { document, connection } = open("one");
    connection.load().type();
    release(document);
    expect(acquire("one", "alice", true)).toBe(document);
    expect(connection.provider.forceSync).not.toHaveBeenCalled();
    connection.confirm();
    expect(connection.destroyed).toBe(false);
  });

  it("isn't waited for where the server won't take it: the page was locked", () => {
    const { document, connection } = open("one");
    connection.load("readonly").type();
    release(document);
    expect(connection.destroyed).toBe(true);
  });
});

describe("whatever closes an open page", () => {
  it.each<[string, () => void]>([
    ["the account signed out", () => authorization.endAuthorization()],
    ["a sign-in or a sign-out begins, before it is answered", () => void changingSession(() => new Promise<void>(() => {}))],
    ["the page was lost", () => authorization.invalidatePageAuthorization("one")],
    ["another page was lost, which may be above it", () => authorization.invalidatePageAuthorization("parent")],
    ["the space was lost", () => authorization.invalidateWorkspaceAuthorization("space")],
    ["someone's access changed", () => win.dispatchEvent(new CustomEvent(surfaceLiveEvent, { detail: { type: "access" } }))],
    ["changes of access aren't heard of any more", () => win.dispatchEvent(new CustomEvent(surfaceLiveEvent, { detail: { type: "disconnected" } }))],
    ["the network is gone", () => win.dispatchEvent(new Event("offline"))],
    ["the server closed it", () => opened.forEach((connection) => connection.lose())],
    ["the server refused it", () => opened.forEach(({ provider }) => provider.emit("authenticationFailed"))],
  ])("closes the unused ones at once: %s", (_what, happens) => {
    const left = leave("one");
    const ahead = point("two").connection!.load();
    happens();
    expect([left.destroyed, ahead.destroyed]).toEqual([true, true]);
    expect([left.doc.isDestroyed, ahead.doc.isDestroyed]).toEqual([true, true]);
  });

  it("closes the one that was locked, and not the others", () => {
    authorization.recordPageAuthorization("one", "space", true);
    const [one, two] = [leave("one"), leave("two")];
    authorization.recordPageAuthorization("one", "space", false, true);
    expect([one.destroyed, two.destroyed]).toEqual([true, false]);
  });

  it("isn't listened to while nothing is kept", () => {
    const listen = vi.spyOn(win, "addEventListener");
    const forget = vi.spyOn(win, "removeEventListener");
    const { document } = open("one");
    expect(listen).not.toHaveBeenCalled();
    opened[0]!.load();
    release(document);
    leave("two");
    const listening = listen.mock.calls.length;
    expect(listening).toBeGreaterThan(0);
    acquire("one", "alice", true);
    expect(forget).not.toHaveBeenCalled();
    acquire("two", "alice", true);
    expect(forget).toHaveBeenCalledTimes(listening);
  });
});

describe("a Document whose link is pointed at", () => {
  it("is opened aside, and is the one shown on opening it", async () => {
    const { connection, settled } = point("one");
    expect(connection!.aside).toBe(true);
    await pass(0);
    expect(settled).not.toHaveBeenCalled();
    connection!.load();
    await pass(0);
    expect(settled).toHaveBeenCalled();
    expect(open("one").connection).toBe(connection);
    expect(connection!.aside).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it("is taken over while it is still connecting, not opened twice", async () => {
    const { connection, settled } = point("one");
    const { document } = open("one");
    expect(opened).toHaveLength(1);
    expect(connection).toMatchObject({ aside: false, destroyed: false });
    expect(connection!.provider.forceSync).not.toHaveBeenCalled();
    await pass(0);
    expect(settled).toHaveBeenCalled();
    // From here it is an open page like any other: it may take as long as it takes.
    await pass(70_000);
    expect(connection!.destroyed).toBe(false);
    connection!.load();
    release(document);
  });

  it("is opened anew for someone who may only read, if it was opened to write", () => {
    const { connection } = point("one");
    connection!.load("read-write");
    expect(open("one", false).connection).not.toBe(connection);
    expect(connection!.destroyed).toBe(true);
  });

  it("leaves nothing when it is refused, and nothing is tried for a while", async () => {
    const { connection, settled } = point("one");
    connection!.provider.emit("authenticationFailed");
    await pass(0);
    expect(settled).toHaveBeenCalled();
    expect(connection!.destroyed).toBe(true);
    expect(point("one").connection).toBeUndefined();
    expect(point("two").connection).toBeUndefined();
    // Opening it asks the server itself.
    expect(open("one").connection).not.toBe(connection);
    await pass(30_000);
    expect(point("two").connection).toBeDefined();
  });

  it("is given up when the server takes too long", async () => {
    const { connection, settled } = point("one");
    await pass(5_000);
    expect(settled).toHaveBeenCalled();
    expect(connection!.destroyed).toBe(true);
  });

  it("makes room before one that was open does, and never holds more than three", () => {
    leave("left");
    for (const id of ["one", "two", "three", "four"]) point(id).connection!.load();
    expect(kept()).toEqual(["left", "three", "four"]);
    leave("another");
    expect(kept()).toEqual(["left", "four", "another"]);
  });

  it("isn't what makes room for the page that is left as it is opened", () => {
    leave("one");
    leave("two");
    const { document, connection } = open("three");
    connection.load();
    const next = point("four").connection!.load();
    release(document);
    expect(open("four").connection).toBe(next);
    expect(kept()).toEqual(["two", "three", "four"]);
  });

  it("isn't opened again while it is kept, nor more than 20 times a minute", async () => {
    point("one").connection!.load();
    expect(point("one").connection).toBeUndefined();
    leave("two");
    expect(point("two").connection).toBeUndefined();
    for (let i = 0; i < 30; i++) point(`more-${i}`).connection?.load();
    expect(opened.filter(({ pageId }) => pageId !== "two")).toHaveLength(20);
    await pass(60_000);
    expect(point("later").connection).toBeDefined();
  });
});
