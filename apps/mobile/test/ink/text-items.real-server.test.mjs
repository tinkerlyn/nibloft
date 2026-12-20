// Text items on Notebook sheets and Whiteboards, from the iPad's gesture to the real server and back. Every gesture is
// one queued operation, shown at once, kept through a relaunch and sent once; a refusal lands in Changes not sent with
// the person's text kept, and nothing is retried forever.
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it as test, vi } from "vitest";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { addRefusedTextAsCopy } from "../../src/ink/objects/copy";
import { discardRefusedText, mergeRefusedInk, readRefusedTexts } from "../../src/ink/objects/refusals";
import { readRefusedInk } from "../../src/ink/sync/refused";
import { TextHistory } from "../../src/ink/objects/history";
import { nativeTexts, refusedTextMutations, TextRefused, textMutations } from "../../src/ink/objects/text";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceInkSync, SurfaceUnavailable, strokeItems } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { replaceCatalog } from "../../src/sync/catalog";
import { ReplicaManager } from "../../src/storage/manager";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const it = (name, fn) => test(name, fn, 60_000);

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const strokeData = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
const stroke = (dx = 0) => ({ id: randomUUID(), payload: { data: strokeData, transform: [1, 0, 0, 1, 100 + dx, 200] } });

async function fixture() {
  const { startConnectionServers } = await import("../connection/real-server.mjs");
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let offline = false;
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => {
        tokens.set(key, structuredClone(value));
      },
      remove: async (key) => {
        tokens.delete(key);
      },
    },
    transport: async (request) => {
      if (offline && request.url.includes("/api/mobile/v1/")) throw new ConnectionError("offline", { delivery: "unsent" });
      return local.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "ink-text" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const root = await makeTestTempDir("nibloft-ink-text-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  manager.registerUnsentWork(pendingSurfaceInk);
  manager.registerUnsentWork(pendingFileInk);
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  let replica = await manager.open(replicaIdentity);
  cleanup.push(() => replica.close());
  const db = instance.app.db;
  const transports = inkTransports(client, identity, async () => mobileGeneration(db));
  const ok = (response, status = 200) => {
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;
  const granted = new Map();
  return {
    browser,
    db,
    instance,
    transports,
    ok,
    get replica() {
      return replica;
    },
    grant(id, pageType) {
      granted.set(id, pageType);
      return replaceCatalog(
        replica,
        "session",
        { incarnation: mobileGeneration(db), seq: "1", frameCount: granted.size + 1, proof: "x".repeat(43) },
        [
          { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
          ...[...granted].map(([pageId, type]) => ({ ...page(pageId, workspaceId), pageType: type })),
        ],
        Date.now(),
      );
    },
    async page(pageType) {
      const pageId = ok(await browser.post("/api/pages", { workspaceId, pageType, title: pageType === "notebook" ? "Lecture" : "Board" })).page.id;
      await this.grant(pageId, pageType);
      const sync = new SurfaceInkSync(replica, pageId, transports.surfaces);
      await sync.sync();
      const scope = sync.scopes()[0];
      expect(scope.kind).toBe(pageType === "notebook" ? "sheet" : "board");
      return { pageId, sync, scope, scopeId: scope.id };
    },
    setOffline(value) {
      offline = value;
    },
    async relaunch() {
      await replica.close();
      replica = await manager.open(replicaIdentity);
      cleanup.push(() => replica.close());
      return replica;
    },
  };
}

/** What the browser reads on a scope. */
async function web(f, pageId, scopeId) {
  return f.ok(await f.browser.get(`/api/pages/${pageId}/surface/scopes/${scopeId}/items`)).items;
}

/** One browser operation on the page's current head, as WhiteboardSurface sends it. */
async function browserOp(f, pageId, ...mutations) {
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  const [result] = f.ok(
    await f.browser.post(`/api/pages/${pageId}/surface/ops`, {
      operations: [{ opId: randomUUID(), ...manifest.epoch, baseSeq: manifest.seq, mutations }],
    }),
  ).results;
  expect(result.outcome, JSON.stringify(result)).toBe("applied");
  return result;
}

/** A text gesture through the same path as the Text tool. */
const gesture = (sync, scopeId, intent) => sync.commitObjects(scopeId, (view) => textMutations(view, scopeId, intent));
const item = (sync, id) => sync.getSnapshot().items.find((entry) => entry.id === id);
const payload = (x, y, text, extra = {}) => ({ x, y, text, size: 24, color: "default", ...extra });

/** Record every surface request with its results. */
function recordOps(f) {
  const requests = [];
  const real = f.transports.surfaces.ops;
  vi.spyOn(f.transports.surfaces, "ops").mockImplementation(async (pageId, operations, beforeSend) => {
    const entry = { operations };
    requests.push(entry);
    entry.results = await real(pageId, operations, beforeSend);
    return entry.results;
  });
  return requests;
}

for (const pageType of ["notebook", "whiteboard"])
  for (const online of [true, false])
    it(`creates, edits, moves, restyles, reorders and deletes a text on a ${pageType === "notebook" ? "sheet" : "board"} ${online ? "online" : "offline, through a relaunch"}`, async () => {
      const f = await fixture();
      let { pageId, sync, scopeId } = await f.page(pageType);
      // A board has an arbitrary camera: texts may sit at negative coordinates.
      const [x, y] = pageType === "notebook" ? [120, 300] : [-1500.25, -800.5];
      const id = randomUUID();
      const other = randomUUID();
      if (!online) f.setOffline(true);
      const created = await gesture(sync, scopeId, { type: "create", id, payload: payload(x, y, "Hello  world") });
      expect(created.mutations).toHaveLength(1);
      await gesture(sync, scopeId, { type: "create", id: other, payload: payload(x, y + 100, "Other") });
      // Shown at once, before any request.
      expect(nativeTexts(sync.getSnapshot().items, scopeId, false, sync.queuedTargets()).map(({ id, text, pending }) => [id, text, pending])).toEqual([
        [id, "Hello  world", true],
        [other, "Other", true],
      ]);
      if (online) await sync.sync();
      let rev = online ? 1 : 1;
      await gesture(sync, scopeId, { type: "text", id, rev, initial: "Hello  world", text: "Hello\nthere", copyId: randomUUID() });
      rev = item(sync, id).rev;
      await gesture(sync, scopeId, { type: "transform", id, m: [1, 0, 0, 1, 10.123, -20] });
      await gesture(sync, scopeId, { type: "transform", id, m: [2, 0, 0, 2, -x, -y], scale: 2 });
      await gesture(sync, scopeId, { type: "width", id, x: x * 2 + 1, width: 333.333 });
      await gesture(sync, scopeId, { type: "style", id, color: "blue" });
      await gesture(sync, scopeId, { type: "order", id: other, where: "back" });
      await gesture(sync, scopeId, { type: "delete", id: other });
      const local = item(sync, id).payload;
      if (!online) {
        // Each gesture is one queued operation, kept through a force quit.
        expect(sync.getSnapshot().pending).toBe(9);
        await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
        sync = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
        await sync.load();
        expect(sync.getSnapshot().pending).toBe(9);
        expect(item(sync, id).payload).toEqual(local);
        f.setOffline(false);
      }
      const requests = recordOps(f);
      await sync.sync();
      expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
      // Sent once: every operation ID appears in one result, none replayed.
      const results = requests.flatMap(({ results }) => results);
      expect(new Set(results.map((r) => r.opId)).size).toBe(results.length);
      const server = await web(f, pageId, scopeId);
      expect(server.map((entry) => entry.id)).toEqual([id]);
      // The browser reads the same geometry the iPad shows (WhiteboardSurface's transformPatch and side handles).
      expect(server[0].payload).toEqual(local);
      expect(server[0].payload).toMatchObject({ text: "Hello\nthere", size: 48, color: "blue", width: 333.33 });
      expect(server[0].rev).toBe(online ? 6 : 6);
      // Deleted last: gone everywhere.
      await gesture(sync, scopeId, { type: "delete", id });
      await sync.sync();
      expect(await web(f, pageId, scopeId)).toEqual([]);
      expect(nativeTexts(sync.getSnapshot().items, scopeId, false, new Set())).toEqual([]);
    });

it("shows a browser-made text in place, keeps the browser's unknown fields and items, and changes only what the iPad changed", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const textId = randomUUID();
  const stickyId = randomUUID();
  await browserOp(
    f,
    pageId,
    { op: "create", item: { id: textId, scopeId, type: "text", order: "a0", payload: { ...payload(-40, 12.5, "From the browser"), color: "red", width: 220, align: "center", future: { kept: true } } } },
    { op: "create", item: { id: stickyId, scopeId, type: "sticky", order: "a1", payload: { rect: [0, 0, 200, 200], text: "Sticky", color: "yellow" } } },
  );
  await sync.sync();
  const [shown] = nativeTexts(sync.getSnapshot().items, scopeId, true, new Set());
  expect(shown).toMatchObject({ id: textId, x: -40, y: 12.5, text: "From the browser", size: 24, width: 220, align: "center", rev: 1 });
  expect(shown.color).toMatch(/^#[0-9a-f]{8}$/);
  // The sticky note is kept in the view (not drawn yet) and cannot be edited as a text.
  expect(item(sync, stickyId)).toMatchObject({ type: "sticky" });
  for (const intent of [
    { type: "style", id: stickyId, color: "blue" },
    { type: "transform", id: stickyId, m: [1, 0, 0, 1, 5, 5] },
  ])
    await expect(gesture(sync, scopeId, intent)).rejects.toMatchObject({ reason: "unknown_type" });
  await gesture(sync, scopeId, { type: "transform", id: textId, m: [1, 0, 0, 1, 5, 5] });
  await gesture(sync, scopeId, { type: "order", id: textId, where: "front" });
  await sync.sync();
  const server = await web(f, pageId, scopeId);
  expect(server.find((entry) => entry.id === stickyId).payload).toEqual({ rect: [0, 0, 200, 200], text: "Sticky", color: "yellow" });
  const text = server.find((entry) => entry.id === textId);
  expect(text.payload).toEqual({ ...payload(-35, 17.5, "From the browser"), color: "red", width: 220, align: "center", future: { kept: true } });
  expect(server.map((entry) => entry.id)).toEqual([stickyId, textId]);
});

for (const kind of ["create", "edit", "delete"])
  it(`applies a text ${kind} exactly once when the app is killed between send and acknowledgement`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("notebook");
    const id = randomUUID();
    if (kind !== "create") {
      await gesture(sync, scopeId, { type: "create", id, payload: payload(10, 20, "Before") });
      await sync.sync();
    }
    const intent =
      kind === "create"
        ? { type: "create", id, payload: payload(10, 20, "Before") }
        : kind === "edit"
          ? { type: "text", id, rev: 1, initial: "Before", text: "After", copyId: randomUUID() }
          : { type: "delete", id };
    await gesture(sync, scopeId, intent);
    // The server applies the request; the process dies before the reply is journalled.
    const real = f.transports.surfaces.ops;
    const delivered = [];
    vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async (pid, operations, beforeSend) => {
      await real(pid, operations, beforeSend);
      delivered.push(...operations);
      throw new Error("killed");
    });
    await expect(sync.sync()).rejects.toThrow("killed");
    vi.restoreAllMocks();
    expect(delivered).toHaveLength(1);

    const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
    await reopened.load();
    expect(reopened.getSnapshot().pending).toBe(1);
    const requests = recordOps(f);
    await reopened.sync();
    // The same operation, with the same ID and frozen base, answered from the server's receipt.
    expect(requests[0].operations[0]).toEqual(delivered[0]);
    expect(requests[0].results[0]).toMatchObject({ opId: delivered[0].opId, outcome: "applied", replayed: true });
    expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    const server = await web(f, pageId, scopeId);
    if (kind === "delete") expect(server).toEqual([]);
    else expect(server.map((entry) => [entry.id, entry.rev, entry.payload.text])).toEqual([[id, kind === "edit" ? 2 : 1, kind === "edit" ? "After" : "Before"]]);
  });

for (const web_ of ["edits", "deletes"])
  it(`keeps the iPad's offline edit when the browser ${web_} the same text first: Changes not sent, Add as a copy, Discard`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("notebook");
    const id = randomUUID();
    await gesture(sync, scopeId, { type: "create", id, payload: payload(100, 100, "Shared") });
    await sync.sync();
    f.setOffline(true);
    await gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "Shared", text: "Mine, typed offline", copyId: randomUUID() });
    // A later stroke does not rely on the text: it must still arrive.
    const later = stroke();
    await sync.commit(scopeId, [{ items: [later] }]);
    if (web_ === "edits") await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { text: "Theirs" } });
    else await browserOp(f, pageId, { op: "delete", id, baseRev: 1 });
    f.setOffline(false);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
    expect((await web(f, pageId, scopeId)).filter((entry) => entry.type === "stroke").map((entry) => entry.id)).toEqual([later.id]);
    // The server's version is shown, and the typed text is listed, not lost.
    expect(item(sync, id)?.payload.text).toBe(web_ === "edits" ? "Theirs" : undefined);
    const [refusal, ...rest] = await readRefusedTexts(f.replica);
    expect(rest).toEqual([]);
    expect(refusal).toMatchObject({ pageId, itemId: id, action: "edit", text: "Mine, typed offline", reason: web_ === "edits" ? "rev_mismatch" : "item_deleted" });
    if (web_ === "edits") expect(refusal.scopeId).toBe(scopeId);
    // Deleted in the browser: its stored place went with it, but the engine still remembers where it last stood.
    else expect(refusal.payload).toBeUndefined();
    // Add as a copy: a new text beside theirs (or where it was), then the refusal goes and the count is read again.
    expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(true);
    expect(await readRefusedTexts(f.replica)).toEqual([]);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    const texts = (await web(f, pageId, scopeId)).filter((entry) => entry.type === "text").map((entry) => [entry.payload.text, entry.payload.x, entry.payload.y]);
    expect(texts).toEqual(web_ === "edits" ? [["Theirs", 100, 100], ["Mine, typed offline", 124, 124]] : [["Mine, typed offline", 124, 124]]);
    if (web_ === "deletes") return;

    // Online, the same race is caught when the edit ends: the browser's copy rule (+24, +24, with a notice).
    const base = item(sync, id) ? id : (await web(f, pageId, scopeId)).find((entry) => entry.type === "text").id;
    const start = item(sync, base);
    await browserOp(f, pageId, { op: "update", id: base, baseRev: start.rev, payload: { text: "Browser again" } });
    await sync.sync();
    const copyId = randomUUID();
    const raced = await gesture(sync, scopeId, { type: "text", id: base, rev: start.rev, initial: start.payload.text, text: "iPad again", copyId });
    expect(raced.notice).toBe("whiteboard.textConflict");
    await sync.sync();
    expect((await web(f, pageId, scopeId)).find((entry) => entry.id === copyId).payload).toMatchObject({ text: "iPad again", x: start.payload.x + 24, y: start.payload.y + 24 });
    expect((await web(f, pageId, scopeId)).find((entry) => entry.id === base).payload.text).toBe("Browser again");
  });

