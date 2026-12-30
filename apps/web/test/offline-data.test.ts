import type { DatabaseData, DatabaseRow, PageDetail } from "@nibloft/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, apiWithSource, ApiError } from "../src/lib/api";

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(),
  apiWithSource: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

const queueKey = "nibloft-offline-queue";
const journalKey = `${queueKey}:alice`;
const liveAlice = { data: { user: { id: "alice" } }, fromOffline: false };
const pageAccess = (id: string, extra?: object, offline = false) =>
  Response.json({ page: { id, role: "editor", locked: false, ...extra } }, { headers: offline ? { "x-nibloft-offline": "1" } : {} });
const changes = () => JSON.parse(stored.get(journalKey)!).changes;
const userKey = "nibloft-offline-user";
const stored = new Map<string, string>();
const deleteCache = vi.fn();
const put = vi.fn();
const postMessage = vi.fn();
const deleteDatabase = vi.fn();

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  deleteCache.mockResolvedValue(true);
  put.mockResolvedValue(undefined);
  deleteDatabase.mockImplementation(() => {
    const request: { onsuccess?: () => void } = {};
    queueMicrotask(() => request.onsuccess?.());
    return request;
  });
  vi.mocked(apiWithSource).mockResolvedValue(liveAlice);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected access request")));
  stored.clear();
  stored.set(userKey, "alice");
  stored.set(queueKey, JSON.stringify([{ path: "/pages/one", method: "PATCH", body: { title: "Offline edit" } }]));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("navigator", { onLine: true, serviceWorker: { controller: { postMessage } } });
  vi.stubGlobal("indexedDB", {
    databases: async () => [{ name: "nibloft-page-one" }, { name: "other-app" }],
    deleteDatabase,
  });
  vi.stubGlobal("caches", { delete: deleteCache, open: async () => ({ put }) });
});

it("keeps links changed offline as changes: two of a cell both apply, over what the server has by then", async () => {
  stored.delete(queueKey);
  const { claimOfflineData, flush, sendOrQueue, withQueuedRow } = await import("../src/lib/offline");
  await claimOfflineData("alice");
  const row = { id: "row", title: "Item", values: { links: ["a", "b"], one: ["p"] } } as unknown as DatabaseRow;
  const path = "/databases/db/rows/row";
  vi.stubGlobal("navigator", { onLine: false });
  await sendOrQueue(path, { values: { links: { add: ["c"] }, one: ["q"] } });
  await sendOrQueue(path, { values: { links: { add: ["d"], remove: ["a", "c"] }, one: { remove: ["q"] } } });
  expect(withQueuedRow("db", row).values).toEqual({ links: ["b", "d"], one: null });
  // Two that aren't joined, since another page was changed in between, are laid over each other in their order.
  await sendOrQueue("/pages/other", { title: "Other" });
  await sendOrQueue(path, { values: { links: { add: ["a"], remove: ["d"] } } });
  expect(withQueuedRow("db", row).values.links).toEqual(["b", "a"]);
  // Somebody else linked "z" meanwhile.
  expect(withQueuedRow("db", { ...row, values: { ...row.values, links: ["a", "b", "z"] } }).values.links).toEqual(["b", "z", "a"]);

  vi.stubGlobal("navigator", { onLine: true });
  vi.mocked(api).mockResolvedValue(null);
  await flush();
  expect(vi.mocked(api).mock.calls.filter(([to]) => to === path).map(([, options]) => (options as { body: object }).body)).toEqual([
    { values: { links: { add: ["d"], remove: ["a", "c"] }, one: null } },
    { values: { links: { add: ["a"], remove: ["d"] } } },
  ]);
  expect(changes()).toEqual([]);
});

