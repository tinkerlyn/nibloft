import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/*
 * Several tabs and the worker they share (live-worker.ts), without a DOM: each tab is the app's own modules loaded anew,
 * with its window, its event stream class and a worker made here. Messages arrive a moment later and copied, as they do
 * between real tabs.
 */
class Port {
  other?: Port;
  /** What came before anyone listened waits, as in a real port. */
  private waiting: unknown[] = [];
  private listener?: (e: MessageEvent) => void;
  set onmessage(listener: (e: MessageEvent) => void) {
    this.listener = listener;
    this.waiting.splice(0).forEach((data) => this.hear(data));
  }
  get onmessage() {
    return this.listener!;
  }
  hear(data: unknown) {
    if (this.listener) this.listener(new MessageEvent("message", { data }));
    else this.waiting.push(data);
  }
  postMessage(data: unknown) {
    const { other } = this;
    const copy = structuredClone(data);
    setTimeout(() => other?.other && other.hear(copy), 1);
  }
  close() {
    // What was sent before still arrives.
    setTimeout(() => (this.other = undefined), 1);
  }
}

/** The server's side of a stream. */
class Stream extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: Stream[] = [];
  static get open() {
    return Stream.all.filter((s) => s.readyState !== Stream.CLOSED);
  }
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor(public url: string) {
    super();
    Stream.all.push(this);
  }
  close() {
    this.readyState = Stream.CLOSED;
  }
  hello(account: string | undefined = "ada") {
    this.readyState = Stream.OPEN;
    this.onopen!();
    this.dispatchEvent(new MessageEvent("hello", { data: JSON.stringify({ events: ["database", "comments"], account }) }));
  }
  beat() {
    this.dispatchEvent(new MessageEvent("ping", { data: "1" }));
  }
  tell(event: object) {
    this.onmessage!({ data: JSON.stringify(event) });
  }
}

/** The workers running, by name: a browser starts one for the first tab that asks for it. */
const workers = new Map<string, { scope: EventTarget; gone?: boolean; stuck?: boolean }>();
const starting: Promise<void>[] = [];
let workerFails: boolean;

async function startWorker(name: string) {
  const scope = new EventTarget();
  workers.set(name, { scope });
  vi.stubGlobal("self", scope);
  vi.resetModules();
  await import("../src/lib/live-worker");
}

class FakeSharedWorker {
  static ports: Port[] = [];
  port = new Port();
  onerror: (() => void) | null = null;
  constructor(_url: string, { name }: { name: string }) {
    FakeSharedWorker.ports.push(this.port);
    if (workerFails) setTimeout(() => this.onerror?.(), 5);
    else this.join(name);
  }
  private join(name: string) {
    const inner = new Port();
    inner.other = this.port;
    this.port.other = inner;
    const connect = () => {
      workers.get(name)!.scope.dispatchEvent(Object.assign(new Event("connect"), { ports: [inner] }));
      // A worker that is killed or stuck reads nothing from then on.
      const { onmessage } = inner;
      const mine = workers.get(name)!;
      inner.onmessage = (e) => void (mine.gone || mine.stuck || onmessage(e));
    };
    if (workers.has(name) && !workers.get(name)!.gone) connect();
    else starting.push(startWorker(name).then(connect));
  }
}

const effects = vi.hoisted(() => ({ run: undefined as undefined | (() => void | (() => void)), client: undefined as unknown }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => void | (() => void)) => void (effects.run = run),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => effects.client,
}));
vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));
vi.mock("../src/lib/client-policy", () => ({ refreshClientPolicy: async () => {} }));
vi.mock("../src/lib/offline", () => ({ flush: () => {} }));
vi.mock("../src/database/hooks", () => ({ dbKey: (id: string) => ["database", id] }));

async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  // Loading a worker's code takes real time.
  while (starting.length) {
    await Promise.all(starting.splice(0));
    await vi.advanceTimersByTimeAsync(5);
  }
}
const leaving: (() => void)[] = [];

