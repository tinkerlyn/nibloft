import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { bytesToBase64, encodeStroke, type SurfaceOperation } from "@nibloft/surface";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { createSession, SESSION_COOKIE } from "../../server/src/auth/sessions";
import { teamMembers, teams } from "../../server/src/db/schema";
import { patchPolicy } from "../../server/src/policy";
import { inviteUser, makeApp, setupAdmin } from "../../server/test/helpers";
import { api } from "../src/lib/api";
import { capabilitiesKey, readCapabilities } from "../src/lib/capabilities";
import {
  accountManagementUrl, endPolicySession, pluginPolicy, refreshClientPolicy, subscribeClientPolicy,
  trackWorkspacePolicy, waitForClientPolicy, workspacePolicy,
} from "../src/lib/client-policy";
import {
  accountAuthorization, pageAuthorization, subscribeAuthorizationFence, workspaceAuthorization,
} from "../src/lib/offline-authorization";
import { readSession } from "../src/lib/session-actions";
import { changingSession, sessionChanging, sessionStamp } from "../src/lib/session-change";
import { uuidv7 } from "../src/surface/ids";
import { SyncedSurfaceStore } from "../src/surface/sync/engine";
import { accountActive } from "../src/surface/sync/browser-sync";
import { mayUseDraft } from "../src/lib/draft-access";
import { memoryStorage } from "../src/surface/sync/storage";
import { httpSurfaceTransport } from "../src/surface/sync/transport";

const origin = "https://notes.example.test";
const destination = "https://accounts.example.test/manage";
const accountPath = "/api/auth/me/policy";
const team = { kind: "team", id: "research" } as const;
const policyPath = (workspaceId: string) => `/api/auth/workspaces/${workspaceId}/policy`;
const cleanup: Array<() => void | Promise<void>> = [];
const expectOk = (reply: { statusCode: number; body: string }) => expect(reply.statusCode, reply.body).toBe(200);

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function fixture({ desktop = false, phone = false, shortSession = false } = {}) {
  const app = await makeApp(undefined, {
    APP_URL: origin,
    ACCOUNT_MANAGEMENT_URL: destination,
    BROWSER_OFFLINE_AUTHORIZATION: "true",
  });
  cleanup.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const admin = await setupAdmin(app);
  const adminId = await admin.id();
  expectOk(await admin.put("/api/admin/settings", { pageTypes: { notebook: false, whiteboard: true } }));
  const member = await inviteUser(app, admin, { email: "editor@example.test", name: "Editor", password: "example-editor-password" });
  const accountId = await member.id();
  const account = { kind: "account", id: accountId } as const;
  const personal = await member.personalWorkspace();
  app.db.insert(teams).values({ id: team.id, name: "Research" }).run();
  app.db.insert(teamMembers).values([{ teamId: team.id, userId: adminId, role: "owner" }, { teamId: team.id, userId: accountId, role: "member" }]).run();
  const created = await admin.post(`/api/teams/${team.id}/workspaces`, { name: "Team space" });
  expectOk(created);
  const shared: string = created.json().workspace.id;
  const grant = () => admin.put(`/api/workspaces/${shared}/members`, { userId: accountId, role: "editor" });
  const revoke = () => admin.delete(`/api/workspaces/${shared}/members/${accountId}`);
  expectOk(await grant());
  const board = await admin.post("/api/pages", { workspaceId: shared, title: "Team drawing", pageType: "whiteboard" });
  expectOk(board);
  const boardId: string = board.json().page.id;
  const personalPage = await member.createPage(personal, "Personal notes");

  const expiry = shortSession ? createSession(app.db, accountId, 60_000) : undefined;
  if (expiry) member.cookie = `${SESSION_COOKIE}=${expiry.token}`;
  let browser = member;
  const location = new URL("/account/profile", origin);
  const win = Object.assign(new EventTarget(), {
    location,
    ...(desktop && { nibloftDesktop: { externalAccountManagement: true } }),
    matchMedia: (query: string) => ({ matches: phone && query === "(display-mode: standalone)" }),
  });
  Object.assign(win, { top: win });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { lang: "" }, querySelector: () => null });
  const network = {
    onLine: true,
    userAgent: desktop ? "Electron/45.8.1" : phone ? "Mozilla/5.0 (iPhone) Safari/605.1" : "Mozilla/5.0",
    standalone: phone,
  };
  const local = new Map<string, string>();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("location", location);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
    removeItem: (key: string) => local.delete(key),
  });

  const replies: { path: string; status: number; body: string }[] = [];
  const writes: SurfaceOperation[] = [];
  let hold: { paths: Set<string>; read: string[]; gate: Promise<void> } | undefined;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (!path.startsWith("/api/")) throw new Error(`Unexpected navigation to ${path}`);
    if (!network.onLine) throw new TypeError("Browser offline");
    const headers = Object.fromEntries(new Headers(init?.headers));
    const reply = await browser.request(init?.method ?? "GET", path, init?.body, headers);
    replies.push({ path, status: reply.statusCode, body: reply.body });
    if (path === `/api/pages/${boardId}/surface/ops`) writes.push(...JSON.parse(String(init?.body)).operations);
    const delayed = hold;
    if (delayed?.paths.delete(path)) {
      delayed.read.push(path);
      // Model a response already produced by the server, including delivery after a client abort.
      await delayed.gate;
    }
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) {
      if (typeof value === "string" || typeof value === "number") responseHeaders.set(name, String(value));
    }
    return new Response(reply.body || null, { status: reply.statusCode, headers: responseHeaders });
  });

  const { getSessionUser, watchSessionAccess } = await import("../src/lib/session");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  cleanup.push(() => qc.clear(), watchSessionAccess(qc), trackWorkspacePolicy(personal), trackWorkspacePolicy(shared), endPolicySession);
  const me = new QueryObserver(qc, { queryKey: ["me"], queryFn: () => readSession() });
  const capabilities = new QueryObserver(qc, {
    queryKey: capabilitiesKey,
    queryFn: readCapabilities,

    enabled: false,
  });
  cleanup.push(me.subscribe(() => {}), capabilities.subscribe(() => {}));
  await vi.waitFor(() => expect(me.getCurrentResult().data?.id).toBe(accountId));
  await waitForClientPolicy();
  expect(workspaceAuthorization(shared)).toBe("bounded");
  capabilities.setOptions({ ...capabilities.options, enabled: true });
  await vi.waitFor(() => expect(capabilities.getCurrentResult().data?.creatable).toContain("whiteboard"));

  function holdReplies(...paths: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read: string[] = [];
    hold = { paths: new Set(paths), read, gate };
    cleanup.push(release);
    return { release, read };
  }

  return {
    app, admin, member, account, accountId, adminId, personal, shared, boardId, personalPage, grant, revoke, expiry,
    win, doc, network, me, capabilities, replies, writes, holdReplies, getSessionUser,
    switchCookie: () => { browser = admin; },
  };
}