describe("an edit made right before the page is closed", () => {
  it("is in this browser at once, and sent when the app is opened again", async () => {
    const lib = await import("../src/lib/offline");
    await lib.claimOfflineData("alice");
    lib.keepPageEdit("alice", "/pages/two", { title: "Typed last" });
    expect(changes()).toMatchObject([{ body: { title: "Offline edit" } }, { path: "/pages/two", method: "PATCH", body: { title: "Typed last" } }]);
    expect(lib.isQueuedPageHeld("two")).toBe(false);
    await lib.flush();
    expect(api).toHaveBeenCalledWith("/pages/two", { method: "PATCH", body: { title: "Typed last" } });
    expect(changes()).toEqual([]);
  });

  it("is given to the page before it leaves the queue: the page never shows the old title in between", async () => {
    const lib = await import("../src/lib/offline");
    await lib.claimOfflineData("alice");
    const queued: [string, unknown, number][] = [];
    lib.setFlushedHandler(
      () => {},
      (id, body) => queued.push([id, body, changes().length]),
    );
    lib.keepPageEdit("alice", "/pages/two", { title: "Typed last" });
    await lib.flush();
    expect(queued).toEqual([
      ["one", { title: "Offline edit" }, 2],
      ["two", { title: "Typed last" }, 1],
    ]);
  });

  it("waits for a check of the access where the page's edits already do", async () => {
    const lib = await import("../src/lib/offline");
    await lib.claimOfflineData("alice");
    lib.parkPageEdit("alice", "/pages/two", { icon: "x" });
    lib.keepPageEdit("alice", "/pages/two", { title: "Typed last" });
    expect(changes().at(-1)).toMatchObject({ path: "/pages/two", body: { title: "Typed last" } });
    expect(lib.isQueuedPageHeld("two")).toBe(true);
  });
});

describe("the place of a row in the order by hand", () => {
  const path = (id: string) => `/databases/db/rows/${id}`;
  const rows = ["a", "b", "c"].map((id) => ({ id, title: id, values: {} }) as unknown as DatabaseRow);
  const started = async () => {
    stored.delete(queueKey);
    const lib = await import("../src/lib/offline");
    await lib.claimOfflineData("alice");
    vi.stubGlobal("navigator", { onLine: false, serviceWorker: { controller: { postMessage } } });
    const shown = () => lib.withQueuedChanges({ id: "db", properties: [], rows } as unknown as DatabaseData).rows;
    const online = () => vi.stubGlobal("navigator", { onLine: true, serviceWorker: { controller: { postMessage } } });
    return { ...lib, shown, online };
  };
  const gone = () => new (ApiError as unknown as new (...args: unknown[]) => Error)(400, "unknown_place", "It is gone.");

  it("is shown while offline, and only the last one of a row is sent", async () => {
    const { sendOrQueue, shown, online, flush } = await started();
    await sendOrQueue(path("a"), { values: { n: 1 }, after: "b" });
    await sendOrQueue(path("a"), { values: { m: 2 } });
    expect(changes()).toMatchObject([{ body: { values: { n: 1, m: 2 }, after: "b" } }]);
    await sendOrQueue(path("a"), { values: {}, before: "c" });
    expect(changes()[0].body).toEqual({ values: { n: 1, m: 2 }, before: "c" });
    await sendOrQueue(path("c"), { values: {}, after: null });
    expect(shown().map(({ id }) => id)).toEqual(["c", "b", "a"]);
    expect(shown()[2]!.values).toEqual({ n: 1, m: 2 });
    online();
    await flush();
    expect(vi.mocked(api).mock.calls.map(([to, request]) => [to, request?.body])).toEqual([
      [path("a"), { values: { n: 1, m: 2 }, before: "c" }],
      [path("c"), { values: {}, after: null }],
    ]);
    expect(changes()).toEqual([]);
  });

  it("is dropped when the row beside it is gone, and the cells are saved all the same", async () => {
    const { sendOrQueue, online, flush, useOfflineQueue } = await started();
    await sendOrQueue(path("a"), { values: { n: 1 }, after: "b" });
    await sendOrQueue(path("c"), { values: {}, after: "b" });
    online();
    vi.mocked(api).mockImplementation(async (_path, request) => {
      if ("after" in (request!.body as object)) throw gone();
      return undefined as never;
    });
    await flush();
    expect(vi.mocked(api).mock.calls.map(([, request]) => request?.body)).toEqual([
      { values: { n: 1 }, after: "b" },
      { values: { n: 1 } },
      { values: {}, after: "b" },
    ]);
    expect(changes()).toEqual([]);
    expect(useOfflineQueue().failures).toEqual(["It is gone."]);
  });
});

