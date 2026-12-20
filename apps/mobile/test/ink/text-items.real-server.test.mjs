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
import { canCopyRefusedText, describeTextRefusal, discardRefusedText, mergeRefusedInk, readRefusedTexts } from "../../src/ink/objects/refusals";
import { forgetSeen } from "../../src/ink/objects/seen";
import { readRefusedInk } from "../../src/ink/sync/refused";
import { TextHistory } from "../../src/ink/objects/history";
import { nativeTexts, refusedTextMutations, TextRefused, textMutations } from "../../src/ink/objects/text";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceInkSync, SurfaceUnavailable, strokeItems } from "../../src/ink/sync/surface";
import { compareByOrder } from "../../src/reuse/surface";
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
  const [shown, note] = nativeTexts(sync.getSnapshot().items, scopeId, true, new Set());
  expect(shown).toMatchObject({ id: textId, kind: "text", x: -40, y: 12.5, text: "From the browser", size: 24, width: 220, align: "center", rev: 1 });
  expect(shown.color).toMatch(/^#[0-9a-f]{8}$/);
  // The note is drawn as a note, its words inside the padding (0.6 × the default size 20).
  expect(note).toMatchObject({ id: stickyId, kind: "sticky", rect: [0, 0, 200, 200], x: 12, y: 12, width: 176, text: "Sticky", size: 20 });
  // A text gesture on the note is refused (a note has no width handle); a move is not.
  await expect(gesture(sync, scopeId, { type: "width", id: stickyId, x: 0, width: 100 })).rejects.toMatchObject({ reason: "invalid" });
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

// ---- Sticky notes and shapes: the same engine, queue, rebase rule, undo and Changes not sent as texts.

const noteStyle = { color: "yellow", size: 20 };
const shapeStyle = (kind, extra = {}) => ({ kind, color: "default", width: 3, fill: null, ...extra });

it("makes, edits, moves, resizes, restyles, reorders, duplicates and deletes notes and shapes offline, sends each once after a relaunch, and the browser reads what the iPad shows", async () => {
  const f = await fixture();
  const { pageId, scopeId } = await f.page("whiteboard");
  let sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await sync.load();
  const noteId = randomUUID();
  const rectId = randomUUID();
  const arrowId = randomUUID();
  const copyId = randomUUID();
  f.setOffline(true);
  // A note placed with a tap opens for typing; its words make it grow to fit, as in the browser.
  const placed = await gesture(sync, scopeId, { type: "place", id: noteId, kind: "sticky", start: [0, 0], end: [0, 0], moved: false, style: noteStyle });
  expect(placed).toMatchObject({ edit: true, selected: noteId });
  await gesture(sync, scopeId, { type: "text", kind: "sticky", id: noteId, rev: 1, initial: "", text: "Remember\nthe exam", copyId: randomUUID(), grow: 260 });
  await gesture(sync, scopeId, { type: "style", id: noteId, color: "#60a5fa66", size: 28 });
  await gesture(sync, scopeId, { type: "transform", id: noteId, m: [1, 0, 0, 1, 40, -10] });
  // A rectangle drawn with a drag, an arrow placed with a tap and its end dragged.
  await gesture(sync, scopeId, { type: "place", id: rectId, kind: "shape", start: [100, 100], end: [300.004, 180], moved: true, style: shapeStyle("rect", { fill: "yellow" }) });
  await gesture(sync, scopeId, { type: "style", id: rectId, width: 10, color: "red" });
  await gesture(sync, scopeId, { type: "transform", id: rectId, m: [2, 0, 0, 1, -100, 0] });
  await gesture(sync, scopeId, { type: "order", id: rectId, where: "back" });
  await gesture(sync, scopeId, { type: "place", id: arrowId, kind: "shape", start: [0, 300], end: [0, 300], moved: false, style: shapeStyle("arrow") });
  await gesture(sync, scopeId, { type: "end", id: arrowId, end: "to", point: [80, 380] });
  await gesture(sync, scopeId, { type: "duplicate", id: rectId, newId: copyId });
  await gesture(sync, scopeId, { type: "delete", id: copyId });
  const local = Object.fromEntries([noteId, rectId, arrowId].map((id) => [id, item(sync, id)]));
  expect(local[noteId].payload).toEqual({ rect: [-70, -120, 220, 260], text: "Remember\nthe exam", color: "#60a5fa66", size: 28 });
  expect(local[rectId].payload).toEqual({ shape: "rect", rect: [100, 100, 400, 80], stroke: { color: "red", width: 10 }, fill: "yellow" });
  expect(local[arrowId].payload).toEqual({ shape: "arrow", from: [0, 300], to: [80, 380], stroke: { color: "default", width: 3 } });
  // One queued operation per gesture, kept through a force quit.
  expect(sync.getSnapshot().pending).toBe(12);
  sync = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await sync.load();
  expect(sync.getSnapshot().pending).toBe(12);
  f.setOffline(false);
  const requests = recordOps(f);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const results = requests.flatMap(({ results }) => results);
  expect(new Set(results.map((r) => r.opId)).size).toBe(results.length);
  const server = await web(f, pageId, scopeId);
  // Drawing order: the rectangle sent to the back, then the note, then the arrow; the duplicate is gone.
  expect([...server].sort(compareByOrder).map((entry) => entry.id)).toEqual([rectId, noteId, arrowId]);
  for (const entry of server) expect(entry.payload, entry.type).toEqual(local[entry.id].payload);
  expect(nativeTexts(sync.getSnapshot().items, scopeId, false, new Set()).map((s) => s.kind)).toEqual(["shape", "sticky", "shape"]);
});

it("keeps the browser's unknown fields of notes and shapes, nested ones included, and changes only what the iPad changed", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const noteId = randomUUID();
  const shapeId = randomUUID();
  await browserOp(
    f,
    pageId,
    { op: "create", item: { id: noteId, scopeId, type: "sticky", order: "a0", payload: { rect: [0, 0, 200, 200], text: "Sticky", color: "yellow", future: { kept: true } } } },
    { op: "create", item: { id: shapeId, scopeId, type: "shape", order: "a1", payload: { shape: "ellipse", rect: [0, 0, 50, 50], stroke: { color: "blue", width: 3, dash: [2, 2] }, later: 1 } } },
  );
  await sync.sync();
  await gesture(sync, scopeId, { type: "style", id: shapeId, width: 6, fill: "#a1a1aa4d" });
  await gesture(sync, scopeId, { type: "text", kind: "sticky", id: noteId, rev: 1, initial: "Sticky", text: "Sticky, edited", copyId: randomUUID() });
  await sync.sync();
  const server = await web(f, pageId, scopeId);
  expect(server.find((entry) => entry.id === noteId).payload).toEqual({ rect: [0, 0, 200, 200], text: "Sticky, edited", color: "yellow", future: { kept: true } });
  expect(server.find((entry) => entry.id === shapeId).payload).toEqual({ shape: "ellipse", rect: [0, 0, 50, 50], stroke: { color: "blue", width: 6, dash: [2, 2] }, fill: "#a1a1aa4d", later: 1 });
});