/** Opens a tab of an account. `heard` is what it was told, `caughtUp` how often it read again what it may have missed. */
async function openTab(account: string | undefined = "ada") {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.resetModules();
  const { useLiveEvents } = await import("../src/lib/live");
  const { liveStream, nameEdit } = await import("../src/lib/live-stream");
  const qc = new QueryClient();
  const heard: string[] = [];
  let caughtUp = 0;
  vi.spyOn(qc, "invalidateQueries").mockImplementation(async (filters) => {
    const [kind, id] = filters!.queryKey as string[];
    if (kind === "workspaces") caughtUp++;
    if (kind === "database" && id) heard.push(id);
    if (kind === "pages" && id) heard.push(id);
  });
  effects.client = qc;
  useLiveEvents(true, account);
  const { run } = effects;
  let stop = run!() as (() => void) | undefined;
  const tab = {
    window,
    document,
    /** Sends an edit whose answer it shows; returns the id it goes with. */
    edit: nameEdit,
    stream: liveStream,
    heard,
    get caughtUp() {
      return caughtUp;
    },
    /** The app stops listening: signed out, or another account. */
    leave: () => (stop?.(), (stop = undefined)),
    close: () => window.dispatchEvent(new Event("pagehide")),
  };
  leaving.push(tab.leave);
  await pass(5);
  return tab;
}
const up = (...tabs: Awaited<ReturnType<typeof openTab>>[]) => tabs.map((tab) => tab.stream.connected);

beforeEach(() => {
  vi.useFakeTimers();
  Stream.all = [];
  workers.clear();
  FakeSharedWorker.ports = [];
  workerFails = false;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("SharedWorker", FakeSharedWorker);
});
afterEach(() => {
  leaving.splice(0).forEach((leave) => leave());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens one stream for all tabs, up in each once it is, also in one opened later", async () => {
  const [a, b] = [await openTab(), await openTab()];
  expect(Stream.all.map((s) => s.url)).toEqual(["/api/events"]);
  expect(up(a, b)).toEqual([false, false]);
  Stream.all[0]!.hello();
  await pass(5);
  expect(up(a, b)).toEqual([true, true]);
  await pass(20_000);
  const now = Date.now();
  const late = await openTab();
  expect(up(late)).toEqual([true]);
  // What it read before it listened doesn't count as told.
  expect(late.stream.since).toBeGreaterThanOrEqual(now);
  expect(late.stream.tells).toEqual(["database", "comments"]);
  expect(Stream.all).toHaveLength(1);
});

it("tells every tab, and the one that made the change and shows it doesn't read", async () => {
  const tabs = [await openTab(), await openTab(), await openTab()];
  Stream.all[0]!.hello();
  await pass(1500);
  Stream.all[0]!.tell({ type: "database", pageId: "db", edits: [tabs[1]!.edit()] });
  Stream.all[0]!.tell({ type: "pages", workspaceId: "w" });
  await pass(5);
  expect(tabs.map((tab) => tab.heard)).toEqual([["db", "w"], ["w"], ["db", "w"]]);
});

it("hides no change from a tab that didn't make it, whatever another one says of its own edit", async () => {
  const [a, b] = [await openTab(), await openTab()];
  const stream = Stream.all[0]!;
  stream.hello();
  await pass(1500);
  // All that can be learned of the other tabs: a port of the shared worker hears it.
  const script = new FakeSharedWorker("", { name: "ada" }).port;
  const learned: string[] = [];
  script.onmessage = ({ data }) => learned.push(...((JSON.parse(data.data ?? "{}") as { edits?: string[] }).edits ?? []));
  script.postMessage({ join: true });
  await pass(5);
  const change = async (...edits: string[]) => {
    a.heard.length = b.heard.length = 0;
    stream.tell({ type: "database", pageId: "db", edits });
    await pass(1500);
    return [a.heard, b.heard];
  };
  const id = a.edit();
  expect(await change(id)).toEqual([[], ["db"]]);
  expect(learned).toEqual([id]);
  // Said again of another change, alone or with one that a makes at the same moment.
  expect(await change(id)).toEqual([["db"], ["db"]]);
  expect(await change(a.edit(), id)).toEqual([["db"], ["db"]]);
  expect(await change(a.edit(), b.edit())).toEqual([["db"], ["db"]]);
  const twice = a.edit();
  expect(await change(twice, twice)).toEqual([["db"], ["db"]]);
  // Several of its own at once.
  expect(await change(a.edit(), a.edit())).toEqual([[], ["db"]]);

  // Missed with the stream, and so perhaps known to others by the time it is back.
  const missed = a.edit();
  stream.onerror!();
  await pass(5100);
  Stream.open[0]!.hello();
  await pass(1500);
  a.heard.length = 0;
  Stream.open[0]!.tell({ type: "database", pageId: "db", edits: [missed] });
  await pass(5);
  expect(a.heard).toEqual(["db"]);
});