it("lists a text queued on a sheet the browser deleted, cannot copy it there, and Discard clears it", async () => {
  const f = await fixture();
  const { pageId, sync } = await f.page("notebook");
  const second = randomUUID();
  await browserOp(f, pageId, { op: "addScope", scope: { id: second, kind: "sheet", order: "a5", height: 1414.2, paper: { kind: "ruled" } } });
  await sync.sync();
  expect(sync.scopes().map((scope) => scope.id)).toContain(second);
  f.setOffline(true);
  const id = randomUUID();
  await gesture(sync, second, { type: "create", id, payload: payload(50, 60, "On the second sheet") });
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  const scope = manifest.scopes.find((entry) => entry.id === second);
  await browserOp(f, pageId, { op: "deleteScope", id: second, baseRev: scope.rev, baseItemSeq: scope.itemSeq });
  f.setOffline(false);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  const [refusal] = await readRefusedTexts(f.replica);
  expect(refusal).toMatchObject({ itemId: id, action: "create", text: "On the second sheet", reason: "scope_deleted" });
  expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(false);
  expect(await readRefusedTexts(f.replica)).toHaveLength(1);
  await discardRefusedText(f.replica, refusal);
  // The discard's change key makes the open page count its refused work again.
  await vi.waitFor(() => expect(sync.getSnapshot().failed).toBe(0));
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  // A new text on the deleted sheet is refused before it is queued.
  await expect(gesture(sync, second, { type: "create", id: randomUUID(), payload: payload(1, 1, "x") })).rejects.toBeInstanceOf(SurfaceUnavailable);
  expect(sync.getSnapshot().pending).toBe(0);
});