it("undoes and redoes note and shape gestures, and drops an undo once the browser changed the same field", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const history = new TextHistory();
  const run = async (intent) => {
    const done = await gesture(sync, scopeId, intent);
    history.record(done);
    return done;
  };
  const shapeId = randomUUID();
  const noteId = randomUUID();
  await run({ type: "place", id: shapeId, kind: "shape", start: [0, 0], end: [100, 100], moved: true, style: shapeStyle("ellipse") });
  await run({ type: "style", id: shapeId, width: 10 });
  await run({ type: "place", id: noteId, kind: "sticky", start: [300, 300], end: [300, 300], moved: false, style: noteStyle });
  await run({ type: "delete", id: noteId });
  await sync.sync();
  // Undo the delete: the note comes back under a fresh ID with its payload; undo the place: it goes again.
  await history.undo(sync, scopeId);
  await sync.sync();
  const back = (await web(f, pageId, scopeId)).filter((entry) => entry.type === "sticky");
  expect(back.map((entry) => entry.payload)).toEqual([{ rect: [190, 190, 220, 220], text: "", color: "yellow" }]);
  await history.undo(sync, scopeId);
  await sync.sync();
  expect((await web(f, pageId, scopeId)).filter((entry) => entry.type === "sticky")).toEqual([]);
  // Undo the width: the nested stroke field only.
  await history.undo(sync, scopeId);
  await sync.sync();
  expect((await web(f, pageId, scopeId)).find((entry) => entry.id === shapeId).payload.stroke).toEqual({ color: "default", width: 3 });
  await history.redo(sync, scopeId);
  await sync.sync();
  expect((await web(f, pageId, scopeId)).find((entry) => entry.id === shapeId).payload.stroke).toEqual({ color: "default", width: 10 });
  // The browser changes the width: the undo of the redo no longer applies.
  const current = (await web(f, pageId, scopeId)).find((entry) => entry.id === shapeId);
  await browserOp(f, pageId, { op: "update", id: shapeId, baseRev: current.rev, payload: { stroke: { width: 1.5 } } });
  await sync.sync();
  await expect(history.undo(sync, scopeId)).rejects.toMatchObject({ key: "whiteboard.undoDropped" });
  expect((await web(f, pageId, scopeId)).find((entry) => entry.id === shapeId).payload.stroke).toEqual({ color: "default", width: 1.5 });
});