describe("clearing stored offline data", () => {
  it("locks API copies on expiry and restores the editor documents and outbox to their owner", async () => {
    const { claimOfflineData, clearOfflineData, flush, isOfflineDataPaused, withQueuedPage } = await import("../src/lib/offline");
    await claimOfflineData("alice");
    await clearOfflineData({ keepEdits: true });

    expect(postMessage).toHaveBeenCalledWith({ type: "nibloft:session-held" });
    expect(deleteCache).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(stored.get(userKey)).toBe("alice");
    expect(changes()).toHaveLength(1);
    expect(isOfflineDataPaused()).toBe(true);
    await flush();
    expect(api).not.toHaveBeenCalled();

    await claimOfflineData("alice");
    expect(isOfflineDataPaused()).toBe(false);
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(changes()).toHaveLength(1);
    expect(withQueuedPage({ id: "one", title: "Server title" } as PageDetail).title).toBe("Server title");
    vi.mocked(fetch).mockResolvedValueOnce(pageAccess("one"));
    await flush(true);
    expect(api).toHaveBeenCalledExactlyOnceWith("/pages/one", { method: "PATCH", body: { title: "Offline edit" } });
    expect(changes()).toHaveLength(0);
  });

  it("retains editor documents and isolates the other account's journal", async () => {
    const { claimOfflineData, clearOfflineData, flush, isOfflineDataPaused } = await import("../src/lib/offline");
    await clearOfflineData({ keepEdits: true });
    expect(deleteDatabase).not.toHaveBeenCalled();
    await claimOfflineData("bob");
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(isOfflineDataPaused()).toBe(false);
    await flush();
    expect(api).not.toHaveBeenCalled();
    expect(stored.get(userKey)).toBe("bob");
    expect(changes()).toHaveLength(1);
  });

  it("locks stored edits when the outbox session check receives a 401", async () => {
    const { claimOfflineData, flush, isOfflineDataPaused, subscribeToOfflinePause } = await import("../src/lib/offline");
    await claimOfflineData("alice");
    const paused = vi.fn();
    const unsubscribe = subscribeToOfflinePause(paused);
    vi.mocked(apiWithSource).mockRejectedValueOnce(new ApiError(401, "unauthorized", "Signed out"));
    await flush();
    unsubscribe();

    expect(apiWithSource).toHaveBeenCalledExactlyOnceWith("/auth/me");
    expect(api).not.toHaveBeenCalled();
    expect(paused).toHaveBeenCalledOnce();
    expect(isOfflineDataPaused()).toBe(true);
    expect(deleteCache).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(changes()).toHaveLength(1);
  });

  it("keeps a policy-refused edit across reopening, syncs unrelated text, and lets the owner retry", async () => {
    stored.set(
      queueKey,
      JSON.stringify([
        { path: "/pages/one", method: "PATCH", body: { title: "Keep for retry" } },
        { path: "/pages/two", method: "PATCH", body: { title: "Sync now" } },
      ]),
    );
    const first = await import("../src/lib/offline");
    await first.claimOfflineData("alice");
    vi.mocked(api)
      .mockRejectedValueOnce(new ApiError(413, "storage_limit", "Storage is full"))
      .mockResolvedValueOnce(null);
    await first.flush();
    expect(api).toHaveBeenLastCalledWith("/pages/two", { method: "PATCH", body: { title: "Sync now" } });
    expect(changes()).toMatchObject([{ path: "/pages/one", method: "PATCH", body: { title: "Keep for retry" }, refusal: { code: "storage_limit" } }]);

    vi.resetModules();
    const reopened = await import("../src/lib/offline");
    await reopened.claimOfflineData("alice");
    vi.mocked(api).mockResolvedValueOnce(null);
    const { refused } = reopened.useOfflineQueue();
    expect(refused).toEqual([{ code: "storage_limit" }]);
    reopened.resolveQueuedRefusal(refused[0]!, true);
    await reopened.flush();
    expect(api).toHaveBeenLastCalledWith("/pages/one", { method: "PATCH", body: { title: "Keep for retry" } });
    expect(changes()).toHaveLength(0);
  });

  it("keeps throttled edits through their deadline and discards a refused edit only for the active owner", async () => {
    const retryAt = Date.now() + 60_000;
    stored.set(queueKey, JSON.stringify([{ path: "/pages/one", method: "PATCH", body: { title: "Wait" }, refusal: { code: "too_many_requests", retryAt } }]));
    const offline = await import("../src/lib/offline");
    await offline.claimOfflineData("alice");
    await offline.flush();
    expect(api).not.toHaveBeenCalledWith("/pages/one", expect.anything());
    const change = offline.useOfflineQueue().refused[0]!;
    offline.resolveQueuedRefusal(change, true);
    expect(stored.get(journalKey)).toContain("too_many_requests");
    await offline.clearOfflineData({ keepEdits: true });
    offline.resolveQueuedRefusal(change, false);
    expect(changes()).toHaveLength(1);
    await offline.claimOfflineData("alice");
    expect(offline.useOfflineQueue().refused).toEqual([]);
    vi.mocked(fetch).mockResolvedValueOnce(pageAccess("one"));
    await offline.flush(true);
    offline.resolveQueuedRefusal(offline.useOfflineQueue().refused[0]!, false);
    expect(changes()).toHaveLength(0);
  });

  it("holds the account outbox and records pending server logout on explicit sign-out", async () => {
    const { clearOfflineData } = await import("../src/lib/offline");
    await clearOfflineData({ pendingSignOut: true });
    expect(put).toHaveBeenCalledWith("/.nibloft/sign-out-pending", expect.any(Response));
    expect(deleteCache).toHaveBeenCalledWith("nibloft-api");
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(stored.get(userKey)).toBe("alice");
    expect(stored.has(queueKey)).toBe(false);
    expect(changes()).toHaveLength(1);
  });
});