it("refuses an over-limit text before queueing it, with the limit named, and queues nothing", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  const tooLong = await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "a".repeat(10_001)) }).catch((error) => error);
  expect(tooLong).toBeInstanceOf(TextRefused);
  expect(tooLong.reason).toBe("too_long");
  expect(tooLong.key).toBe("ink.textTooLong");
  // 10,000 scalars of four UTF-8 bytes each pass the scalar limit but not the 32 KiB payload limit.
  const tooLarge = await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "😀".repeat(10_000)) }).catch((error) => error);
  expect(tooLarge.reason).toBe("too_large");
  expect(sync.getSnapshot().pending).toBe(0);
  // The largest the server takes goes through.
  await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "a".repeat(10_000)) });
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web(f, pageId, scopeId))[0].payload.text).toHaveLength(10_000);
  // An edit past the limit is refused the same way, and the text as it was stays.
  await expect(gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "a".repeat(10_000), text: "b".repeat(10_001), copyId: randomUUID() })).rejects.toBeInstanceOf(TextRefused);
  expect(sync.getSnapshot().pending).toBe(0);
});

it("sets texts queued before the page's epoch changed (trashed and restored) aside and lists them, with the typed text kept to copy by hand", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("notebook");
  const kept = randomUUID();
  await gesture(sync, scopeId, { type: "create", id: kept, payload: payload(5, 5, "Kept") });
  await sync.sync();
  f.setOffline(true);
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "create", id, payload: payload(10, 10, "Queued before the restore") });
  await gesture(sync, scopeId, { type: "style", id: kept, size: 56 });
  // Trashing and restoring a page raises its generation (docs/SURFACE_SYNC.md, surface_page_reach_changed).
  f.ok(await f.browser.delete(`/api/pages/${pageId}`));
  f.ok(await f.browser.post(`/api/pages/${pageId}/restore`, {}));
  f.setOffline(false);
  // The open page learns that its ink was replaced and asks to be reopened (../sync/surface.ts, unchanged here).
  await expect(sync.sync()).rejects.toThrow("Ink is unavailable");
  const reopened = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await reopened.sync();
  // Nothing queued before the restore is sent against the new epoch: both are set aside, not lost, not retried.
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.id, entry.payload.size])).toEqual([[kept, 24]]);
  const listed = await readRefusedTexts(f.replica);
  expect(listed.map(({ itemId, action, text, reason }) => [itemId, action, text, reason])).toEqual([
    [id, "create", "Queued before the restore", "set_aside"],
    [kept, "style", "Kept", "set_aside"],
  ]);
  // Changes not sent shows the page as one group quoting the typed text; Add as a copy is offered only where someone
  // changed or deleted the text first, so here it adds nothing.
  expect(await addRefusedTextAsCopy(f.replica, reopened, listed[0])).toBe(false);
  for (const refusal of listed) await discardRefusedText(f.replica, refusal);
  await vi.waitFor(() => expect(reopened.getSnapshot().failed).toBe(0));
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.payload.text, entry.payload.size])).toEqual([["Kept", 24]]);
});