it.each(["web pageshow", "phone PWA visibility", "desktop focus"] as const)(
  "applies live account and team policy and refreshes capabilities on %s",
  async (platform) => {
    const f = await fixture({ desktop: platform === "desktop focus", phone: platform === "phone PWA visibility" });
    const destinationBefore = accountManagementUrl(f.accountId);
    expect(destinationBefore).toBe(destination);
    expect(workspacePolicy(f.personal)?.revision).toBe(0);
    expect(workspacePolicy(f.shared)?.revision).toBe(0);
    expect(pluginPolicy()?.denied).toBe(false);
    expect(f.capabilities.getCurrentResult().data?.creatable).not.toContain("notebook");

    const delayed = f.holdReplies(accountPath, policyPath(f.shared));
    const earlierRead = refreshClientPolicy();
    await vi.waitFor(() => expect(delayed.read).toHaveLength(2));
    patchPolicy(f.app.db, f.account, 0, { limits: { storageBytes: 1024 }, features: { plugins: false } });
    patchPolicy(f.app.db, team, 0, { limits: { storageBytes: 2048 }, features: { publicLinks: false } });
    patchPolicy(f.app.db, { kind: "instance" }, 0, { limits: { storageBytes: 1500 }, features: { guests: false } });
    expectOk(await f.admin.put("/api/admin/settings", { pageTypes: { notebook: true } }));

    if (platform === "phone PWA visibility") {
      f.doc.visibilityState = "hidden";
      f.doc.dispatchEvent(new Event("visibilitychange"));
      f.doc.visibilityState = "visible";
      f.doc.dispatchEvent(new Event("visibilitychange"));
    } else {
      f.win.dispatchEvent(new Event(platform === "desktop focus" ? "focus" : "pageshow"));
    }

    // The snapshots from before the return are still waiting in transit.
    await vi.waitFor(() => {
      expect(pluginPolicy()).toMatchObject({ accountId: f.accountId, denied: true });
      expect(workspacePolicy(f.shared)).toMatchObject({
        revision: 1, instanceRevision: 1, limits: { storageBytes: 1500 }, features: { publicLinks: false, guests: false },
      });
      expect(workspacePolicy(f.personal)).toMatchObject({ revision: 1, instanceRevision: 1, limits: { storageBytes: 1024 } });
      expect(f.capabilities.getCurrentResult().data?.creatable).toContain("notebook");
    });
    const account = f.replies.filter(({ path }) => path === accountPath).at(-1)!;
    expect(JSON.parse(account.body)).toMatchObject({ revision: 1, instanceRevision: 1, features: { plugins: false } });
    delayed.release();
    await earlierRead;
    expect(accountManagementUrl(f.accountId)).toBe(destinationBefore);
    expect(pluginPolicy()?.denied).toBe(true);
    expect(workspacePolicy(f.shared)?.revision).toBe(1);
  },
);

