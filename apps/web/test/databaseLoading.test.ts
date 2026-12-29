import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { writtenCell, type CellInput, type CellValue, type DatabaseData, type DatabaseRow } from "@nibloft/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { toastError } from "../src/components/Toasts";
import { cellMutation, databaseQuery, dbKey, pendingCells, rowFromDatabase, rowKey, type RowData } from "../src/database/hooks";
import { ApiError } from "../src/lib/api";
import { sendOrQueue } from "../src/lib/offline";
import { showSavedPage } from "../src/lib/queries";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} }, visibilityState: "visible" }));
vi.mock("../src/components/Toasts", () => ({ toastError: vi.fn() }));
vi.mock("../src/lib/offline", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/offline")>()), sendOrQueue: vi.fn() }));
vi.mock("../src/lib/resource-authorization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/resource-authorization")>()),
  // The account may read its offline copy.
  offlineResponse: (_path: string, data: unknown) => ({ data }),
}));

/** When the server took a change, by its version. */
const at = (version: number) => new Date(version).toISOString();
const row = (id: string, state: CellValue, title = id) =>
  ({ id, title, icon: null, values: { name: title, state, note: "" }, updatedAt: at(1) }) as unknown as DatabaseRow;
const properties = [
  { id: "name", name: "Name", type: "title", config: {}, position: 0 },
  { id: "state", name: "State", type: "text", config: {}, position: 1 },
  { id: "note", name: "Note", type: "text", config: {}, position: 2 },
];

/** What the server has, its version, and the validators it was sent. */
let server: { rows: DatabaseRow[]; version: number };
let asked: { validator: string | null; status: number }[];
/** Holds the answers to database reads back, as they were when asked. */
let hold: Promise<void> | undefined;
/** Without network: reads get the browser's offline copy, which is the first answer. */
let offline: boolean;
let qc: QueryClient;
let patches: { values: Record<string, CellValue>; answer: (row: DatabaseRow | null) => void; refuse: (error: Error) => void }[];
let edits: MutationObserver<unknown, Error, { rowId: string; propId: string; value: CellInput }>;

const change = (id: string, values: Record<string, CellValue>) => {
  const version = server.version + 1;
  server = { version, rows: server.rows.map((r) => (r.id === id ? { ...r, values: { ...r.values, ...values }, updatedAt: at(version) } : r)) };
  return server.rows.find((r) => r.id === id)!;
};
const poll = () => qc.fetchQuery(databaseQuery("db"));
const kept = () => qc.getQueryData<DatabaseData>(dbKey("db"))!;
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A cell as the views show it: what is kept, with the edits on their way over it. */
const shown = (id: string, propId = "state") =>
  pendingCells(qc, "db")
    .map((m) => m.state.variables!)
    .reduce((value, edit) => (edit.rowId === id && edit.propId === propId ? writtenCell(value, edit.value) : value), kept().rows.find((r) => r.id === id)!.values[propId]);
const edit = (value: CellInput, propId = "state") => void edits.mutate({ rowId: "a", propId, value }).catch(() => {});

beforeEach(async () => {
  server = { rows: [row("a", "todo"), row("b", "todo")], version: 1 };
  asked = [];
  hold = undefined;
  offline = false;
  patches = [];
  const offlineRows = server.rows;
  vi.mocked(toastError).mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const validator = (init.headers as Record<string, string>)["if-none-match"] ?? null;
      const { rows, version } = server;
      const etag = `"${version}"`;
      if (offline) {
        const database = { id: "db", title: "Tasks", role: "owner", properties, views: [], rows: offlineRows, people: {}, related: {}, rollupTargets: {} };
        return Response.json({ database }, { headers: { etag: '"1"', "x-nibloft-offline": "1" } });
      }
      const status = validator === etag ? 304 : 200;
      asked.push({ validator, status });
      await hold;
      if (status === 304) return new Response(null, { status });
      const database = { id: "db", title: "Tasks", role: "owner", properties, views: [], rows, people: {}, related: {}, rollupTargets: {} };
      return Response.json({ database }, { headers: { etag } });
    }),
  );
  vi.mocked(sendOrQueue).mockImplementation(
    (_path, { values }) =>
      new Promise((resolve, reject) => {
        const answer = (updated: DatabaseRow | null) => resolve((updated && { row: updated, related: {}, people: {} }) as never);
        patches.push({ values: values as Record<string, CellValue>, answer, refuse: reject });
      }),
  );
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: "always" }, mutations: { networkMode: "always" } } });
  edits = new MutationObserver(qc, cellMutation(qc, "db") as never);
  await poll();
});