it("keeps the words typed into a note the browser changed first: one entry naming the note, Add as a copy puts them beside theirs", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "place", id, kind: "sticky", start: [0, 0], end: [0, 0], moved: false, style: noteStyle });
  await sync.sync();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "text", kind: "sticky", id, rev: 1, initial: "", text: "Mine", copyId: randomUUID() });
  await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { text: "Theirs" } });
  f.setOffline(false);
  await sync.sync();
  const refusals = await readRefusedTexts(f.replica);
  expect(refusals).toHaveLength(1);
  const [refusal] = refusals;
  expect(refusal).toMatchObject({ itemId: id, type: "sticky", action: "edit", reason: "rev_mismatch" });
  expect(describeTextRefusal(refusal, "Board", (key) => key)).toMatchObject({ title: "whiteboard.sticky · ink.textEdited", copy: true, message: "ink.objectRefusedChangedCopy" });
  expect(mergeRefusedInk(await f.replica.readSnapshot(readRefusedInk), refusals)).toHaveLength(1);
  expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(true);
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  await sync.sync();
  const server = await web(f, pageId, scopeId);
  expect(server.find((entry) => entry.id === id).payload).toMatchObject({ text: "Theirs" });
  // Beside theirs, 24 to the right and down, with the person's words.
  expect(server.find((entry) => entry.id !== id).payload).toEqual({ rect: [-86, -86, 220, 220], text: "Mine", color: "yellow" });
});

it("offers only Discard for a move or restyle of a shape the browser changed first: a copy would duplicate their shape", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "place", id, kind: "shape", start: [0, 0], end: [100, 50], moved: true, style: shapeStyle("rect") });
  await sync.sync();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "style", id, color: "red", fill: "yellow" });
  await gesture(sync, scopeId, { type: "transform", id, m: [1, 0, 0, 1, 10, 10] });
  await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { stroke: { width: 10 } } });
  f.setOffline(false);
  await sync.sync();
  const refusals = await readRefusedTexts(f.replica);
  expect(refusals).toHaveLength(1);
  const [refusal] = refusals;
  expect(refusal).toMatchObject({ itemId: id, type: "shape", action: "style", reason: "rev_mismatch" });
  expect(canCopyRefusedText(refusal)).toBe(false);
  // One entry claiming both refused operations, naming the shape, saying someone changed it first.
  expect(mergeRefusedInk(await f.replica.readSnapshot(readRefusedInk), refusals)).toHaveLength(1);
  expect(describeTextRefusal(refusal, "Board", (key) => key)).toMatchObject({
    title: "whiteboard.shape · ink.objectRestyled",
    copy: false,
    message: "ink.objectRefusedChanged",
    discardMessage: "ink.objectDiscardChange",
  });
  expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(false);
  await discardRefusedText(f.replica, refusal);
  expect(await readRefusedTexts(f.replica)).toEqual([]);
  await sync.sync();
  // Only theirs, unchanged by the iPad.
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.id, entry.payload])).toEqual([[id, { shape: "rect", rect: [0, 0, 100, 50], stroke: { color: "default", width: 10 } }]]);
});