it("rechecks access on offline reconnect and retains a refused team operation until an authorized retry", async () => {
  const f = await fixture({ phone: true });
  const boardPath = `/pages/${f.boardId}`;
  const storage = memoryStorage();
  async function openBoard() {
    // The page route admits the resource before the editor mounts, as in the web app.
    await api(`${boardPath}?offline-access=1`);
    const store = new SyncedSurfaceStore({
      pageId: f.boardId, type: "whiteboard", accountId: f.accountId, storage,
      transport: httpSurfaceTransport(f.boardId),
      active: () => accountActive(f.accountId) && mayUseDraft(f.boardId),
      sessionStamp, sessionChanging,
    });
    cleanup.push(store.stop, subscribeAuthorizationFence(store.suspend));
    await store.start();
    await waitForClientPolicy();
    return store;
  }

  patchPolicy(f.app.db, team, 0, { limits: { storageBytes: 0 } });
  const store = await openBoard();
  const scope = store.getScopes()[0]!;
  const inkId = uuidv7();
  const data = bytesToBase64(encodeStroke({
    ink: "pen", width: 3, color: "default", blend: "normal", t0: 0,
    points: [{ x: 2, y: 1, w: 3, dt: 0 }, { x: 7, y: 5, w: 2, dt: 15 }],
  }));
  expect(await store.commit([{
    op: "create", item: { id: inkId, scopeId: scope.id, order: "a0", type: "stroke", payload: { data } },
  }])).toEqual({ outcome: "rejected", error: "storage_limit", reason: "pool_limit" });
  expect(f.writes).toHaveLength(1);
  const original = f.writes[0]!;
  const journalEntry = async () => (await storage.transact((state) => state)).journal.get(original.opId);
  expect(await journalEntry()).toMatchObject({ failure: { error: "storage_limit" } });
  expect(store.getItem(inkId)).toBeUndefined();

  await api(`/pages/${f.personalPage}?offline-access=1`);
  f.network.onLine = false;
  f.win.dispatchEvent(new Event("offline"));
  store.setNetwork(false);
  expectOk(await f.revoke());
  expect(pageAuthorization(f.boardId, true, true)).toBe(true);
  expect(pageAuthorization(f.personalPage, true, true)).toBe(true);

  f.network.onLine = true;
  f.win.dispatchEvent(new Event("online"));
  await vi.waitFor(() => {
    expect(workspaceAuthorization(f.shared)).toBe("unavailable");
    expect(workspacePolicy(f.shared)).toBeUndefined();
  });
  await waitForClientPolicy();
  expect(f.replies).toContainEqual(expect.objectContaining({ path: policyPath(f.shared), status: 404 }));
  expect(pageAuthorization(f.boardId, true, true)).toBe(false);
  expect(pageAuthorization(f.personalPage, true, true)).toBe(true);
  expect(store.recoveryExport(true).gestures).toEqual([]);
  await store.discardStorageRefusals();
  await store.retryStorageRefusals();
  expect(f.writes).toEqual([original]);
  expect(await journalEntry()).toMatchObject({ failure: { error: "storage_limit" } });

  await api(`/pages/${f.personalPage}`, { method: "PATCH", body: { title: "Personal edit during team denial" } });
  const saved = await f.member.get(`/api/pages/${f.personalPage}`);
  expectOk(saved);
  expect(saved.json().page.title).toBe("Personal edit during team denial");

  expectOk(await f.grant());
  f.win.dispatchEvent(new Event("pageshow"));
  await vi.waitFor(() => expect(workspacePolicy(f.shared)?.limits.storageBytes).toBe(0));
  const reopened = await openBoard();
  expect(f.writes).toEqual([original]);
  await reopened.retryStorageRefusals();
  expect(f.writes).toEqual([original, original]);
  expect(await journalEntry()).toMatchObject({ failure: { error: "storage_limit" } });

  patchPolicy(f.app.db, team, 1, { limits: { storageBytes: 4096 } });
  f.win.dispatchEvent(new Event("pageshow"));
  await vi.waitFor(() => expect(workspacePolicy(f.shared)).toMatchObject({ revision: 2, limits: { storageBytes: 4096 } }));
  expect(f.writes).toEqual([original, original]);
  await reopened.retryStorageRefusals();
  expect(f.writes).toEqual([original, original, original]);
  expect(reopened.getItem(inkId)).toBeDefined();
  expect(await journalEntry()).toMatchObject({ phase: "acknowledged", receipt: { outcome: "applied" } });
});