it("keeps asking for changes only, after changes made elsewhere", async () => {
  for (const state of ["doing", "done"]) {
    change("a", { state });
    await poll();
    expect(asked.at(-1)!.status).toBe(200);
    const before = kept();
    expect(before.rows[0]!.values.state).toBe(state);
    await poll();
    expect(asked.at(-1)).toEqual({ validator: `"${server.version}"`, status: 304 });
    expect(kept()).toBe(before);
  }
});

it("keeps asking for changes only, after a cell changed here", async () => {
  edit("done");
  await settled();
  patches[0]!.answer(change("a", { state: "done" }));
  await settled();
  // The copy changed here has no version of its own: read in full once, then not again.
  await poll();
  await poll();
  await poll();
  expect(asked.slice(1).map((a) => a.status)).toEqual([200, 304, 304]);
});

it("keeps what was changed here while an unchanged answer was on its way", async () => {
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  const reading = poll();
  qc.setQueryData<DatabaseData>(dbKey("db"), (d) => d && { ...d, title: "Renamed" });
  release();
  await reading;
  expect(asked.at(-1)!.status).toBe(304);
  expect(kept().title).toBe("Renamed");
});

it("shows an edit at once, whatever is read before the server answers", async () => {
  edit("done");
  expect(shown("a")).toBe("done");
  await poll();
  expect(shown("a")).toBe("done");

  // Read before the edit is stored, received after its answer.
  const view = new QueryObserver(qc, databaseQuery("db"));
  const stop = view.subscribe(() => {});
  await settled();
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  change("b", { state: "other" });
  void view.refetch();
  await settled();
  patches[0]!.answer(change("a", { state: "done" }));
  hold = undefined;
  await settled();
  expect(shown("a")).toBe("done");
  release();
  await settled();
  expect(shown("a")).toBe("done");
  expect(shown("b")).toBe("other");
  stop();
});

it("puts the old value back, with the message, when the server refuses", async () => {
  qc.setQueryData<RowData>(rowKey("a"), rowFromDatabase(qc, "db", "a"));
  edit("done");
  await settled();
  expect(shown("a")).toBe("done");
  patches[0]!.refuse(new ApiError(423, "locked", "This page is locked"));
  await settled();
  expect(toastError).toHaveBeenCalledOnce();
  expect(vi.mocked(toastError).mock.calls[0]![0]).toMatchObject({ message: "This page is locked" });
  expect(shown("a")).toBe("todo");
  expect(kept().rows[0]!.values.state).toBe("todo");
  expect(qc.getQueryState(rowKey("a"))!.isInvalidated).toBe(true);
});

it("keeps the same objects for what an edit doesn't change, so that only its row is drawn again", async () => {
  const before = kept();
  edit("done");
  await settled();
  patches[0]!.answer(change("a", { state: "done" }));
  await settled();
  const after = kept();
  expect(after.rows[0]).not.toBe(before.rows[0]);
  expect(after.rows[1]).toBe(before.rows[1]);
  for (const key of ["properties", "people", "related", "rollupTargets"] as const) expect(after[key]).toBe(before[key]);
});

it("leaves an edit kept offline to the queue", async () => {
  const before = kept();
  edit("done");
  await settled();
  patches[0]!.answer(null);
  await settled();
  expect(pendingCells(qc, "db")).toEqual([]);
  expect(kept()).toBe(before);
  expect(toastError).not.toHaveBeenCalled();
});

it("keeps the last of two edits of a cell, in whatever order they are answered", async () => {
  edit("doing");
  edit("done");
  await settled();
  const first = change("a", { state: "doing" });
  const second = change("a", { state: "done" });
  patches[1]!.answer(second);
  await settled();
  expect(shown("a")).toBe("done");
  patches[0]!.answer(first);
  await settled();
  expect(shown("a")).toBe("done");
});

it("shows both of two links added at once, in whatever order they are answered", async () => {
  // The server takes them one after the other, in either order, and answers them in either order.
  for (const [first, second] of [[0, 1], [1, 0]] as const)
    for (const answered of [[0, 1], [1, 0]] as const) {
      patches = [];
      change("a", { note: ["x"] });
      await poll();
      edit({ add: ["one"] }, "note");
      edit({ add: ["two"], remove: ["x"] }, "note");
      await settled();
      const both = () => [...((shown("a", "note") as string[] | null) ?? [])].sort();
      expect(both()).toEqual(["one", "two"]);
      const rows: DatabaseRow[] = [];
      for (const at of [first, second]) {
        const now = server.rows.find((r) => r.id === "a")!.values.note;
        rows[at] = change("a", { note: writtenCell(now, patches[at]!.values.note as CellInput) });
      }
      for (const at of answered) {
        patches[at]!.answer(rows[at]!);
        await settled();
        expect(both()).toEqual(["one", "two"]);
      }
    }
});

