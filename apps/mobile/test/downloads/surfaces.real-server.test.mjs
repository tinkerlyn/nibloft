import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { DownloadQueue } from "../../src/downloads/queue";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { downloadWire } from "../../src/downloads/wire";
import { SurfaceInkSync, strokeItems } from "../../src/ink/sync/surface";
import { nodeFiles } from "../storage/node-driver";
import { fixture, ok } from "../sync/cell-edit-fixture.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));
const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const sample = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const data = sample.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;

it("pins never-opened surfaces individually and across a space and cold-opens every live scope offline", async () => {
  const f = await fixture(cleanup);
  const credentials = await f.connect();
  const { client, identity } = credentials;
  const { browser } = f;
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = await browser.personalWorkspace();
  async function create(pageType, many = false) {
    const { page } = ok(await browser.post("/api/pages", { workspaceId, pageType, title: pageType }));
    const path = `/api/pages/${page.id}/surface`;
    const head = () => browser.get(path).then(ok);
    const apply = async (mutations) => {
      const { epoch, seq } = await head();
      const { results } = ok(await browser.post(path + "/ops", { operations: [{ opId: randomUUID(), ...epoch, baseSeq: seq, mutations }] }));
      expect(results[0]).toMatchObject({ outcome: "applied" });
    };
    const [scope] = (await head()).scopes;
    const sheet = (order) => ({ op: "addScope", scope: { id: randomUUID(), kind: "sheet", order, height: 1300, paper: { kind: "grid", spacing: 22 } } });
    const first = sheet("a1"),
      blank = sheet("a2");
    const stroke = (scopeId, order) => ({ op: "create", item: { id: randomUUID(), scopeId, type: "stroke", order, payload: { data } } });
    const top = stroke(scope.id, "a1"),
      bottom = stroke(scope.id, "a0");
    const book = pageType === "notebook";
    const extra = stroke(first.scope.id, "a0");
    const mutations = [top, bottom];
    if (book) mutations.push(first, blank, extra);
    if (many)
      for (let i = 0; i < 999; i++)
        mutations.push({
          op: "create",
          item: { id: randomUUID(), scopeId: scope.id, order: "a2", type: "text", payload: { x: i, y: 0, text: String(i), size: 14, color: "default" } },
        });
    await apply(mutations);
    return { id: page.id, head, scope, first, blank, top, bottom, extra, many, book, apply, sheet };
  }
  const pages = [await create("notebook"), await create("whiteboard"), await create("notebook"), await create("whiteboard", true)];
  const { replica, engine } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  let now = Date.now();
  const requests = [];
  let onContinuation;
  const pin = client.pinAccount.bind(client);
  vi.spyOn(client, "pinAccount").mockImplementation(async (id) => {
    const account = await pin(id);
    return {
      ...account,
      request: async (path, opts) => {
        if (path.includes("/surfaces/")) requests.push({ path, method: opts.method ?? "GET" });
        if (path.includes("?next=") && onContinuation) {
          const change = onContinuation;
          onContinuation = undefined;
          await change();
        }
        return account.request(path, opts);
      },
    };
  });
  const files = nodeFiles(replica.accountDirectory);
  const queue = new DownloadQueue(replica, {
    wire: downloadWire(client, identity, surfaceDownloaders(replica, client, identity)),
    now: () => now,
    freeBytes: async () => 8 * 1024 ** 3,
    network: () => "online",
    account: () => true,
    randomId: files.randomId,
    digest: files.digest,
  });
  const stop = async () => {
    queue.stop();
    await queue.settled();
  };
  cleanup.push(stop);
  queue.wake();
  await queue.settled();
  expect(requests).toEqual([]);
  for (const { id } of pages.slice(0, 2)) {
    await queue.pin({ kind: "page", id }, true);
    await queue.settled();
    expect(queue.getStatuses().get(id)).toBe("ready");
  }
  for (const { id } of pages.slice(2)) expect(requests.some((r) => r.path.includes(id))).toBe(false);
  await queue.pin({ kind: "space", id: workspaceId }, true);
  await queue.settled();
  const initial = pages.map(({ id }) => queue.getSnapshot().pages.get(id)?.readiness);
  // Move an item already seen on page one to the end of the read.
  // The old complete projection survives until a stable pass can replace it.
  const board = pages[3];
  onContinuation = () => board.apply([{ op: "update", id: board.top.item.id, baseRev: 1, order: "Zz" }]);
  now += 300001;
  queue.wake();
  await queue.settled();
  expect(onContinuation).toBeUndefined();
  expect(queue.getStatuses().get(board.id)).toBe("incomplete");
  expect(await replica.read("SELECT ord,rev FROM surface_ink_items WHERE id=?", [board.top.item.id])).toEqual([{ ord: "a1", rev: 1 }]);
  const book = pages[0];
  const fresh = book.sheet("Zz");
  const old = (await book.head()).scopes.find((s) => s.id === book.first.scope.id);
  const transform = [1, 0, 0, 1, 44, 55];
  await book.apply([
    { op: "update", id: book.bottom.item.id, baseRev: 1, payload: { transform } },
    { op: "delete", id: book.top.item.id, baseRev: 1 },
    { op: "deleteScope", id: old.id, baseRev: old.rev, baseItemSeq: old.itemSeq },
    { op: "updateScope", id: book.blank.scope.id, baseRev: 1, order: "Zy", paper: { kind: "dotted" } },
    fresh,
  ]);
  now += 300001;
  queue.wake();
  await queue.settled();
  expect(queue.getStatuses().get(board.id)).toBe("ready");
  const expected = await Promise.all(pages.map((p) => p.head()));
  await stop();
  await replica.close();
  f.instance.setOffline(true);
  const cold = await f.open(credentials);
  const offline = vi.fn(() => {
    throw new Error("offline");
  });
  for (const [i, p] of pages.entries()) {
    const reader = new SurfaceInkSync(cold.replica, p.id, { manifest: offline, items: offline, ops: offline });
    await reader.load();
    const { scopes, items, pending, failed } = reader.getSnapshot();
    expect.soft(scopes.map((s) => s.id)).toEqual(expected[i].scopes.filter((s) => !s.deletedAt).map((s) => s.id));
    expect
      .soft(strokeItems(items, p.scope.id))
      .toEqual(
        i === 0
          ? [{ id: p.bottom.item.id, payload: { data, transform } }]
          : (p.many ? [p.top, p.bottom] : [p.bottom, p.top]).map(({ item }) => ({ id: item.id, payload: { data } })),
      );
    expect.soft(items).toHaveLength(p.many ? 1001 : i === 0 ? 1 : p.book ? 3 : 2);
    expect([pending, failed]).toEqual([0, 0]);
    if (p.book) {
      expect
        .soft(scopes.find((s) => s.id === p.blank.scope.id))
        .toMatchObject({ paper: { kind: i === 0 ? "dotted" : "grid", spacing: 22 }, height: 1300, itemCount: 0 });
      expect.soft(strokeItems(items, p.first.scope.id)).toEqual(i === 0 ? [] : [{ id: p.extra.item.id, payload: { data } }]);
    }
    const cursors = await cold.replica.read("SELECT scope_id,cursor FROM surface_ink_cursors WHERE page_id=? ORDER BY scope_id", [p.id]);
    expect.soft(cursors).toEqual(
      scopes
        .map((s) => s.id)
        .sort()
        .map((scope_id) => ({ scope_id, cursor: expected[i].seq })),
    );
  }
  expect(initial).toEqual(pages.map(() => ({ status: "ready" })));
  expect(requests.some((r) => r.path.includes("?next="))).toBe(true);
  expect(requests.every((r) => r.method === "GET")).toBe(true);
  expect(offline).not.toHaveBeenCalled();
}, 90000);