it("still sends an older stroke-only queue, and texts queued after it, in order", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  f.setOffline(true);
  const strokes = [stroke(), stroke(10)];
  for (const entry of strokes) await sync.commit(scopeId, [{ items: [entry] }]);
  // An app update between: the strokes were queued by the build before texts existed.
  let reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await reopened.load();
  const id = randomUUID();
  await gesture(reopened, scopeId, { type: "create", id, payload: payload(-10, -10, "After the update") });
  const last = stroke(20);
  await reopened.commit(scopeId, [{ items: [last] }]);
  f.setOffline(false);
  reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const server = await web(f, pageId, scopeId);
  expect(server.map((entry) => entry.id)).toEqual([...strokes.map((entry) => entry.id), id, last.id]);
  expect(strokeItems(reopened.getSnapshot().items, scopeId)).toHaveLength(3);
});

it("undoes and redoes text gestures as new revision-checked operations, and drops an undo the browser overtook", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const history = new TextHistory();
  const id = randomUUID();
  history.record(await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Undo me") }));
  await sync.sync();
  history.record(await gesture(sync, scopeId, { type: "style", id, color: "green" }));
  await history.undo(sync, scopeId);
  expect(item(sync, id).payload.color).toBe("default");
  await history.redo(sync, scopeId);
  expect(item(sync, id).payload.color).toBe("green");
  history.record(await gesture(sync, scopeId, { type: "delete", id }));
  await history.undo(sync, scopeId);
  const restored = nativeTexts(sync.getSnapshot().items, scopeId, false, new Set());
  expect(restored.map(({ text }) => text)).toEqual(["Undo me"]);
  // A fresh ID: the deleted ID is never reused.
  expect(restored[0].id).not.toBe(id);
  await sync.sync();
  // The browser changes the restored text; redoing the delete would remove their change, so it is dropped.
  await browserOp(f, pageId, { op: "update", id: restored[0].id, baseRev: 1, payload: { text: "Theirs" } });
  await sync.sync();
  await expect(history.redo(sync, scopeId)).rejects.toMatchObject({ key: "whiteboard.undoDropped" });
  expect(sync.getSnapshot().pending).toBe(0);
  expect((await web(f, pageId, scopeId)).map((entry) => entry.payload.text)).toEqual(["Theirs"]);
});