it("keeps two cells of a row edited together, in whatever order they are answered", async () => {
  edit("done");
  edit("urgent", "note");
  await settled();
  const first = change("a", { state: "done" });
  patches[1]!.answer(change("a", { note: "urgent" }));
  await settled();
  patches[0]!.answer(first);
  await settled();
  expect([shown("a"), shown("a", "note")]).toEqual(["done", "urgent"]);
});

it("reads the row again after answers in another order, for what the server computes from both edits", async () => {
  qc.setQueryData<RowData>(rowKey("a"), rowFromDatabase(qc, "db", "a"));
  edit("done");
  edit("urgent", "note");
  await settled();
  patches[1]!.answer(change("a", { note: "urgent" }));
  await settled();
  expect(qc.getQueryState(rowKey("a"))!.isInvalidated).toBe(false);
  patches[0]!.answer(change("a", { state: "done" }));
  await settled();
  expect(qc.getQueryState(rowKey("a"))!.isInvalidated).toBe(true);
  expect(qc.getQueryState(dbKey("db"))!.isInvalidated).toBe(true);
});

/** An open view of the database, and every value the row's cells went through on it, while `run` goes on. */
async function watching(run: () => Promise<void>) {
  const seen: string[] = [];
  const look = () => {
    const now = kept().rows.some((r) => r.id === "a") ? [shown("a"), shown("a", "note"), shown("a", "both")].join(" ") : "gone";
    if (seen.at(-1) !== now) seen.push(now);
  };
  // As drawn: after what happens at once.
  const stops = [qc.getQueryCache(), qc.getMutationCache()].map((cache) => cache.subscribe(() => queueMicrotask(look)));
  const stop = new QueryObserver(qc, databaseQuery("db")).subscribe(() => {});
  await settled();
  asked = [];
  seen.length = 0;
  await run();
  await settled();
  stops.forEach((unsubscribe) => unsubscribe());
  stop();
  return seen;
}
/** What a "database" event does. */
const told = () => qc.invalidateQueries({ queryKey: dbKey("db") });

it("reads nothing after an edit nobody else interferes with, nor after two cells of a row edited together", async () => {
  await watching(async () => {
    edit("mine");
    await settled();
    patches[0]!.answer(change("a", { state: "mine" }));
    await settled();
    // A card dropped in another column and lane.
    edit("done");
    edit("urgent", "note");
    await settled();
    patches[1]!.answer(change("a", { state: "done" }));
    await settled();
    patches[2]!.answer(change("a", { note: "urgent" }));
  });
  expect(asked).toEqual([]);
  expect([shown("a"), shown("a", "note")]).toEqual(["done", "urgent"]);
});

it.each([
  // What a colleague writes in the row while the answer is on its way, and what the cells show in turn (state, note, formula).
  ["the same cell", { state: "theirs", both: "theirs" }, ["mine  ", "mine  theirs", "theirs  theirs"]],
  ["another cell", { note: "theirs", both: "mine+theirs" }, ["mine  ", "mine theirs mine+theirs"]],
])("keeps what was read after an edit when its answer comes late: %s", async (_which, theirs, steps) => {
  const seen = await watching(async () => {
    edit("mine");
    await settled();
    const answer = change("a", { state: "mine", both: "mine" });
    change("a", theirs);
    await told();
    patches[0]!.answer(answer);
  });
  expect(seen).toEqual(steps);
  expect(kept().rows).toEqual(server.rows);
  // One read for the event, one after the answer.
  expect(asked).toHaveLength(2);
});

it("reads nothing more for edits that go on after a colleague changed another row", async () => {
  await watching(async () => {
    // Read while each edit is on its way: before the server took it, then after.
    for (const [i, first] of [true, false, true, false].entries()) {
      edit(`mine ${i}`);
      await settled();
      if (!first) change("a", { state: `mine ${i}` });
      change("b", { state: `theirs ${i}` });
      await told();
      patches[i]!.answer(first ? change("a", { state: `mine ${i}` }) : server.rows.find((r) => r.id === "a")!);
      await settled();
    }
  });
  expect(asked).toHaveLength(4);
  expect(kept().rows).toEqual(server.rows);
});