it("offers a refused new shape as a copy: the shape the person made, as their later changes left it", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "place", id, kind: "shape", start: [0, 0], end: [100, 50], moved: true, style: shapeStyle("ellipse") });
  await gesture(sync, scopeId, { type: "style", id, color: "red" });
  // The browser made an item with the same ID first: the create is refused, and the restyle that relied on it.
  await browserOp(f, pageId, { op: "create", item: { id, scopeId, type: "text", order: "a0", payload: payload(500, 500, "Theirs") } });
  f.setOffline(false);
  await sync.sync();
  const refusals = await readRefusedTexts(f.replica);
  expect(refusals).toHaveLength(1);
  const [refusal] = refusals;
  expect(refusal).toMatchObject({ type: "shape", action: "create", reason: "item_exists" });
  expect(describeTextRefusal(refusal, "Board", (key) => key)).toMatchObject({ title: "whiteboard.ellipse · ink.textMade", copy: true });
  expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(true);
  await sync.sync();
  // Beside where the person made it (the item under that ID is someone else's text).
  const copy = (await web(f, pageId, scopeId)).find((entry) => entry.id !== id);
  expect(copy).toMatchObject({ type: "shape", payload: { shape: "ellipse", rect: [24, 24, 100, 50], stroke: { color: "red", width: 3 } } });
});

for (const kind of ["sticky", "text"])
  it(`keeps the words typed into a ${kind === "sticky" ? "note" : "text"} the browser deleted: listed by its kind, copied where and as it was; after a relaunch listed as an item`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("whiteboard");
    const id = randomUUID();
    if (kind === "sticky")
      await gesture(sync, scopeId, { type: "place", id, kind, start: [100, 100], end: [100, 100], moved: false, style: { color: "#60a5fa66", size: 28 } });
    else await gesture(sync, scopeId, { type: "create", id, payload: payload(100, 100, "Old", { size: 32, color: "blue" }) });
    await sync.sync();
    f.setOffline(true);
    // A bare { text } patch: a note's edit that did not grow it looks like a text's.
    await gesture(sync, scopeId, { type: "text", kind, id, rev: 1, initial: kind === "sticky" ? "" : "Old", text: "Mine", copyId: randomUUID() });
    await browserOp(f, pageId, { op: "delete", id, baseRev: 1 });
    f.setOffline(false);
    await sync.sync();
    const [refusal] = await readRefusedTexts(f.replica);
    expect(refusal).toMatchObject({ type: kind, action: "edit", reason: "item_deleted", text: "Mine" });
    expect(describeTextRefusal(refusal, "Board", (key) => key).title).toBe(`${kind === "sticky" ? "whiteboard.sticky" : "whiteboard.text"} · ink.textEdited`);

    // After a relaunch nothing is known of the item: listed neutrally, the words still there to read and copy.
    forgetSeen();
    const [relaunched] = await readRefusedTexts(f.replica);
    expect(relaunched).toMatchObject({ type: "unknown", text: "Mine" });
    expect(describeTextRefusal(relaunched, "Board", (key) => key)).toMatchObject({ title: "ink.objectItem · ink.textEdited", quote: "“Mine”", copy: true });

    // With what this process saw of it, the copy is the same kind, where and as it was, 24 to the right and down.
    expect(await addRefusedTextAsCopy(f.replica, sync, refusal)).toBe(true);
    await sync.sync();
    const [copy] = await web(f, pageId, scopeId);
    expect(copy).toMatchObject(
      kind === "sticky"
        ? { type: "sticky", payload: { rect: [14, 14, 220, 220], text: "Mine", color: "#60a5fa66", size: 28 } }
        : { type: "text", payload: { x: 124, y: 124, text: "Mine", size: 32, color: "blue" } },
    );
  });

it("copies an item gone here whose kind nothing remembers as a text at the board's origin, as before notes", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const id = randomUUID();
  await gesture(sync, scopeId, { type: "place", id, kind: "sticky", start: [100, 100], end: [100, 100], moved: false, style: noteStyle });
  await sync.sync();
  f.setOffline(true);
  await gesture(sync, scopeId, { type: "text", kind: "sticky", id, rev: 1, initial: "", text: "Mine", copyId: randomUUID() });
  await browserOp(f, pageId, { op: "delete", id, baseRev: 1 });
  f.setOffline(false);
  await sync.sync();
  // A relaunch: a fresh engine and no memory of the note.
  forgetSeen();
  await f.relaunch();
  const fresh = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await fresh.sync();
  const [refusal] = await readRefusedTexts(f.replica);
  expect(refusal).toMatchObject({ type: "unknown", text: "Mine" });
  expect(await addRefusedTextAsCopy(f.replica, fresh, refusal)).toBe(true);
  await fresh.sync();
  expect((await web(f, pageId, scopeId)).map((entry) => [entry.type, entry.payload])).toEqual([["text", { x: 0, y: 0, size: 24, color: "default", text: "Mine" }]]);
});