it("rechecks eligibility on a real ConnectionClient GET retry after a loopback 503", async () => {
  const f = await fixture(cleanup);
  const credentials = await f.connect();
  const { client, identity } = credentials;
  ok(await f.browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = await f.browser.personalWorkspace();
  const { page } = ok(await f.browser.post("/api/pages", { workspaceId, pageType: "whiteboard", title: "Retry" }));
  const { replica, engine } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const [catalog] = await replica.read("SELECT watermark FROM sync_catalog");
  const generation = JSON.parse(catalog.watermark).incarnation;
  const server = f.instance.app.server;
  const emit = server.emit.bind(server);
  let attempts = 0;
  const spy = vi.spyOn(server, "emit").mockImplementation((event, ...args) => {
    const [req, res] = args;
    if (event === "request" && req.url.endsWith("/surfaces/" + page.id + "/manifest")) {
      attempts++;
      req.resume();
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "busy" }));
      return true;
    }
    return emit(event, ...args);
  });
  const beforeSend = vi.fn(() => {
    if (attempts) throw new Error("no longer selected");
  });
  try {
    const adapter = surfaceDownloaders(replica, client, identity).find((a) => a.kind === "whiteboard");
    await expect(adapter.fetch({ pageId: page.id, generation, signal: new AbortController().signal, beforeSend })).rejects.toThrow("no longer selected");
    expect(attempts).toBe(1);
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(await replica.read("SELECT * FROM surface_ink_heads")).toEqual([]);
  } finally {
    spy.mockRestore();
  }
}, 90000);