it("reads nothing after a cell changed twice before the first answer", async () => {
  await watching(async () => {
    edit("first");
    edit("second");
    await settled();
    const first = change("a", { state: "first" });
    const second = change("a", { state: "second" });
    patches[0]!.answer(first);
    await settled();
    patches[1]!.answer(second);
  });
  expect(asked).toEqual([]);
  expect(shown("a")).toBe("second");
});

it("keeps a row deleted, and the order changed, while an edit's answer was on its way", async () => {
  await watching(async () => {
    edit("mine");
    await settled();
    const answer = change("a", { state: "mine" });
    server = { version: server.version + 1, rows: [...server.rows].reverse() };
    await told();
    patches[0]!.answer(answer);
    await settled();
    expect(kept().rows.map((r) => r.id)).toEqual(["b", "a"]);

    edit("again");
    await settled();
    const late = change("a", { state: "again" });
    server = { version: server.version + 1, rows: server.rows.filter((r) => r.id !== "a") };
    await told();
    patches[1]!.answer(late);
  });
  expect(kept().rows.map((r) => r.id)).toEqual(["b"]);
});

it("shows what a colleague wrote when the edit over it is refused", async () => {
  const seen = await watching(async () => {
    edit("mine");
    await settled();
    change("a", { state: "theirs" });
    await told();
    patches[0]!.refuse(new ApiError(423, "locked", "This page is locked"));
  });
  expect(seen).toEqual(["mine  ", "theirs  "]);
});

it("settles on the server's word when it took one's own edits in another order than they were made", async () => {
  await watching(async () => {
    // Of one cell: the last typed shows until then.
    edit("first");
    edit("second");
    await settled();
    const second = change("a", { state: "second" });
    patches[0]!.answer(change("a", { state: "first" }));
    await settled();
    expect(shown("a")).toBe("second");
    patches[1]!.answer(second);
    await settled();
    expect(shown("a")).toBe("first");
    expect(asked).toHaveLength(1);

    // Of two cells: the later answer lacks the other cell, which never shows its old value.
    edit("done");
    edit("urgent", "note");
    await settled();
    const note = change("a", { note: "urgent" });
    patches[2]!.answer(change("a", { state: "done" }));
    await settled();
    const seen = await watching(async () => patches[3]!.answer(note));
    expect(seen).toEqual(["done urgent "]);
  });
  expect(kept().rows).toEqual(server.rows);
});

it("keeps a saved cell when the network goes, instead of the older offline copy", async () => {
  edit("done");
  await settled();
  patches[0]!.answer(change("a", { state: "done" }));
  await settled();
  offline = true;
  await poll();
  await poll();
  expect(shown("a")).toBe("done");

  // A change that is not saved (rows being deleted) still gives way to the offline copy.
  qc.setQueryData<DatabaseData>(dbKey("db"), (d) => d && { ...d, rows: [] });
  await poll();
  expect(kept().rows).toHaveLength(2);
});

it("updates every copy of the row: linked views and its own page", async () => {
  const linked = { pageId: "page", blockId: "block" };
  await qc.fetchQuery(databaseQuery("db", linked));
  qc.setQueryData<RowData>(rowKey("a"), rowFromDatabase(qc, "db", "a"));
  edit("Renamed", "name");
  await settled();
  patches[0]!.answer({ ...change("a", { name: "Renamed" }), title: "Renamed" });
  await settled();
  expect(qc.getQueryData<DatabaseData>(databaseQuery("db", linked).queryKey)!.rows[0]!.title).toBe("Renamed");
  expect(qc.getQueryData<RowData>(rowKey("a"))!.row.title).toBe("Renamed");
});

it("finds a row in any view of its database already read", () => {
  expect(rowFromDatabase(qc, "db", "b")).toMatchObject({ row: { id: "b" }, role: "owner", properties });
  expect(rowFromDatabase(qc, "db", "gone")).toBeUndefined();
  expect(rowFromDatabase(qc, "other", "b")).toBeUndefined();
});

it("shows a row's title saved on its page in the databases read before", async () => {
  await showSavedPage(qc, "a", { title: "Renamed", icon: "🐦" });
  expect(kept().rows[0]).toMatchObject({ title: "Renamed", icon: "🐦", values: { name: "Renamed", state: "todo" } });
  const before = kept();
  await showSavedPage(qc, "elsewhere", { title: "Other" });
  expect(kept()).toBe(before);
});
