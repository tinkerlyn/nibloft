import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { CellValue, DatabaseData, DatabaseRow } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commentsKey } from "../src/comments/queries";
import { cellMutation, databaseQuery, dbKey, pendingCells } from "../src/database/hooks";
import { useLiveEvents } from "../src/lib/live";
import { liveTab, useChangePolling } from "../src/lib/live-stream";
import { sendOrQueue } from "../src/lib/offline";

/*
 * The web tests run without a DOM: the two hooks are called as functions, with an event stream and a server made here.
 */
const page = vi.hoisted(() => {
  const target = () => Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null, documentElement: { style: {} } });
  const page = {
    document: target(),
    redraw: () => {},
    leave: undefined as void | (() => void),
    stop: undefined as undefined | (() => void),
    client: undefined as unknown,
  };
  vi.stubGlobal("document", page.document);
  vi.stubGlobal("window", target());
  return page;
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => void | (() => void)) => void (page.leave = run()),
  useSyncExternalStore: (subscribe: (changed: () => void) => () => void, read: () => unknown) => {
    page.stop ??= subscribe(() => page.redraw());
    return read();
  },
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => page.client,
}));
vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));
vi.mock("../src/lib/client-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/client-policy")>()),
  refreshClientPolicy: async () => {},
}));
vi.mock("../src/lib/offline", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/offline")>()), sendOrQueue: vi.fn() }));

class Stream extends EventTarget {
  static CLOSED = 2;
  static last: Stream;
  readyState = 1;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor(public url: string) {
    super();
    Stream.last = this;
  }
  close() {
    this.readyState = 2;
  }
  /** What a server that announces changes sends first; an older one only opens. */
  hello() {
    this.onopen!();
    this.dispatchEvent(new MessageEvent("hello", { data: '{"events":["database","comments"]}' }));
  }
  tell(type: string, pageId: string) {
    this.onmessage!({ data: JSON.stringify({ type, pageId }) });
  }
}

const properties = [{ id: "state", name: "State", type: "text", config: {}, position: 0 }];
const row = (state: string) => ({ id: "a", title: "A", icon: null, values: { state } }) as unknown as DatabaseRow;
/** What the server has, its version, the answers it gave, and how long it takes. */
let server: { state: string; version: number; delay: number };
let asked: number[];
let qc: QueryClient;
let view: QueryObserver<DatabaseData>;
let stop: () => void;

const change = (state: string) => (server = { ...server, state, version: server.version + 1 });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The cell as the views show it: what was read, with the edits on their way over it. */
const shown = () => pendingCells(qc, "db").at(-1)?.state.variables?.value ?? qc.getQueryData<DatabaseData>(dbKey("db"))!.rows[0]!.values.state;

beforeEach(async () => {
  vi.useFakeTimers();
  server = { state: "todo", version: 1, delay: 10 };
  asked = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const { state, version, delay } = server;
      const etag = `"${version}"`;
      const status = (init.headers as Record<string, string>)["if-none-match"] === etag ? 304 : 200;
      asked.push(status);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (status === 304) return new Response(null, { status });
      const database = { id: "db", title: "Tasks", role: "owner", properties, views: [], rows: [row(state)], people: {}, related: {}, rollupTargets: {} };
      return Response.json({ database }, { headers: { etag } });
    }),
  );
  page.client = qc = new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: "always", refetchOnWindowFocus: false } } });
  qc.mount();
  useLiveEvents(true);
  view = new QueryObserver(qc, { ...databaseQuery("db"), ...useChangePolling("database", 5000) } as never);
  page.redraw = () => view.setOptions({ ...databaseQuery("db"), ...useChangePolling("database", 5000) } as never);
  stop = view.subscribe(() => {});
  await pass(10);
});
afterEach(async () => {
  stop();
  page.leave?.();
  await pass(5000);
  qc.unmount();
  qc.clear();
  page.document.visibilityState = "visible";
  vi.useRealTimers();
});