it("undoes several text gestures in a row back to before the text was made, and redoes them all, as the browser does", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const history = new TextHistory();
  const id = randomUUID();
  history.record(await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Walk back") }));
  history.record(await gesture(sync, scopeId, { type: "transform", id, m: [1, 0, 0, 1, 10, 20] }));
  history.record(await gesture(sync, scopeId, { type: "transform", id, m: [2, 0, 0, 2, 0, 0], scale: 2 }));
  history.record(await gesture(sync, scopeId, { type: "width", id, x: 20, width: 150 }));
  history.record(await gesture(sync, scopeId, { type: "style", id, color: "red" }));
  history.record(await gesture(sync, scopeId, { type: "delete", id }));
  const states = [];
  for (let step = 0; step < 6; step++) {
    await history.undo(sync, scopeId);
    const shown = sync.getSnapshot().items.find((entry) => entry.type === "text")?.payload;
    states.push(shown ? [shown.x, shown.y, shown.size, shown.width ?? null, shown.color] : null);
  }
  expect(states).toEqual([
    [20, 40, 48, 150, "red"],
    [20, 40, 48, 150, "default"],
    [20, 40, 48, null, "default"],
    [10, 20, 24, null, "default"],
    [0, 0, 24, null, "default"],
    null,
  ]);
  expect(history.canUndo).toBe(false);
  for (let step = 0; step < 6; step++) await history.redo(sync, scopeId);
  expect(nativeTexts(sync.getSnapshot().items, scopeId, false, new Set())).toEqual([]);
  for (let step = 0; step < 2; step++) await history.undo(sync, scopeId);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web(f, pageId, scopeId)).map(({ payload }) => [payload.text, payload.width ?? null, payload.color])).toEqual([["Walk back", 150, "default"]]);
});

/**
 * Make the server ask for a rebase: queued operations are frozen by a first send that never arrives, then the page's
 * low-water mark is raised past their base (as a receipt purge does). `purge` also drops the page's receipts.
 */
async function freezeQueue(f, sync) {
  const spy = vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async () => {
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  spy.mockRestore();
}
function raiseLowWater(f, pageId, { purge = false } = {}) {
  const db = f.db.$client;
  const { seq, pk } = db.prepare("SELECT seq, pk FROM surface_heads WHERE page_id = ?").get(pageId);
  if (purge) db.prepare("DELETE FROM surface_receipts WHERE head = ?").run(pk);
  db.prepare("UPDATE surface_heads SET low_water = ? WHERE page_id = ?").run(seq, pageId);
}

for (const what of ["text", "delete", "move", "style"])
  it(`does not overwrite the browser's edit with a queued ${what} on a rebase: refused, listed, later strokes still go`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("whiteboard");
    const id = randomUUID();
    await gesture(sync, scopeId, { type: "create", id, payload: payload(100, 100, "Shared") });
    await sync.sync();
    f.setOffline(true);
    const intent =
      what === "text"
        ? { type: "text", id, rev: 1, initial: "Shared", text: "Mine (iPad)", copyId: randomUUID() }
        : what === "delete"
          ? { type: "delete", id }
          : what === "move"
            ? { type: "transform", id, m: [1, 0, 0, 1, 50, 0] }
            : { type: "style", id, color: "red" };
    await gesture(sync, scopeId, intent);
    const later = stroke();
    await sync.commit(scopeId, [{ items: [later] }]);
    f.setOffline(false);
    await freezeQueue(f, sync);
    await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { text: "Theirs (browser)", color: "blue" } });
    raiseLowWater(f, pageId);
    const requests = recordOps(f);
    await sync.sync();
    expect(requests[0].results[0]).toMatchObject({ outcome: "rejected", error: "rebase_required" });
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
    const server = await web(f, pageId, scopeId);
    expect(server.find((entry) => entry.id === id)).toMatchObject({ rev: 2, payload: payload(100, 100, "Theirs (browser)", { color: "blue" }) });
    expect(server.some((entry) => entry.id === later.id)).toBe(true);
    const [refusal, ...rest] = await readRefusedTexts(f.replica);
    expect(rest).toEqual([]);
    const action = { text: "edit", delete: "delete", move: "move", style: "style" }[what];
    expect(refusal).toMatchObject({ itemId: id, action, reason: "rebase_conflict", text: what === "text" ? "Mine (iPad)" : "Theirs (browser)" });
    if (what === "text") {
      // Kept like a rev_mismatch: Add as a copy puts the typed text beside theirs.
      expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(true);
      await sync.sync();
      expect((await web(f, pageId, scopeId)).filter((entry) => entry.type === "text").map((entry) => entry.payload.text)).toEqual(["Theirs (browser)", "Mine (iPad)"]);
    }
  });

it("keeps chained text gestures through a rebase when nobody else changed the text, and fails what relies on a refused one", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const mine = randomUUID();
  const theirs = randomUUID();
  await gesture(sync, scopeId, { type: "create", id: mine, payload: payload(0, 0, "Mine") });
  await gesture(sync, scopeId, { type: "create", id: theirs, payload: payload(0, 100, "Theirs") });
  await sync.sync();
  f.setOffline(true);
  // Edit then move of one text (the move is made against the edit's revision), and the same on the other.
  await gesture(sync, scopeId, { type: "text", id: mine, rev: 1, initial: "Mine", text: "Mine, edited", copyId: randomUUID() });
  await gesture(sync, scopeId, { type: "transform", id: mine, m: [1, 0, 0, 1, 10, 10] });
  await gesture(sync, scopeId, { type: "text", id: theirs, rev: 1, initial: "Theirs", text: "Overwritten?", copyId: randomUUID() });
  await gesture(sync, scopeId, { type: "transform", id: theirs, m: [1, 0, 0, 1, 10, 10] });
  f.setOffline(false);
  await freezeQueue(f, sync);
  await browserOp(f, pageId, { op: "update", id: theirs, baseRev: 1, payload: { text: "Browser" } });
  raiseLowWater(f, pageId);
  await sync.sync();
  const server = await web(f, pageId, scopeId);
  expect(server.find((entry) => entry.id === mine)).toMatchObject({ rev: 3, payload: payload(10, 10, "Mine, edited") });
  expect(server.find((entry) => entry.id === theirs)).toMatchObject({ rev: 2, payload: payload(0, 100, "Browser") });
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  const rows = await f.replica.readSnapshot(function* (tx) {
    return yield* tx.all("SELECT error FROM surface_ink_ops WHERE state = 'failed' ORDER BY sequence");
  });
  expect(rows.map((row) => row.error)).toEqual(["rebase_conflict", "dependency_failed"]);
  const [refusal] = await readRefusedTexts(f.replica);
  expect(refusal).toMatchObject({ itemId: theirs, action: "edit", text: "Overwritten?", reason: "rebase_conflict" });
  expect(refusal.sequences).toHaveLength(2);
});

