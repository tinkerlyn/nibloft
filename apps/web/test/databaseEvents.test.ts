import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { CellValue, DatabaseData, DatabaseRow } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commentsKey, commentsQuery, useThreadUpdate } from "../src/comments/queries";
import { api } from "../src/lib/api";
import { isPart, keepPresentation, presentationKey, presentationQuery, wholePresentation } from "../src/database/presentation";
import { cellMutation, databaseQuery, dbKey, pendingCells, rowKey, rowQuery, useCellEdits, useDatabaseActions } from "../src/database/hooks";
import { useLiveEvents } from "../src/lib/live";
import { keys } from "../src/lib/queries";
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
  useMemo: (make: () => unknown) => make(),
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

it("reads a part of the arrangement again once other cells of the row are read: they decide which layout it holds", async () => {
  const asked: string[] = [];
  let kind = "bug";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      asked.push(url);
      return Response.json(url.includes("presentation") ? { version: null, document: { format: 1, layouts: [], properties: {} } } : { role: "viewer", properties: [], row: { id: "a", values: { kind } } });
    }),
  );
  const row = () => qc.fetchQuery({ ...rowQuery("db", "a"), staleTime: 0 });
  await qc.fetchQuery(presentationQuery("db", "a"));
  const old = () => qc.getQueryState(partOf("a"))!.isInvalidated;
  await row();
  await row();
  expect(old()).toBe(false);
  kind = "idea";
  await row();
  expect(old()).toBe(true);
});

it("reads an item again when its web links changed, and no other", async () => {
  const read = { a: 0, b: 0 };
  const leave = (["a", "b"] as const).map((id) =>
    new QueryObserver(qc, { ...rowQuery("db", id), queryFn: async () => ({ row: { id }, webLinks: Array(++read[id]) }) } as never).subscribe(() => {}),
  );
  Stream.last.hello();
  await pass(10);
  const before = { ...read };
  Stream.last.tell("web-links", "a");
  await pass(1000);
  expect(read).toEqual({ a: before.a + 1, b: before.b });
  leave.forEach((stop) => stop());
});

it("reads the linked pages and web links of a page again when they changed, and all linked pages when a title may have", async () => {
  const read = { pagesA: 0, pagesB: 0, webA: 0 };
  const observe = (queryKey: string[], count: keyof typeof read) =>
    new QueryObserver(qc, { queryKey, queryFn: async () => ({ links: [], read: ++read[count] }) }).subscribe(() => {});
  const leave = [observe(["page-links", "a"], "pagesA"), observe(["page-links", "b"], "pagesB"), observe(["web-links", "a"], "webA")];
  Stream.last.hello();
  await pass(1000);
  let before = { ...read };
  const since = () => ({ pagesA: read.pagesA - before.pagesA, pagesB: read.pagesB - before.pagesB, webA: read.webA - before.webA });
  Stream.last.tell("page-links", "a");
  await pass(1000);
  expect(since()).toEqual({ pagesA: 1, pagesB: 0, webA: 0 });
  before = { ...read };
  Stream.last.tell("web-links", "a");
  await pass(1000);
  expect(since()).toEqual({ pagesA: 0, pagesB: 0, webA: 1 });
  before = { ...read };
  Stream.last.tell("database", "db", { edits: [] });
  await pass(1000);
  expect(since()).toEqual({ pagesA: 1, pagesB: 1, webA: 0 });
  leave.forEach((stop) => stop());
});