describe("recovering a held destination through the browser outbox", () => {
  it("keeps only the revoked row's settings and cells held through reload, another account, and sign-out", async () => {
    const rowPath = "/databases/db/rows/row";
    const draft = { values: { name: "Private pending cell" } };
    const title = { title: "Private pending title" };
    const row: DatabaseRow = {
      id: "row",
      title: "Server cell",
      values: { name: "Server cell" },
      pageType: "document",
      icon: null,
      cover: null,
      coverPosition: 0,
      createdAt: "",
      updatedAt: "",
      createdBy: null,
    };
    const otherRow = { ...row, id: "other" };
    const database = { id: "db", properties: [], rows: [row, otherRow] } as unknown as DatabaseData;
    const page = { id: "row", title: "Server title", icon: null } as PageDetail;
    stored.delete(queueKey);
    let offline = await import("../src/lib/offline");
    await offline.claimOfflineData("alice");
    vi.stubGlobal("navigator", { onLine: false });
    await offline.sendOrQueue(rowPath, draft);
    await offline.sendOrQueue("/pages/row", title);
    await offline.sendOrQueue("/databases/db/rows/other", { values: { name: "Still editable" } });
    expect(offline.withQueuedRow("db", row).values).toEqual(draft.values);
    expect(offline.withQueuedPages([page])[0]?.title).toBe(title.title);

    vi.stubGlobal("navigator", { onLine: true });
    vi.mocked(api)
      .mockRejectedValueOnce(new ApiError(404, "not_found", "Not found"))
      .mockResolvedValueOnce(null);
    await offline.flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenLastCalledWith("/databases/db/rows/other", { method: "PATCH", body: { values: { name: "Still editable" } } });
    expect(offline.withQueuedRow("db", row)).toBe(row);
    expect(offline.withQueuedChanges(database).rows).toEqual([otherRow]);
    expect(offline.withQueuedPage(page)).toBe(page);
    expect(offline.withQueuedPages([page])[0]).toBe(page);
    expect(offline.useOfflineQueue()).toMatchObject({ pending: 0, locked: 2, refused: [] });
    await expect(offline.sendOrQueue(rowPath, draft)).rejects.toMatchObject({ status: 403 });
    await offline.flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();

    await offline.clearOfflineData({ pendingSignOut: true });
    vi.resetModules();
    offline = await import("../src/lib/offline");
    await offline.claimOfflineData("bob");
    expect(offline.withQueuedRow("db", row)).toBe(row);
    expect(offline.useOfflineQueue()).toMatchObject({ pending: 0, locked: 0 });
    await offline.flush(true);
    await offline.claimOfflineData("alice");
    expect(offline.withQueuedRow("db", row)).toBe(row);
    expect(offline.useOfflineQueue()).toMatchObject({ pending: 0, locked: 2 });

    const grant = { kind: "row", parentId: "db" };
    vi.mocked(apiWithSource).mockResolvedValueOnce({ ...liveAlice, fromOffline: true });
    await offline.flush(true);
    expect(fetch).not.toHaveBeenCalled();
    vi.mocked(fetch).mockImplementation(async () => pageAccess("row", grant, true));
    await offline.flush(true);
    vi.mocked(fetch).mockImplementation(async () => pageAccess("row", { ...grant, role: "viewer" }));
    await offline.flush(true);
    vi.mocked(fetch).mockImplementation(async () => pageAccess("row", { ...grant, locked: true }));
    await offline.flush(true);
    vi.mocked(fetch).mockImplementation(async () => pageAccess("row", { ...grant, parentId: "moved" }));
    await offline.flush(true);
    expect(api).toHaveBeenCalledTimes(2);
    expect(changes()).toHaveLength(2);

    vi.mocked(fetch).mockImplementation(async () => pageAccess("row", grant));
    await offline.flush(true);
    expect(api).toHaveBeenNthCalledWith(3, rowPath, { method: "PATCH", body: draft });
    expect(api).toHaveBeenNthCalledWith(4, "/pages/row", { method: "PATCH", body: title });
    expect(changes()).toHaveLength(0);
    expect(offline.useOfflineQueue().locked).toBe(0);
  });

  it("holds the rest of the queue if the session expires partway through replay", async () => {
    stored.set(
      queueKey,
      JSON.stringify([
        { path: "/pages/one", method: "PATCH", body: { title: "Already saved" } },
        { path: "/pages/two", method: "PATCH", body: { title: "Keep two" } },
        { path: "/pages/three", method: "PATCH", body: { title: "Keep three" } },
      ]),
    );
    const offline = await import("../src/lib/offline");
    await offline.claimOfflineData("alice");
    vi.mocked(api)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new ApiError(401, "unauthorized", "Expired"));
    await offline.flush();
    expect(offline.isOfflineDataPaused()).toBe(true);
    expect(changes()).toMatchObject([{ path: "/pages/two" }, { path: "/pages/three" }]);
    expect(await offline.claimOfflineData("alice", () => true, true)).toBeNull();
    await offline.claimOfflineData("alice");
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }))
      .mockResolvedValueOnce(pageAccess("three"));
    await offline.flush(true);
    expect(api).toHaveBeenCalledTimes(3);
    expect(api).toHaveBeenLastCalledWith("/pages/three", { method: "PATCH", body: { title: "Keep three" } });
    expect(changes()).toMatchObject([{ path: "/pages/two" }]);
    expect(offline.useOfflineQueue()).toMatchObject({ pending: 0, locked: 1 });
  });

  it("blocks stale refusal actions after live access is lost and treats network failures as temporary", async () => {
    const offline = await import("../src/lib/offline");
    await offline.claimOfflineData("alice");
    const page = { id: "one", title: "Server title" } as PageDetail;
    vi.mocked(api).mockRejectedValueOnce(new ApiError(0, "offline", "Offline"));
    await offline.flush();
    expect(offline.withQueuedPage(page).title).toBe("Offline edit");
    vi.mocked(api).mockRejectedValueOnce(new ApiError(403, "api_off", "Feature off"));
    await offline.flush();
    const refusal = offline.useOfflineQueue().refused[0]!;
    expect(refusal.code).toBe("api_off");
    offline.observeQueuedPageAccess("one")();
    offline.resolveQueuedRefusal(refusal, true);
    offline.resolveQueuedRefusal(refusal, false);
    await offline.flush();
    expect(offline.withQueuedPage(page)).toBe(page);
    expect(offline.useOfflineQueue()).toMatchObject({ locked: 1, refused: [] });
    expect(changes()).toHaveLength(1);
    expect(api).toHaveBeenCalledTimes(2);
  });
});