for (const kind of ["edit", "delete"])
  it(`treats a text ${kind} the server applied, whose reply and receipt were both lost, as done on a rebase`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("whiteboard");
    const id = randomUUID();
    await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Before") });
    await sync.sync();
    await gesture(sync, scopeId, kind === "edit" ? { type: "text", id, rev: 1, initial: "Before", text: "After", copyId: randomUUID() } : { type: "delete", id });
    const real = f.transports.surfaces.ops;
    vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async (pid, operations, beforeSend) => {
      await real(pid, operations, beforeSend);
      throw new Error("lost");
    });
    await expect(sync.sync()).rejects.toThrow("lost");
    vi.restoreAllMocks();
    raiseLowWater(f, pageId, { purge: true });
    const requests = recordOps(f);
    await sync.sync();
    expect(requests[0].results[0]).toMatchObject({ outcome: "rejected", error: "rebase_required" });
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect(await readRefusedTexts(f.replica)).toEqual([]);
    const server = await web(f, pageId, scopeId);
    if (kind === "delete") expect(server).toEqual([]);
    else expect(server.map((entry) => [entry.rev, entry.payload.text])).toEqual([[2, "After"]]);
  });

it("still rebases a queued stroke erase onto the server's current revision, as before", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const target = stroke();
  await sync.commit(scopeId, [{ items: [target] }]);
  await sync.sync();
  f.setOffline(true);
  const piece = stroke(5);
  await sync.commit(scopeId, [{ replace: target.id, items: [piece] }]);
  f.setOffline(false);
  await freezeQueue(f, sync);
  // The browser moves the stroke meanwhile: a stroke erase still applies at the new revision (unchanged behaviour).
  await browserOp(f, pageId, { op: "update", id: target.id, baseRev: 1, payload: { transform: [1, 0, 0, 1, 3, 3] } });
  raiseLowWater(f, pageId);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web(f, pageId, scopeId)).map((entry) => entry.id)).toEqual([piece.id]);
});

it("stacks a new text above a browser item whose order key the generator did not make", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const theirs = randomUUID();
  await browserOp(f, pageId, { op: "create", item: { id: theirs, scopeId, type: "text", order: "z", payload: payload(0, 0, "Top (browser)") } });
  await sync.sync();
  const mine = randomUUID();
  await gesture(sync, scopeId, { type: "create", id: mine, payload: payload(0, 0, "Mine") });
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.id, entry.order])).toEqual([
    [theirs, "z"],
    [mine, "zV"],
  ]);
});

it("adds an edit of a text the browser deleted back as a copy after a relaunch: on a Whiteboard at the origin, on a Notebook nowhere", async () => {
  for (const pageType of ["whiteboard", "notebook"]) {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page(pageType);
    const id = randomUUID();
    await gesture(sync, scopeId, { type: "create", id, payload: payload(300, 300, "Shared") });
    await sync.sync();
    f.setOffline(true);
    await gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "Shared", text: "Typed offline", copyId: randomUUID() });
    await browserOp(f, pageId, { op: "delete", id, baseRev: 1 });
    f.setOffline(false);
    await sync.sync();
    // A new process: nothing remembers where the deleted text stood.
    const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
    await reopened.sync();
    const [refusal] = await readRefusedTexts(f.replica);
    expect(refusal).toMatchObject({ action: "edit", text: "Typed offline", reason: "item_deleted" });
    if (pageType === "whiteboard") {
      expect(await addRefusedTextAsCopy(f.replica, reopened, refusal)).toBe(true);
      await reopened.sync();
      expect((await web(f, pageId, scopeId)).map((entry) => [entry.payload.text, entry.payload.x, entry.payload.y])).toEqual([["Typed offline", 0, 0]]);
    } else {
      // Which sheet it was on is not known any more: it stays listed with the text to copy by hand.
      expect(await addRefusedTextAsCopy(f.replica, reopened, refusal)).toBe(false);
      expect(await readRefusedTexts(f.replica)).toHaveLength(1);
    }
  }
});

it("keeps a text refused before queueing in Changes not sent until the editor shows it again", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Short") });
  await sync.sync();
  const tooLong = "x".repeat(10_001);
  const intent = { type: "text", id, rev: 1, initial: "Short", text: tooLong, copyId: randomUUID() };
  await expect(gesture(sync, scopeId, intent)).rejects.toMatchObject({ reason: "too_long" });
  // The view could not take it back (it left the screen): the typed text is kept, never sent.
  const sequence = await sync.keepRefused(refusedTextMutations(intent, scopeId), "too_long");
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  const [refusal] = await readRefusedTexts(f.replica);
  expect(refusal).toMatchObject({ itemId: id, action: "edit", text: tooLong, reason: "too_long" });
  await sync.sync();
  expect((await web(f, pageId, scopeId))[0].payload.text).toBe("Short");
  // The editor took it back after all: the entry goes.
  await sync.dropRefused(sequence);
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  expect(sync.getSnapshot().failed).toBe(0);
  // A refused new text is kept as made; an emptied edit has nothing to keep.
  expect(refusedTextMutations({ type: "create", id, payload: payload(1, 2, "New") }, scopeId)).toEqual([
    { op: "create", item: { id, scopeId, type: "text", order: "a0", payload: payload(1, 2, "New") } },
  ]);
  expect(refusedTextMutations({ ...intent, text: "  " }, scopeId)).toBeUndefined();
});