it("keeps an item kind or shape a newer version adds untouched: shown as a placeholder, never changed, never sent", async () => {
  const f = await fixture();
  const { pageId, sync, scopeId } = await f.page("whiteboard");
  const frame = { id: randomUUID(), scopeId, type: "frame", order: "Zz", rev: 3, payload: { rect: [10, 10, 300, 200], title: "Later" }, bounds: [10, 10, 310, 210] };
  const star = { id: randomUUID(), scopeId, type: "shape", order: "Zzz", rev: 1, payload: { shape: "star", rect: [0, 0, 20, 20], stroke: { color: "red", width: 2 } }, bounds: [0, 0, 20, 20] };
  // A newer server sends what this iPad does not know (this repository's server refuses to store such items).
  const real = f.transports.surfaces.items;
  vi.spyOn(f.transports.surfaces, "items").mockImplementation(async (...args) => {
    const page = await real(...args);
    return page.items.some((entry) => entry.id === frame.id) ? page : { ...page, items: [...page.items, frame, star] };
  });
  // Something changes on the board, so the iPad reads it (and the newer items with it).
  await browserOp(f, pageId, { op: "create", item: { id: randomUUID(), scopeId, type: "text", order: "a0", payload: payload(0, 0, "Browser") } });
  await sync.sync();
  const shown = nativeTexts(sync.getSnapshot().items, scopeId, false, new Set());
  expect(shown.filter((s) => s.kind === "other").map((s) => [s.id, s.bounds])).toEqual([
    [frame.id, [10, 10, 310, 210]],
    [star.id, [0, 0, 20, 20]],
  ]);
  const requests = recordOps(f);
  for (const target of [frame, star])
    for (const intent of [
      { type: "transform", id: target.id, m: [1, 0, 0, 1, 5, 5] },
      { type: "style", id: target.id, color: "blue" },
      { type: "delete", id: target.id },
      { type: "duplicate", id: target.id, newId: randomUUID() },
    ])
      await expect(gesture(sync, scopeId, intent), `${target.type} ${intent.type}`).rejects.toMatchObject({ reason: "unknown_type" });
  // A new note stacks above them and is the only thing sent; theirs stay exactly as they came.
  const noteId = randomUUID();
  await gesture(sync, scopeId, { type: "place", id: noteId, kind: "sticky", start: [0, 0], end: [0, 0], moved: false, style: noteStyle });
  await sync.sync();
  expect(requests.flatMap(({ operations }) => operations.flatMap((op) => op.mutations.map((m) => m.item?.id ?? m.id)))).toEqual([noteId]);
  expect(item(sync, frame.id)).toMatchObject({ type: "frame", rev: 3, payload: frame.payload });
  expect(item(sync, star.id)).toMatchObject({ type: "shape", rev: 1, payload: star.payload });
  expect(item(sync, noteId).order > star.order).toBe(true);
});

for (const what of ["style", "end", "delete"])
  it(`does not overwrite the browser's change to a shape with a queued ${what} on a rebase, and keeps one the browser did not touch`, async () => {
    const f = await fixture();
    const { pageId, sync, scopeId } = await f.page("whiteboard");
    const id = randomUUID();
    const other = randomUUID();
    await gesture(sync, scopeId, { type: "place", id, kind: "shape", start: [0, 0], end: [0, 0], moved: false, style: shapeStyle("arrow") });
    await gesture(sync, scopeId, { type: "place", id: other, kind: "sticky", start: [500, 500], end: [500, 500], moved: false, style: noteStyle });
    await sync.sync();
    f.setOffline(true);
    const intent = what === "style" ? { type: "style", id, color: "red" } : what === "end" ? { type: "end", id, end: "to", point: [10, 90] } : { type: "delete", id };
    await gesture(sync, scopeId, intent);
    // A gesture on the untouched note is rebased onto the server's revision and goes through.
    await gesture(sync, scopeId, { type: "transform", id: other, m: [1, 0, 0, 1, 5, 5] });
    f.setOffline(false);
    await freezeQueue(f, sync);
    await browserOp(f, pageId, { op: "update", id, baseRev: 1, payload: { stroke: { width: 10 } } });
    raiseLowWater(f, pageId);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
    const server = await web(f, pageId, scopeId);
    expect(server.find((entry) => entry.id === id)).toMatchObject({ rev: 2, payload: { shape: "arrow", from: [0, 0], to: [160, 0], stroke: { color: "default", width: 10 } } });
    expect(server.find((entry) => entry.id === other).payload.rect).toEqual([395, 395, 220, 220]);
    const [refusal, ...rest] = await readRefusedTexts(f.replica);
    expect(rest).toEqual([]);
    expect(refusal).toMatchObject({ itemId: id, type: "shape", reason: "rebase_conflict", action: what === "end" ? "move" : what });
  });

