import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { CellValue, DatabaseData, DatabaseRow } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commentsKey, commentsQuery, useThreadUpdate } from "../src/comments/queries";
import { api } from "../src/lib/api";
import { isPart, keepPresentation, presentationKey, presentationQuery, wholePresentation } from "../src/database/presentation";
import { cellMutation, databaseQuery, dbKey, pendingCells, rowKey, rowQuery, useDatabaseActions } from "../src/database/hooks";
import { useLiveEvents } from "../src/lib/live";
import { nameEdit, useChangePolling } from "../src/lib/live-stream";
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
  useMutation: (options: object) => ({ mutateAsync: (sent: unknown) => new MutationObserver(page.client as QueryClient, options).mutate(sent as never) }),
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
  /** Sent every 25 seconds. */
  beat() {
    this.dispatchEvent(new MessageEvent("ping", { data: "1" }));
  }
  tell(type: string, pageId: string, more?: object) {
    this.onmessage!({ data: JSON.stringify({ type, pageId, ...more }) });
  }
}

const properties = [{ id: "state", name: "State", type: "text", config: {}, position: 0 }];
const row = (state: string, version = 1) =>
  ({ id: "a", title: "A", icon: null, values: { state }, updatedAt: new Date(version).toISOString() }) as unknown as DatabaseRow;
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
      const database = {
        id: "db",
        title: "Tasks",
        role: "owner",
        properties,
        views: [],
        rows: [row(state, version)],
        people: {},
        related: {},
        rollupTargets: {},
      };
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
  for (let i = 0; i < 12; i++) {
    await pass(25_000);
    Stream.last.beat();
  }
  await pass(1000);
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

it("takes a stream that fell silent for lost: often again, and a new stream", async () => {
  const silent = Stream.last;
  silent.hello();
  await pass(25_000);
  silent.beat();
  await pass(55_000);
  expect(Stream.last).toBe(silent);
  asked = [];
  // Nothing says that it is lost: a computer that slept, a proxy that keeps what it is sent.
  change("missed");
  await pass(30_000);
  expect(shown()).toBe("missed");
  expect(Stream.last).not.toBe(silent);
  expect(silent.readyState).toBe(Stream.CLOSED);
  expect(asked.length).toBeGreaterThan(2);

  // An older server says nothing a tab can see: its stream is not given up.
  const older = Stream.last;
  older.onopen!();
  await pass(180_000);
  expect(Stream.last).toBe(older);
});

const partOf = (row: string) => presentationQuery("db", row).queryKey;

it("has the arrangement of the rows' pages with the database, and never takes an older one for a newer", async () => {
  const at = (version: number) => ({ version, document: null });
  const kept = () => qc.getQueryData(presentationKey("db"));
  keepPresentation(qc, "db", at(2));
  expect(kept()).toEqual(at(2));
  keepPresentation(qc, "db", at(1));
  expect(kept()).toEqual(at(2));
  const answer = { database: qc.getQueryData(dbKey("db")), presentation: at(3) };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(answer)));
  await qc.refetchQueries({ queryKey: dbKey("db") });
  expect(kept()).toEqual(at(3));
});

it("keeps a part of the arrangement by row, and the whole once for all rows", async () => {
  const document = { format: 1, layouts: [], properties: {} };
  const asked: string[] = [];
  let version: number | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (asked.push(url), Response.json({ version, document }))),
  );
  await qc.fetchQuery(presentationQuery("db", "a"));
  await qc.fetchQuery(presentationQuery("db", "b"));
  expect(asked).toEqual(["/api/databases/db/presentation?row=a", "/api/databases/db/presentation?row=b"]);
  expect(qc.getQueryData(partOf("a"))).toEqual({ version: null, document });
  expect(qc.getQueryData(presentationKey("db"))).toBeUndefined();
  expect([isPart(qc, "db"), isPart(qc, "db", "a"), isPart(qc, "db", "c"), isPart(qc, "other")]).toEqual([true, true, false, false]);

  // The same question, answered to somebody who reads the whole database.
  version = 4;
  await qc.fetchQuery(presentationQuery("db", "c"));
  expect(qc.getQueryData(partOf("c"))).toBeNull();
  expect(qc.getQueryData(presentationKey("db"))).toEqual({ version: 4, document });
  expect(isPart(qc, "db")).toBe(false);

  // Not any more: nothing of the whole stays.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "not_found", message: "Not found" }, { status: 404 })),
  );
  expect(await qc.fetchQuery({ ...wholePresentation("db"), staleTime: 0 })).toBeNull();
});

it("reads how a database arranges the pages of its rows again within two seconds of a save, and never by itself", async () => {
  Stream.last.hello();
  let version = 0;
  const answer = (part: boolean) => vi.fn(async () => ({ version: part ? null : version, document: { saved: version } }));
  const reads = { whole: answer(false), part: answer(true), row: vi.fn(async () => ({ row: version })), other: answer(true) };
  const open = [
    { ...wholePresentation("db"), enabled: true, queryFn: reads.whole },
    { ...presentationQuery("db", "row"), queryFn: reads.part },
    { ...rowQuery("db", "row"), queryFn: reads.row },
    { ...presentationQuery("other", "row"), queryFn: reads.other },
  ].map((options) => new QueryObserver(qc, options as never).subscribe(() => {}));
  await pass(1500);
  Object.values(reads).forEach((read) => read.mockClear());
  await pass(20_000);
  Object.values(reads).forEach((read) => expect(read).not.toHaveBeenCalled());

  // Somebody who can only read one row is told with that row's id.
  for (const pageId of ["db", "row"]) {
    version++;
    Stream.last.tell("presentation", pageId, { databaseId: "db" });
    await pass(2000);
    expect(qc.getQueryData(presentationKey("db"))).toEqual({ version, document: { saved: version } });
    expect(qc.getQueryData(partOf("row"))).toEqual({ version: null, document: { saved: version } });
  }
  expect(reads.whole).toHaveBeenCalledTimes(2);
  // Who has the whole database gets its rows' columns with it.
  expect(reads.row).not.toHaveBeenCalled();
  qc.removeQueries({ queryKey: presentationKey("db"), exact: true });
  version++;
  Stream.last.tell("presentation", "row", { databaseId: "db" });
  await pass(2000);
  expect(qc.getQueryData(rowKey("row"))).toEqual({ row: version });
  expect(reads.other).not.toHaveBeenCalled();

  // The stream was lost: what was saved meanwhile is read once it is back.
  version++;
  Stream.last.hello();
  await pass(2000);
  expect(qc.getQueryData(partOf("row"))).toEqual({ version: null, document: { saved: version } });
  open.forEach((leave) => leave());
});

it("shows a value that somebody else changed on the open page of a row, whose fields can depend on it", async () => {
  Stream.last.hello();
  let state = "Web";
  const read = vi.fn(async () => ({ state }));
  const leave = new QueryObserver(qc, { ...rowQuery("db", "row"), queryFn: read } as never).subscribe(() => {});
  await pass(1500);
  state = "App";
  Stream.last.tell("database", "db");
  await pass(2000);
  expect(qc.getQueryData(rowKey("row"))).toEqual({ state: "App" });
  leave();
});