it("goes on when any tab closes, the first one included, and ends with the last", async () => {
  const [a, b, c] = [await openTab(), await openTab(), await openTab()];
  const stream = Stream.all[0]!;
  stream.hello();
  await pass(5);
  a.close();
  await pass(5);
  expect(up(b, c)).toEqual([true, true]);
  stream.tell({ type: "pages", workspaceId: "w" });
  await pass(5);
  expect([b.heard, c.heard]).toEqual([["w"], ["w"]]);
  expect([a.heard, b.caughtUp, c.caughtUp]).toEqual([[], 0, 0]);
  b.close();
  c.leave();
  await pass(5);
  expect(stream.readyState).toBe(Stream.CLOSED);
});

it("is lost for every tab when it ends, and each catches up on the one new stream", async () => {
  const tabs = [await openTab(), await openTab()];
  Stream.all[0]!.hello();
  await pass(5);
  Stream.all[0]!.onerror!();
  await pass(5);
  expect(up(...tabs)).toEqual([false, false]);
  expect(tabs.map((tab) => tab.stream.tells)).toEqual([[], []]);
  await pass(5000);
  expect(Stream.open).toHaveLength(1);
  Stream.open[0]!.hello();
  await pass(5);
  expect(up(...tabs)).toEqual([true, true]);
  expect(tabs.map((tab) => tab.caughtUp)).toEqual([1, 1]);
});

it("is lost for every tab, hidden or not, when it falls silent; a tab opened then doesn't join it", async () => {
  const tabs = [await openTab(), await openTab()];
  const silent = Stream.all[0]!;
  silent.hello();
  await pass(25_000);
  silent.beat();
  await pass(55_000);
  expect(up(...tabs)).toEqual([true, true]);
  await pass(16_000);
  expect(up(...tabs)).toEqual([false, false]);
  expect(silent.readyState).toBe(Stream.CLOSED);
  expect(Stream.open).toHaveLength(1);

  // The computer slept: a tab opened right after finds a stream that said nothing for an hour.
  const slept = Stream.open[0]!;
  slept.hello();
  await pass(5);
  vi.setSystemTime(Date.now() + 3_600_000);
  await openTab();
  expect(slept.readyState).toBe(Stream.CLOSED);
  expect(Stream.open).toHaveLength(1);
});

it("a worker that is gone is noticed within 15 seconds: a new one, and every tab catches up", async () => {
  const tabs = [await openTab(), await openTab()];
  Stream.all[0]!.hello();
  await pass(12_000);
  expect(up(...tabs)).toEqual([true, true]);
  // Killed with its stream, as with the tab whose process it was in: nothing says so.
  workers.get("ada")!.gone = true;
  Stream.all[0]!.close();
  await pass(15_100);
  expect(up(...tabs)).toEqual([false, false]);
  await pass(5100);
  expect(Stream.open).toHaveLength(1);
  Stream.open[0]!.hello();
  await pass(5);
  expect(up(...tabs)).toEqual([true, true]);
  expect(tabs.map((tab) => tab.caughtUp)).toEqual([1, 1]);
});

it("a worker that is stuck leaves each tab a stream of its own after a minute, until that one ends", async () => {
  const tabs = [await openTab(), await openTab()];
  Stream.all[0]!.hello();
  await pass(5);
  workers.get("ada")!.stuck = true;
  await pass(15_100);
  expect(up(...tabs)).toEqual([false, false]);
  await pass(71_000);
  const own = Stream.open;
  expect(own).toHaveLength(2);
  own.forEach((stream) => stream.hello());
  await pass(5);
  expect(up(...tabs)).toEqual([true, true]);
  // Working again.
  workers.get("ada")!.stuck = false;
  own.forEach((stream) => stream.onerror!());
  await pass(20_000);
  expect(own.map((s) => s.readyState)).toEqual([Stream.CLOSED, Stream.CLOSED]);
  expect(Stream.open.map((s) => s.url)).toEqual(["/api/events"]);
});