// ---- Strokes and sheets, exactly as before notes and shapes: the requests a fixed scenario sends through the engine
// on a Notebook and on a Whiteboard, against a frozen copy of what `main` sent before this work (regenerate only on
// purpose, with INK_PARITY_WRITE=1, from a checkout whose stroke and sheet behaviour is the reference: that run writes
// the file and fails, so it can never pass by accident).

const PARITY = new URL("../fixtures/ink-parity/stroke-sheet-requests.json", import.meta.url);
const fixedId = (n) => `0190d7a4-0000-7000-8000-${String(n).padStart(12, "0")}`;
const fixedStroke = (n, dx = 0) => ({ id: fixedId(n), payload: { data: strokeData, transform: [1, 0, 0, 1, 100 + dx, 200] } });

/** The requests with every UUID named by first appearance and the server's epoch numbers left out. */
function normalized(requests) {
  const names = new Map();
  const name = (value) => {
    if (!names.has(value)) names.set(value, `<id ${names.size + 1}>`);
    return names.get(value);
  };
  const walk = (value) => {
    if (typeof value === "string") return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? name(value) : value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, key === "incarnation" || key === "generation" ? "<epoch>" : walk(member)]));
    return value;
  };
  return requests.map(({ operations, results }) => ({ operations: walk(operations), outcomes: results.map((r) => r.outcome) }));
}

it("sends strokes and sheet changes on a Notebook and strokes on a Whiteboard exactly as before notes and shapes", async () => {
  const f = await fixture();
  const recorded = {};
  {
    const { sync, scopeId: first } = await f.page("notebook");
    const requests = recordOps(f);
    await sync.commit(first, [{ items: [fixedStroke(1)] }]);
    await sync.commit(first, [{ items: [fixedStroke(2, 50)] }]);
    await sync.sync();
    // A partial erase replaces a stroke with its pieces; a whole-stroke erase replaces it with nothing.
    await sync.commit(first, [{ replace: fixedId(2), items: [fixedStroke(3, 60), fixedStroke(4, 70)] }]);
    await sync.commit(first, [{ replace: fixedId(1), items: [] }]);
    await sync.sync();
    const second = await sync.addSheet();
    const middle = await sync.addSheet(first);
    await sync.moveSheet(second, 0);
    await sync.setPaper(middle, "grid");
    await sync.commit(middle, [{ items: [fixedStroke(5)] }]);
    await sync.sync();
    const opId = await sync.deleteSheet(second);
    await sync.undoDelete(second, opId);
    f.setOffline(true);
    await sync.commit(first, [{ items: [fixedStroke(6, 10)] }]);
    await sync.commit(middle, [{ replace: fixedId(5), items: [] }]);
    await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.setOffline(false);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    recorded.notebook = normalized(requests);
    vi.restoreAllMocks();
  }
  {
    const { sync, scopeId } = await f.page("whiteboard");
    const requests = recordOps(f);
    await sync.commit(scopeId, [{ items: [fixedStroke(11), fixedStroke(12, 30)] }]);
    await sync.sync();
    await sync.commit(scopeId, [{ replace: fixedId(11), items: [fixedStroke(13, 5)] }]);
    await sync.commit(scopeId, [{ replace: fixedId(12), items: [] }]);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    recorded.whiteboard = normalized(requests);
  }
  if (process.env.INK_PARITY_WRITE === "1") {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(new URL(".", PARITY), { recursive: true });
    writeFileSync(PARITY, JSON.stringify(recorded, null, 2) + "\n");
    // Writing the reference is never a passing run: compare it again in a normal run, without the variable.
    throw new Error(`Wrote ${PARITY.pathname}; run again without INK_PARITY_WRITE to compare.`);
  }
  expect(recorded).toEqual(JSON.parse(readFileSync(PARITY, "utf8")));
});