it("fences an expired offline cookie on resume and does not restore policy on an unauthorized reconnect", async () => {
  const f = await fixture({ desktop: true, shortSession: true });
  await api(`/pages/${f.personalPage}?offline-access=1`);
  await api(`/pages/${f.boardId}?offline-access=1`);
  expect(pageAuthorization(f.boardId, true, true)).toBe(true);

  f.network.onLine = false;
  f.win.dispatchEvent(new Event("offline"));
  vi.useFakeTimers({ toFake: ["Date"], now: f.expiry!.expiresAt.getTime() + 1 });
  f.win.dispatchEvent(new Event("pageshow"));
  expect(accountAuthorization()).toBe("locked");
  expect(workspaceAuthorization(f.shared)).toBe("locked");
  expect(pageAuthorization(f.boardId, true, true)).toBe(false);
  expect(pageAuthorization(f.personalPage, true, true)).toBe(false);
  expect(f.getSessionUser()).toBeNull();

  f.network.onLine = true;
  f.win.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(f.me.getCurrentResult().data).toBeNull());
  expect(f.replies).toContainEqual(expect.objectContaining({ path: "/api/auth/me", status: 401 }));
  expect(accountManagementUrl(f.accountId)).toBeUndefined();
  expect(workspacePolicy(f.shared)).toBeUndefined();
  expect(pageAuthorization(f.boardId)).toBe(false);
});

it("ignores real responses in flight across an account switch, even with the same workspace still tracked", async () => {
  const f = await fixture();
  patchPolicy(f.app.db, f.account, 0, { features: { plugins: false }, limits: { storageBytes: 321 } });
  patchPolicy(f.app.db, { kind: "account", id: f.adminId }, 0, { limits: { storageBytes: 987 } });
  const delayed = f.holdReplies(accountPath, policyPath(f.personal), policyPath(f.shared));
  const earlierRead = refreshClientPolicy();
  await vi.waitFor(() => expect(delayed.read).toHaveLength(3));

  const observed: unknown[] = [];
  const unwatch = subscribeClientPolicy(() => {
    if (pluginPolicy()?.accountId === f.adminId && (workspacePolicy(f.personal) || pluginPolicy()?.denied)) {
      observed.push({ personal: workspacePolicy(f.personal), plugins: pluginPolicy() });
    }
  });
  cleanup.push(() => { unwatch(); });
  await changingSession(async () => { f.switchCookie(); });
  await vi.waitFor(() => expect(f.me.getCurrentResult().data?.id).toBe(f.adminId));
  await waitForClientPolicy();
  delayed.release();
  await earlierRead;
  expect(observed).toEqual([]);
  expect(pluginPolicy()).toMatchObject({ accountId: f.adminId, denied: false });
  expect(accountManagementUrl(f.accountId)).toBeUndefined();
  expect(accountManagementUrl(f.adminId)).toBe(destination);
  expect(workspacePolicy(f.personal)).toBeUndefined();
  expect(workspaceAuthorization(f.personal)).toBe("unavailable");
  expect(workspacePolicy(f.shared)?.storage).toEqual({ usedBytes: 0, reservedBytes: 0 });
});

it("fences an unexpected cookie replacement before accepting another account's policy", async () => {
  const f = await fixture();
  patchPolicy(f.app.db, { kind: "account", id: f.adminId }, 0, { features: { plugins: false }, limits: { storageBytes: 987 } });
  patchPolicy(f.app.db, team, 0, { limits: { storageBytes: 123 } });
  const updates: unknown[] = [];
  const unwatch = subscribeClientPolicy(() => {
    if (pluginPolicy()?.denied || workspacePolicy(f.shared)?.revision === 1) {
      updates.push({ plugins: pluginPolicy(), shared: workspacePolicy(f.shared) });
    }
  });
  cleanup.push(() => { unwatch(); });
  f.switchCookie();
  await refreshClientPolicy();
  expect(f.replies.filter(({ path }) => path === accountPath).at(-1)?.body).toContain('"storageBytes":987');
  expect(f.replies).toContainEqual(expect.objectContaining({ path: "/api/auth/me?offline-access=1", status: 200 }));
  expect(updates).toEqual([]);
  expect(f.getSessionUser()).toBeNull();
  expect(accountManagementUrl()).toBeUndefined();
  expect(pluginPolicy()).toBeUndefined();
  expect(workspacePolicy(f.shared)).toBeUndefined();
});