/** Changes not sent for ink as the shell lists and counts it: one entry per text, sheet change or page set aside. */
async function notSent(f) {
  const ink = await f.replica.readSnapshot(readRefusedInk);
  return mergeRefusedInk(ink, await readRefusedTexts(f.replica));
}

it("journals a text edit under way when the board turns out to be saved by a newer version, sends nothing, and sends it once the server speaks this version again", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Before") });
  await sync.sync();
  f.db.$client.prepare("UPDATE surface_heads SET schema_version = 2 WHERE page_id = ?").run(pageId);
  await expect(sync.sync()).rejects.toMatchObject({ reason: "unsupported" });
  expect(sync.getSnapshot()).toMatchObject({ unsupported: true, editable: false, pending: 0 });
  const ops = vi.spyOn(f.transports.surfaces, "ops");
  // `editable` is false, so the Text tool starts no new edit; one under way when the 409 arrived does not throw.
  const done = await gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "Before", text: "Typed meanwhile", copyId: randomUUID() });
  expect(done.opId).toEqual(expect.any(String));
  expect(sync.getSnapshot()).toMatchObject({ pending: 1, failed: 0 });
  expect(item(sync, id).payload.text).toBe("Typed meanwhile");
  await expect(sync.sync()).rejects.toMatchObject({ reason: "unsupported" });
  expect(ops).not.toHaveBeenCalled();
  expect((await web(f, pageId, scopeId))[0].payload.text).toBe("Before");
  expect(await notSent(f)).toEqual([]);
  f.db.$client.prepare("UPDATE surface_heads SET schema_version = 1 WHERE page_id = ?").run(pageId);
  vi.restoreAllMocks();
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ unsupported: false, editable: true, pending: 0, failed: 0 });
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.rev, entry.payload.text])).toEqual([[2, "Typed meanwhile"]]);
});

it("rebases sheet operations and text gestures queued together on a notebook: each keeps its own rule, and Changes not sent lists one entry each", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId: first } = await f.page("notebook");
  const shared = randomUUID();
  await gesture(sync, first, { type: "create", id: shared, payload: payload(10, 10, "Shared") });
  await sync.sync();
  f.setOffline(true);
  const second = await sync.addSheet();
  const onSecond = randomUUID();
  await gesture(sync, second, { type: "create", id: onSecond, payload: payload(20, 20, "On the new sheet") });
  await sync.setPaper(first, "grid");
  await gesture(sync, first, { type: "text", id: shared, rev: 1, initial: "Shared", text: "Mine (iPad)", copyId: randomUUID() });
  await gesture(sync, first, { type: "transform", id: shared, m: [1, 0, 0, 1, 5, 5] });
  const later = stroke();
  await sync.commit(first, [{ items: [later] }]);
  expect(sync.getSnapshot().pending).toBe(6);
  f.setOffline(false);
  await freezeQueue(f, sync);
  // The browser changes the first sheet's paper and the shared text meanwhile.
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  const scope = manifest.scopes.find((entry) => entry.id === first);
  await browserOp(f, pageId, { op: "updateScope", id: first, baseRev: scope.rev, paper: { kind: "dotted" } });
  await browserOp(f, pageId, { op: "update", id: shared, baseRev: 1, payload: { text: "Theirs (browser)" } });
  raiseLowWater(f, pageId);
  const requests = recordOps(f);
  await sync.sync();
  expect(requests[0].results[0]).toMatchObject({ outcome: "rejected", error: "rebase_required" });
  // The paper change (53's sheet rule), the text edit and the move that relies on it are not sent; the rest is.
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 3 });
  const after = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  expect(after.scopes.find((entry) => entry.id === first).paper).toMatchObject({ kind: "dotted" });
  expect(after.scopes.some((entry) => entry.id === second && entry.deletedAt === null)).toBe(true);
  expect((await web(f, pageId, second)).map((entry) => entry.payload.text)).toEqual(["On the new sheet"]);
  const onFirst = await web(f, pageId, first);
  expect(onFirst.find((entry) => entry.id === shared)).toMatchObject({ rev: 2, payload: payload(10, 10, "Theirs (browser)") });
  expect(onFirst.some((entry) => entry.id === later.id)).toBe(true);
  const listed = await notSent(f);
  expect(listed.map((entry) => ("kind" in entry ? ["text", entry.action, entry.text, entry.reason, entry.sequences.length] : [entry.ops, entry.error]))).toEqual([
    [["updateScope"], "rebase_conflict"],
    ["text", "edit", "Mine (iPad)", "rebase_conflict", 2],
  ]);
});

it("rebases text gestures queued with strokes on a board, where sheet operations are refused, and lists the refused text once", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const shared = randomUUID();
  await gesture(sync, scopeId, { type: "create", id: shared, payload: payload(0, 0, "Shared") });
  await sync.sync();
  await expect(sync.addSheet()).rejects.toThrow();
  f.setOffline(true);
  const made = randomUUID();
  await gesture(sync, scopeId, { type: "create", id: made, payload: payload(0, 100, "Made offline") });
  await gesture(sync, scopeId, { type: "style", id: shared, color: "red" });
  await gesture(sync, scopeId, { type: "delete", id: shared });
  const later = stroke();
  await sync.commit(scopeId, [{ items: [later] }]);
  expect(sync.getSnapshot().pending).toBe(4);
  f.setOffline(false);
  await freezeQueue(f, sync);
  await browserOp(f, pageId, { op: "update", id: shared, baseRev: 1, payload: { text: "Theirs (browser)" } });
  raiseLowWater(f, pageId);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  const server = await web(f, pageId, scopeId);
  expect(server.map((entry) => entry.id).sort()).toEqual([shared, made, later.id].sort());
  expect(server.find((entry) => entry.id === shared)).toMatchObject({ rev: 2, payload: payload(0, 0, "Theirs (browser)") });
  const listed = await notSent(f);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ kind: "text", itemId: shared, action: "style", reason: "rebase_conflict", text: "Theirs (browser)" });
  expect(listed[0].sequences).toHaveLength(2);
});