it("forgets a tab that crashed, so that the stream still ends with the last one, but not one whose timers hardly run", async () => {
  const a = await openTab();
  const { setInterval } = globalThis;
  vi.stubGlobal("setInterval", () => 0);
  const b = await openTab();
  vi.stubGlobal("setInterval", setInterval);
  const stream = Stream.all[0]!;
  stream.hello();
  // It neither leaves nor asks any more.
  FakeSharedWorker.ports[0]!.postMessage = () => {};
  a.leave();
  for (let i = 0; i < 13; i++) {
    await pass(25_000);
    stream.beat();
  }
  expect([up(b), b.caughtUp]).toEqual([[true], 0]);
  b.leave();
  await pass(5);
  expect(stream.readyState).toBe(Stream.CLOSED);
});

it("a tab the browser freezes leaves, without the others noticing, and catches up when it is back", async () => {
  const [a, b] = [await openTab(), await openTab()];
  Stream.all[0]!.hello();
  await pass(5);
  a.document.dispatchEvent(new Event("freeze"));
  expect(up(a, b)).toEqual([false, true]);
  Stream.all[0]!.tell({ type: "pages", workspaceId: "missed" });
  await pass(5100);
  expect(up(a, b)).toEqual([true, true]);
  expect([a.heard, a.caughtUp, b.heard, b.caughtUp]).toEqual([[], 1, ["missed"], 0]);
  expect(Stream.all).toHaveLength(1);
});

it("keeps accounts apart: a stream each, none left when an account's last tab leaves, and none that names another", async () => {
  const [a, b] = [await openTab("ada"), await openTab("bob")];
  expect(Stream.all).toHaveLength(2);
  Stream.all[0]!.hello("ada");
  Stream.all[1]!.hello("bob");
  await pass(5);
  Stream.all[1]!.tell({ type: "pages", workspaceId: "bobs" });
  await pass(5);
  expect([a.heard, b.heard]).toEqual([[], ["bobs"]]);
  a.leave();
  await pass(5);
  expect(Stream.all.map((s) => s.readyState)).toEqual([Stream.CLOSED, Stream.OPEN]);

  // The cookie is another account's already, which the tab hasn't noticed: it hears nothing of that stream.
  const early = await openTab("ada");
  const theirs = Stream.open.at(-1)!;
  theirs.hello("bob");
  theirs.tell({ type: "pages", workspaceId: "bobs" });
  await pass(5);
  expect(up(early)).toEqual([false]);
  expect(early.stream.tells).toEqual([]);
  expect(early.heard).toEqual([]);
  expect(theirs.readyState).toBe(Stream.CLOSED);
});

it.each(["has none", "refuses it", "can't load it"])("a tab has a stream of its own where the browser %s", async (how) => {
  if (how === "has none") vi.stubGlobal("SharedWorker", undefined);
  if (how === "can't load it") workerFails = true;
  if (how === "refuses it")
    vi.stubGlobal(
      "SharedWorker",
      class {
        constructor() {
          throw new DOMException("no", "SecurityError");
        }
      },
    );
  const tabs = [await openTab(), await openTab()];
  await pass(5);
  expect(Stream.open.map((s) => s.url)).toEqual(["/api/events", "/api/events"]);
  Stream.open[0]!.hello();
  await pass(1500);
  Stream.open[0]!.tell({ type: "database", pageId: "db", edits: [tabs[0]!.edit()] });
  Stream.open[0]!.tell({ type: "pages", workspaceId: "w" });
  expect(up(...tabs)).toEqual([true, false]);
  expect(tabs[0]!.heard).toEqual(["w"]);
  // As with every stream, one that names another account is not for it.
  Stream.open[1]!.hello("bob");
  expect(up(...tabs)).toEqual([true, false]);
});