it("asks every minute while the server announces changes, every five seconds otherwise", async () => {
  // No stream yet, then the stream of a server that doesn't announce them.
  await pass(21_000);
  expect(asked).toEqual([200, 304, 304, 304, 304]);
  Stream.last.onopen!();
  await pass(21_000);
  expect(asked).toHaveLength(9);

  Stream.last.hello();
  await pass(10);
  asked = [];
  await pass(301_000);
  expect(asked).toEqual([304, 304, 304, 304, 304]);

  // The stream ends: often again, at once, until it is back; then what was missed is asked for.
  asked = [];
  Stream.last.onerror!();
  await pass(4000);
  expect(asked).toHaveLength(0);
  await pass(17_000);
  expect(asked).toHaveLength(4);
  change("missed");
  Stream.last.hello();
  await pass(20);
  expect(shown()).toBe("missed");
  asked = [];
  await pass(50_000);
  expect(asked).toHaveLength(0);
});

it("reads the database of an event again, and nothing else", async () => {
  Stream.last.hello();
  const others = { page: vi.fn(async () => 1), other: vi.fn(async () => 1), comments: vi.fn(async () => 1) };
  const watch = (queryKey: readonly string[], queryFn: () => Promise<number>) => new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {});
  const leave = [watch(["page", "db"], others.page), watch(dbKey("elsewhere"), others.other), watch(commentsKey("p"), others.comments)];
  await pass(2000);
  Object.values(others).forEach((read) => read.mockClear());
  asked = [];
  change("theirs");
  Stream.last.tell("database", "db");
  await pass(20);
  expect(asked).toEqual([200]);
  expect(shown()).toBe("theirs");
  Stream.last.tell("comments", "p");
  Stream.last.tell("something new", "p");
  await pass(20);
  expect([others.page, others.other, others.comments].map((read) => read.mock.calls.length)).toEqual([0, 0, 1]);
  expect(asked).toEqual([200]);
  leave.forEach((unsubscribe) => unsubscribe());
});

it("reads at once, then about once a second while changes go on, and doesn't miss the last", async () => {
  Stream.last.hello();
  await pass(2000);
  asked = [];
  server.delay = 400;
  for (let i = 0; i < 20; i++) {
    change(`v${i}`);
    Stream.last.tell("database", "db");
    await pass(150);
  }
  expect(asked.length).toBeLessThanOrEqual(3);
  await pass(3000);
  expect(shown()).toBe("v19");
  expect(asked.length).toBeLessThanOrEqual(5);
});

it("in a tab nobody sees, waits until it is shown", async () => {
  Stream.last.hello();
  await pass(2000);
  asked = [];
  page.document.visibilityState = "hidden";
  change("theirs");
  Stream.last.tell("database", "db");
  await pass(130_000);
  expect(asked).toEqual([]);
  page.document.visibilityState = "visible";
  window.dispatchEvent(new Event("visibilitychange"));
  page.document.dispatchEvent(new Event("visibilitychange"));
  await pass(20);
  expect(shown()).toBe("theirs");
  asked = [];
  await pass(60_000);
  expect(asked).toEqual([304]);
});

it("an edit on its way doesn't flicker when an event comes, whatever the order", async () => {
  Stream.last.hello();
  await pass(2000);
  let answer!: (row: DatabaseRow) => void;
  vi.mocked(sendOrQueue).mockImplementation((() => new Promise((resolve) => (answer = (r) => resolve({ row: r, related: {}, people: {} } as never)))) as never);
  const seen: CellValue[] = [];
  const cache = qc.getQueryCache().subscribe(() => void seen.push(shown() as CellValue));
  const edits = new MutationObserver(qc, cellMutation(qc, "db") as never) as MutationObserver<
    unknown,
    Error,
    { rowId: string; propId: string; value: CellValue }
  >;
  void edits.mutate({ rowId: "a", propId: "state", value: "mine" });
  // Someone else's change is announced and read before the server has mine…
  server.version++;
  Stream.last.tell("database", "db");
  await pass(20);
  expect(shown()).toBe("mine");
  // …and again, read just before the server has it, received after its answer.
  server.version++;
  Stream.last.tell("database", "db");
  await pass(995);
  answer(change("mine").state === "mine" ? row("mine") : row("?"));
  await pass(3000);
  expect(shown()).toBe("mine");
  expect(pendingCells(qc, "db")).toEqual([]);
  expect(new Set(seen)).toEqual(new Set(["mine"]));
  // Sent so that this tab isn't told to read what the answer brought.
  expect(vi.mocked(sendOrQueue).mock.calls[0]!.at(-1)).toBe(true);
  expect(Stream.last.url).toBe(`/api/events?tab=${liveTab()}`);
  cache();
});