it("never lets an undo overwrite the browser's newer change after an earlier queued undo was refused", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const history = new TextHistory();
  const id = randomUUID();
  const run = async (intent) => history.record(await gesture(sync, scopeId, intent));
  await run({ type: "create", id, payload: payload(0, 0, "T") });
  await run({ type: "style", id, color: "red" });
  await run({ type: "style", id, size: 36 });
  await sync.sync();
  // Offline, the size is undone (queued against rev 3); the browser meanwhile sets blue: the server is at rev 4.
  f.setOffline(true);
  await history.undo(sync, scopeId);
  await browserOp(f, pageId, { op: "update", id, baseRev: 3, payload: { color: "blue" } });
  f.setOffline(false);
  await sync.sync();
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  // Undoing the red now finds rev 4, the number it expected, but not the red it set: dropped, the browser's blue stays.
  await expect(history.undo(sync, scopeId)).rejects.toMatchObject({ key: "whiteboard.undoDropped" });
  await sync.sync();
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.rev, entry.payload.color, entry.payload.size])).toEqual([[4, "blue", 36]]);
});

it("does not let a queued text change through a rebase when an earlier one counted as done only because the browser's change contained it", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Shared") });
  await sync.sync();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "style", id, color: "red" });
  await gesture(sync, scopeId, { type: "text", id, rev: 2, initial: "Shared", text: "Mine (iPad)", copyId: randomUUID() });
  f.setOffline(false);
  await freezeQueue(f, sync);
  // One browser change holds the iPad's colour and a new text: the server's rev 2 is not the iPad's rev 2.
  await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { color: "red", text: "Theirs (browser)" } });
  raiseLowWater(f, pageId);
  const requests = recordOps(f);
  await sync.sync();
  await sync.sync();
  expect(requests[0].results[0]).toMatchObject({ outcome: "rejected", error: "rebase_required" });
  expect(requests.slice(1).flatMap((r) => r.results.filter((x) => x.outcome === "applied"))).toEqual([]);
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.rev, entry.payload.text, entry.payload.color])).toEqual([[2, "Theirs (browser)", "red"]]);
  const listed = await readRefusedTexts(f.replica);
  expect(listed.map((r) => [r.action, r.text, r.reason])).toEqual([["edit", "Mine (iPad)", "rebase_conflict"]]);
});

for (const browserEdited of [false, true])
  it(`treats a text create the server applied, whose reply and receipt were lost, as ${browserEdited ? "a conflict once the browser changed it" : "done, and sends the edit queued after it"}`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("whiteboard");
    const id = randomUUID();
    await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Made") });
    await gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "Made", text: "Made, then edited", copyId: randomUUID() });
    const real = f.transports.surfaces.ops;
    vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async (pid, operations, beforeSend) => {
      await real(pid, operations.slice(0, 1), beforeSend);
      throw new Error("lost");
    });
    await expect(sync.sync()).rejects.toThrow("lost");
    vi.restoreAllMocks();
    if (browserEdited) await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { text: "Theirs (browser)" } });
    raiseLowWater(f, pageId, { purge: true });
    const requests = recordOps(f);
    await sync.sync();
    await sync.sync();
    expect(requests[0].results[0]).toMatchObject({ outcome: "rejected", error: "rebase_required" });
    const server = (await web(f, pageId, scopeId)).map((entry) => [entry.rev, entry.payload.text]);
    if (!browserEdited) {
      expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
      expect(server).toEqual([[2, "Made, then edited"]]);
      expect(await readRefusedTexts(f.replica)).toEqual([]);
    } else {
      expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
      expect(server).toEqual([[2, "Theirs (browser)"]]);
      const listed = await readRefusedTexts(f.replica);
      expect(listed.map((r) => [r.action, r.reason, r.sequences.length])).toEqual([["create", "rebase_conflict", 2]]);
    }
  });

it("adds a refused text as a copy once, even when the app is ended between adding the copy and clearing the entry", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "create", id, payload: payload(0, 0, "Shared") });
  await sync.sync();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "text", id, rev: 1, initial: "Shared", text: "Mine", copyId: randomUUID() });
  await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { text: "Theirs" } });
  f.setOffline(false);
  await sync.sync();
  const [refusal] = await readRefusedTexts(f.replica);
  expect(refusal).toMatchObject({ action: "edit", text: "Mine", reason: "rev_mismatch" });
  // Ended once the copy is journalled: the discard's write never happens.
  const replica = f.replica;
  const write = replica.write.bind(replica);
  const commitObjects = sync.commitObjects.bind(sync);
  let journalled = false;
  vi.spyOn(sync, "commitObjects").mockImplementation(async (...args) => {
    const result = await commitObjects(...args);
    journalled = true;
    return result;
  });
  vi.spyOn(replica, "write").mockImplementation(async (...args) => {
    if (journalled) throw new Error("ended");
    return write(...args);
  });
  await expect(addRefusedTextAsCopy(replica, sync, refusal)).rejects.toThrow("ended");
  vi.restoreAllMocks();
  const still = await readRefusedTexts(f.replica);
  expect(still).toHaveLength(1);
  // Pressed again: the copy is already there, so only the entry goes.
  expect(await addRefusedTextAsCopy(f.replica, sync, still[0])).toBe(true);
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  await sync.sync();
  expect((await web(f, pageId, scopeId)).map((entry) => entry.payload.text).sort()).toEqual(["Mine", "Theirs"]);
});