it("reads all linked pages again after a page of the tree changed, and all links once a lost connection is back", async () => {
  const read = { pages: 0, web: 0 };
  const observe = (queryKey: string[], count: keyof typeof read) =>
    new QueryObserver(qc, { queryKey, queryFn: async () => ({ links: [], read: ++read[count] }) }).subscribe(() => {});
  const leave = [observe(["page-links", "a"], "pages"), observe(["web-links", "a"], "web")];
  Stream.last.hello();
  await pass(5000);
  let before = { ...read };
  const since = () => ({ pages: read.pages - before.pages, web: read.web - before.web });
  // A linked page was renamed, or went to the trash.
  Stream.last.tell("pages", "", { workspaceId: "space" });
  await pass(5000);
  expect(since()).toEqual({ pages: 1, web: 0 });
  Stream.last.onerror!();
  await pass(17_000);
  before = { ...read };
  Stream.last.hello();
  await pass(5000);
  expect(since()).toEqual({ pages: 1, web: 1 });
  leave.forEach((stop) => stop());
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

it("takes the arrangement kept with the database when a row is opened without a connection", async () => {
  const presentation = { version: 2, document: null };
  const answers: Record<string, () => Response> = { "/api/databases/far": () => Response.json({ database: {}, presentation }) };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (!answers[url]) throw new TypeError("Failed to fetch");
      return answers[url]();
    }),
  );
  expect(await qc.fetchQuery(presentationQuery("far", "a"))).toBeNull();
  expect(qc.getQueryData(presentationKey("far"))).toEqual(presentation);
  await expect(qc.fetchQuery(presentationQuery("unknown", "a"))).rejects.toThrow();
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

it("reads the databases that read it through a relation too", async () => {
  const relation = { id: "r", name: "Task", type: "relation", config: { databaseId: "db" }, position: 1 };
  const read = {
    projects: vi.fn(async () => ({ properties: [relation] })),
    apart: vi.fn(async () => ({ properties: [{ ...relation, config: { databaseId: "x" } }] })),
  };
  const leave = Object.entries(read).map(([id, queryFn]) => new QueryObserver<unknown>(qc, { queryKey: dbKey(id), queryFn }).subscribe(() => {}));
  Stream.last.hello();
  await pass(2000);
  Object.values(read).forEach((each) => each.mockClear());
  Stream.last.tell("database", "db");
  await pass(20);
  expect(read.projects).toHaveBeenCalledTimes(1);
  expect(read.apart).not.toHaveBeenCalled();
  leave.forEach((unsubscribe) => unsubscribe());
});

it("reads the database of an event again, and nothing else", async () => {
  Stream.last.hello();
  const others = { page: vi.fn(async () => 1), other: vi.fn(async () => ({ properties })), comments: vi.fn(async () => 1) };
  const watch = (queryKey: readonly string[], queryFn: () => Promise<unknown>) => new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {});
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

it.each([
  // What a read takes, and how many there are at most in 12 seconds of changes.
  [50, 13],
  [400, 4],
  [3000, 3],
])("reads at once, then at most once a second while changes go on (a read of %i ms), and doesn't miss the last", async (delay, most) => {
  Stream.last.hello();
  await pass(2000);
  asked = [];
  server.delay = delay;
  for (let i = 0; i < 80; i++) {
    change(`v${i}`);
    Stream.last.tell("database", "db");
    await pass(150);
  }
  expect(asked.length).toBeGreaterThan(1);
  expect(asked.length).toBeLessThanOrEqual(most);
  await pass(11_000);
  expect(shown()).toBe("v79");
});

it.each([
  [1, "up"],
  [12, "gone"],
])("in a tab nobody sees, waits until it is shown, then reads once and asks %i time(s) a minute (its stream is %s)", async (times, stream) => {
  Stream.last.hello();
  await pass(2000);
  asked = [];
  page.document.visibilityState = "hidden";
  change("theirs");
  Stream.last.tell("database", "db");
  for (let i = 0; i < 5; i++) {
    await pass(25_000);
    if (stream === "up") Stream.last.beat();
  }
  expect(asked).toEqual([]);
  page.document.visibilityState = "visible";
  window.dispatchEvent(new Event("visibilitychange"));
  page.document.dispatchEvent(new Event("visibilitychange"));
  await pass(20);
  expect(shown()).toBe("theirs");
  expect(asked).toEqual([200]);
  if (stream === "up") Stream.last.beat();
  asked = [];
  await pass(61_000);
  expect(asked).toEqual(Array(times).fill(304));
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
  // Sent so that this tab doesn't read what the answer brought.
  expect(vi.mocked(sendOrQueue).mock.calls[0]!.at(-1)).toBe(true);
  cache();
});

it.each([900, 3000])("shows a colleague's later value once the answer to one's own edit comes, %i ms late", async (late) => {
  Stream.last.hello();
  await pass(2000);
  let answer!: () => void;
  vi.mocked(sendOrQueue).mockImplementation(
    (() => new Promise((resolve) => (answer = () => resolve({ row: row("mine", 2), related: {}, people: {} } as never)))) as never,
  );
  const seen: CellValue[] = [];
  const cache = qc.getQueryCache().subscribe(() => void (seen.at(-1) !== shown() && seen.push(shown() as CellValue)));
  asked = [];
  void new MutationObserver<unknown, Error, never>(qc, cellMutation(qc, "db") as never).mutate({ rowId: "a", propId: "state", value: "mine" } as never);
  await pass(10);
  change("mine");
  change("theirs");
  Stream.last.tell("database", "db");
  await pass(late);
  expect(shown()).toBe("mine");
  answer();
  await pass(20);
  expect(shown()).toBe("theirs");
  await pass(5000);
  expect(seen).toEqual(["mine", "theirs"]);
  expect(asked).toEqual([200, 200]);
  cache();
});

it("puts a row in another place in one request with its cells, and shows it there from the start", async () => {
  let settle!: { resolve: (saved: unknown) => void; reject: (why: Error) => void };
  vi.mocked(sendOrQueue).mockClear();
  vi.mocked(sendOrQueue).mockImplementation((() => new Promise((resolve, reject) => (settle = { resolve, reject }))) as never);
  const [a, b, c] = ["a", "b", "c"].map((id) => ({ ...row("todo", 1), id }));
  const kept = () => qc.getQueryData<DatabaseData>(dbKey("db"))!.rows;
  const ids = () => (useCellEdits("db")?.inOrder(kept()) ?? kept()).map(({ id }) => id);
  qc.setQueryData<DatabaseData>(dbKey("db"), (d) => ({ ...d!, rows: [a!, b!, c!] }));
  const edit = (edit: object) => new MutationObserver<unknown, Error, never>(qc, cellMutation(qc, "db") as never).mutate({ rowId: "a", values: {}, ...edit } as never);
  const refused = expect(edit({ place: { after: "c" } })).rejects.toThrow("Gone");
  await pass(10);
  expect(vi.mocked(sendOrQueue).mock.calls).toEqual([["/databases/db/rows/a", { values: {}, after: "c" }, undefined, true]]);
  expect(ids()).toEqual(["b", "c", "a"]);
  settle.reject(new Error("Gone"));
  await refused;
  expect(ids()).toEqual(["a", "b", "c"]);

  // Two moves of the same row, answered in the other order: the later one holds.
  await pass(50);
  qc.setQueryData<DatabaseData>(dbKey("db"), (d) => ({ ...d!, rows: [a!, b!, c!] }));
  const first = edit({ place: { after: "b" } });
  await pass(10);
  const { resolve } = settle;
  const second = edit({ values: { state: "done" }, place: { after: "c" } });
  await pass(10);
  expect(ids()).toEqual(["b", "c", "a"]);
  settle.resolve({ row: { ...row("done", 3), id: "a" }, related: {}, people: {} });
  await second;
  expect(ids()).toEqual(["b", "c", "a"]);
  resolve({ row: { ...row("todo", 2), id: "a" }, related: {}, people: {} });
  await first;
  expect(ids()).toEqual(["b", "c", "a"]);
});

it("changes several cells of a row in one request, shown at once and taken back together when it is refused", async () => {
  let settle!: { resolve: (saved: unknown) => void; reject: (why: Error) => void };
  vi.mocked(sendOrQueue).mockClear();
  vi.mocked(sendOrQueue).mockImplementation((() => new Promise((resolve, reject) => (settle = { resolve, reject }))) as never);
  const result = () => useCellEdits("db")?.row(qc.getQueryData<DatabaseData>(dbKey("db"))!.rows[0]!, properties as never).values;
  const edit = (edit: object) => new MutationObserver<unknown, Error, never>(qc, cellMutation(qc, "db") as never).mutate({ rowId: "a", ...edit } as never);
  const moved = edit({ values: { state: "doing", sprint: ["s13"] } });
  await pass(10);
  expect(vi.mocked(sendOrQueue).mock.calls).toEqual([["/databases/db/rows/a", { values: { state: "doing", sprint: ["s13"] } }, undefined, true]]);
  expect(result()).toEqual({ state: "doing", sprint: ["s13"] });
  const refused = expect(moved).rejects.toThrow("No");
  settle.reject(new Error("No"));
  await refused;
  await pass(10);
  expect(result()).toBeUndefined();
  expect(shown()).toBe("todo");

  // A cell that a later edit has changed meanwhile keeps that value; the other one is still this edit's.
  const first = edit({ values: { state: "doing", sprint: ["s13"] } });
  await pass(10);
  const { resolve } = settle;
  const second = edit({ propId: "state", value: "done" });
  await pass(10);
  settle.resolve({ row: { ...row("done", 2) }, related: {}, people: {} });
  await second;
  expect(result()).toMatchObject({ state: "done", sprint: ["s13"] });
  resolve({ row: { ...row("doing", 1), values: { state: "doing", sprint: ["s13"] } }, related: {}, people: {} });
  await first;
  expect(shown()).toBe("done");
  expect(qc.getQueryData<DatabaseData>(dbKey("db"))!.rows[0]!.values).toEqual({ state: "done", sprint: ["s13"] });
});

it("lets somebody who edits some projects only go on with a row they have just made, before the database is read again", async () => {
  const made = { id: "", title: "", values: {} };
  let role = "viewer";
  vi.mocked(fetch).mockImplementation((async (_url: string, init: RequestInit) =>
    Response.json(
      init.method === "POST"
        ? { row: made, related: {}, people: {} }
        : { database: { id: "db", role, people: {}, related: {}, rollupTargets: {}, rows: [row("todo")], properties, views: [] } },
    )) as never);
  const { addRow, insertRow } = useDatabaseActions("db");
  for (const create of [() => addRow.mutateAsync({}), () => insertRow.mutateAsync({ after: null })]) {
    for (role of ["viewer", "editor"]) {
      made.id += "new";
      await view.refetch();
      const done = create();
      await pass(10);
      await done;
      const kept = qc.getQueryData<DatabaseData>(dbKey("db"))!.rows;
      // An editor of the whole database needs no word about a single row.
      expect(kept.filter((r) => r.id === made.id)).toEqual([role === "viewer" ? { ...made, role: "editor" } : made]);
    }
  }
});

it("adds a new row, column or view once, and not over what was read before its answer", async () => {
  const base = { id: "db", role: "full", people: {}, related: {}, rollupTargets: {} };
  let has: Pick<DatabaseData, "rows" | "properties" | "views">;
  let late: Promise<void> | undefined;
  let answer!: (body: object) => void;
  let reads = 0;
  vi.mocked(fetch).mockImplementation((async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return new Promise((resolve) => (answer = (body) => resolve(Response.json(body))));
    reads++;
    const database = { ...base, ...has };
    await late;
    return Response.json({ database });
  }) as never);
  const actions = useDatabaseActions("db");
  const cases = [
    ["rows", "row", () => actions.addRow.mutateAsync({})],
    ["rows", "row", () => actions.insertRow.mutateAsync({ after: null })],
    ["rows", "row", () => actions.duplicateRow.mutateAsync("a")],
    ["properties", "property", () => actions.addProperty.mutateAsync({ name: "New", type: "text" })],
    ["views", "view", () => actions.createView.mutateAsync({ name: "New", type: "table" })],
  ] as const;
  const kept = () => qc.getQueryData<DatabaseData>(dbKey("db"))!;
  const old = { rows: [row("todo")], properties, views: [] } as unknown as typeof has;
  const made = { id: "new", title: "made", name: "made", type: "text", config: {}, values: {} };
  for (const [list, name, create] of cases) {
    const begin = async () => {
      has = old;
      await view.refetch();
      const done = create();
      await pass(10);
      return { done };
    };
    // Alone: the answer is added, and nothing is read.
    let { done } = await begin();
    reads = 0;
    has = { ...old, [list]: [...old[list], made] };
    answer({ [name]: made, related: {}, people: {} });
    await pass(10);
    await done;
    expect(kept()[list].filter((item) => item.id === "new")).toEqual([made]);
    // A copied row can show in other databases too: they are all read.
    expect(reads).toBe(create === cases[2][2] ? 1 : 0);

    // Read, with a colleague's change to it, before the answer.
    ({ done } = await begin());
    has = { ...old, [list]: [...old[list], { ...made, title: "theirs", name: "theirs" }] };
    await view.refetch();
    answer({ [name]: made, related: {}, people: {} });
    await pass(10);
    await done;
    expect(kept()[list]).toEqual(has[list]);

    // A read sent before it was made is answered after it: it never goes away again.
    ({ done } = await begin());
    let release!: () => void;
    late = new Promise((resolve) => (release = resolve));
    void view.refetch();
    await pass(10);
    late = undefined;
    has = { ...old, [list]: [...old[list], made] };
    answer({ [name]: made, related: {}, people: {} });
    const there: boolean[] = [];
    const watch = qc.getQueryCache().subscribe(() => void there.push(kept()[list].some((item) => item.id === "new")));
    await pass(10);
    release();
    await pass(10);
    await done;
    watch();
    expect(there.slice(there.indexOf(true))).not.toContain(false);
    expect(kept()[list]).toEqual(has[list]);

    // Made and deleted again before the answer.
    ({ done } = await begin());
    has = { ...old, rows: [row("theirs")] };
    await view.refetch();
    answer({ [name]: made, related: {}, people: {} });
    await pass(10);
    await done;
    expect(kept()[list]).toEqual(has[list]);
  }
});

it("keeps a colleague's reply read before the late answer to one's own", async () => {
  let threads = [{ id: "t", comments: ["first"] }];
  let answer!: (body: object) => void;
  let reads = 0;
  vi.mocked(fetch).mockImplementation((async (_url: string, init: RequestInit) => {
    if (init.method === "POST") return new Promise((resolve) => (answer = (body) => resolve(Response.json(body))));
    reads++;
    return Response.json({ threads });
  }) as never);
  const leave = new QueryObserver(qc, commentsQuery("p")).subscribe(() => {});
  const shownThreads = () => qc.getQueryData(commentsKey("p"));
  const update = useThreadUpdate("p");
  const reply = () => update(() => api("/comments/threads/t/replies", { method: "POST", body: {} }));
  await pass(10);
  let done = reply();
  await pass(10);
  reads = 0;
  threads = [{ id: "t", comments: ["first", "mine"] }];
  answer({ thread: threads[0] });
  await pass(10);
  await done;
  expect(shownThreads()).toEqual(threads);
  expect(reads).toBe(0);

  done = reply();
  await pass(10);
  const late = { id: "t", comments: ["first", "mine", "again"] };
  threads = [{ id: "t", comments: [...late.comments, "theirs"] }];
  await qc.invalidateQueries({ queryKey: commentsKey("p") });
  answer({ thread: late });
  await pass(10);
  await done;
  expect(shownThreads()).toEqual(threads);
  leave();
});

it("knows its own edit by the id it went with: once, for half a minute, and only as long as the same person is signed in", async () => {
  Stream.last.hello();
  await pass(2000);
  const reads = async (more?: object) => {
    asked = [];
    Stream.last.tell("database", "db", more);
    await pass(1500);
    return asked.length;
  };
  // The id is made for each request, and goes with no other.
  for (const showsAnswer of [true, true, false]) void api("/databases/db/rows/a", { method: "PATCH", body: {}, showsAnswer });
  await pass(20);
  const sent = vi
    .mocked(fetch)
    .mock.calls.slice(-3)
    .map(([, init]) => (init!.headers as Record<string, string>)["x-nibloft-edit"]);
  expect(sent).toEqual([expect.stringMatching(/^[\w-]{36}$/), expect.stringMatching(/^[\w-]{36}$/), undefined]);
  expect(sent[0]).not.toBe(sent[1]);
  expect(await reads({ edits: [sent[0]] })).toBe(0);
  expect(await reads({ edits: [sent[0]] })).toBe(1);

  // What an older server sends, or one that says nothing of the edits, is read.
  expect(await reads({ tab: sent[1] })).toBe(1);
  expect(await reads({ edits: [] })).toBe(1);
  expect(await reads()).toBe(1);

  await pass(20_000);
  expect(await reads({ edits: [sent[1]] })).toBe(0);
  const late = nameEdit();
  await pass(30_000);
  expect(await reads({ edits: [late] })).toBe(1);

  const before = nameEdit();
  page.leave!();
  useLiveEvents(true);
  Stream.last.onopen!();
  expect(await reads({ edits: [before] })).toBe(1);
});

it("reads again what a text shows of the rows it links to, after one's own changes too", async () => {
  Stream.last.hello();
  const read = (id: string, parentId: string, item?: object) => {
    const queryFn = vi.fn(async () => new Map([["row", { id: "row", parentId, item }]]));
    const leave = new QueryObserver(qc, { queryKey: [...keys.page(id), "links"], queryFn, staleTime: Infinity }).subscribe(() => {});
    return { queryFn, leave };
  };
  const texts = [read("here", "db", { key: "WEB-1" }), read("elsewhere", "other", { key: "WEB-1" }), read("plain", "db")];
  await pass(10);
  Stream.last.tell("database", "db", { edits: [nameEdit()] });
  await pass(500);
  expect(texts.map(({ queryFn }) => queryFn.mock.calls.length)).toEqual([2, 1, 1]);
  for (const { leave } of texts) leave();
});
