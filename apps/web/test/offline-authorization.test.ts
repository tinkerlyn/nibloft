import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimOfflineData, clearOfflineData, flush, resolveQueuedRefusal, sendOrQueue, withQueuedPage } from "../src/lib/offline";
import type { PageDetail } from "@nibloft/shared";
import { api, apiWithSource } from "../src/lib/api";
import { endPolicySession, refreshClientPolicy, resolveWorkspacePolicy, startPolicySession, waitForClientPolicy } from "../src/lib/client-policy";
import {
  accountAuthorization,
  authorizationGeneration,
  authorizationNetwork,
  checkAuthorization,
  confirmOfflineInstance,
  deadlineFromHeaders,
  invalidatePageAuthorization,
  mayServeLegacyAssets,
  pageAuthorization,
  subscribeAuthorizationFence,
  suspendAuthorization,
  workspaceAuthorization,
} from "../src/lib/offline-authorization";
import { changingSession } from "../src/lib/session-change";
import { readJournal } from "../src/lib/offline-journal";
import { mayUseDraft } from "../src/lib/draft-access";
import { attachmentAccessId, mayServeOfflineAsset, offlineResponse } from "../src/lib/resource-authorization";

const me = "/api/auth/me/policy";
const policyPath = "/api/auth/workspaces/space/policy";
const pagePath = "/api/pages/page";
const page = { id: "page", workspaceId: "space", role: "editor", locked: false };
const headers = (duration: number) => ({
  "Nibloft-Offline-Authorization": "enabled",
  "Nibloft-Server-Time": "600000",
  "Nibloft-Offline-Authorized-Until": String(600000 + duration),
});
const policy = (duration?: number, modeHeaders: Record<string, string> = {}) =>
  Response.json(
    { revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null },
    { headers: { ...(duration === undefined ? {} : headers(duration)), ...modeHeaders } },
  );
const unconfigured = () => policy(undefined, { "Nibloft-Offline-Authorization": "disabled" });
const cachedPage = () => Response.json({ page }, { headers: { "x-nibloft-offline": "1" } });
const network = { onLine: true };
const fetchMock = vi.fn<typeof fetch>();
let accountReply: () => Response;
let workspaceReply: () => Response;

async function signIn() {
  startPolicySession("alice", false);
  await waitForClientPolicy();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(600000);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", network);
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  network.onLine = true;
  accountReply = () => policy(10_000);
  workspaceReply = () => policy(2000);
  fetchMock.mockReset().mockImplementation(async (path, init) => {
    if (path === me) return accountReply();
    if (path === policyPath) return workspaceReply();
    if (path === "/api/auth/me") return Response.json({ user: { id: "alice" } });
    if (path === pagePath && init?.method === "PATCH") return Response.json({ page });
    if (path === pagePath || path === `${pagePath}?offline-access=1`) return network.onLine ? Response.json({ page }) : cachedPage();
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  endPolicySession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser offline authorization", () => {
  it("uses only intact integer headers and deducts the elapsed request", () => {
    expect(deadlineFromHeaders(new Headers(headers(1000)), { monotonic: 10, wall: 0 }, { monotonic: 100, wall: 200 })?.remaining).toBe(800);
    expect(deadlineFromHeaders(new Headers({ "Nibloft-Server-Time": "1" }), { monotonic: 1, wall: 1 }, { monotonic: 2, wall: 2 })).toBeUndefined();
    expect(
      deadlineFromHeaders(
        new Headers({ ...headers(1000), "Nibloft-Offline-Authorized-Until": "6.01e5" }),
        { monotonic: 1, wall: 1 },
        { monotonic: 2, wall: 2 },
      ),
    ).toBeUndefined();
  });

  it("fences an open page at the exclusive workspace boundary and rejects its worker fallback", async () => {
    const fence = vi.fn();
    const stop = subscribeAuthorizationFence(fence);
    await signIn();
    await api("/pages/page");
    expect(pageAuthorization("page", true)).toBe(true);
    network.onLine = false;
    authorizationNetwork(false);
    await vi.advanceTimersByTimeAsync(1999);
    await expect(apiWithSource("/pages/page")).resolves.toMatchObject({ data: { page }, fromOffline: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(fence).toHaveBeenCalledOnce();
    expect(workspaceAuthorization("space")).toBe("locked");
    expect(pageAuthorization("page", true)).toBe(false);
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
    stop();
  });

  it("keeps an outage distinct from access loss and requires a fresh resource read before recovery", async () => {
    await signIn();
    await api("/pages/page");
    workspaceReply = () => new Response(null, { status: 503 });
    await refreshClientPolicy();
    expect(pageAuthorization("page", true)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(pageAuthorization("page", true)).toBe(false);
    workspaceReply = () => policy(5000);
    await refreshClientPolicy();
    expect(workspaceAuthorization("space")).toBe("bounded");
    expect(pageAuthorization("page", true)).toBe(false);
    await api("/pages/page");
    expect(pageAuthorization("page", true)).toBe(true);
  });

  it("keeps queued work through expiry and only replays it after fresh edit access", async () => {
    localStorage.setItem("nibloft-offline-user", "alice");
    await claimOfflineData("alice");
    await signIn();
    await api("/pages/page");
    network.onLine = false;
    authorizationNetwork(false);
    await sendOrQueue("/pages/page", { title: "Pending title" });
    const data = { ...page, title: "Saved title" } as PageDetail;
    expect(withQueuedPage(data).title).toBe("Pending title");

    workspaceReply = () => policy(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(withQueuedPage(data).title).toBe("Saved title");
    network.onLine = true;
    await flush(true);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(0);
    expect(localStorage.getItem("nibloft-offline-queue:alice")).toContain("Pending title");

    workspaceReply = () => policy(3000);
    await flush(true);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    expect(localStorage.getItem("nibloft-offline-queue:alice")).not.toContain("Pending title");
  });

  it("keeps independent page shares online after a workspace refusal", async () => {
    await signIn();
    await api("/pages/page");
    workspaceReply = () => Response.json({ error: "not_found" }, { status: 404 });
    await refreshClientPolicy();
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(pageAuthorization("page")).toBe(false);
    await expect(api("/pages/page")).resolves.toEqual({ page });
    expect(pageAuthorization("page")).toBe(true);
    network.onLine = false;
    authorizationNetwork(false);
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it.each(["/pages/page/links", "/pages/page/comments/links"])("keeps no title of a page lost since in the saved answer for %s", async (path) => {
    await signIn();
    await api("/pages/page");
    const links = {
      pages: [
        { id: "kept", title: "Kept", icon: null },
        { id: "lost", title: "Lost", icon: null },
      ],
      unavailable: ["gone"],
      items: { kept: { key: "WEB-1" }, lost: { key: "ACME-1" } },
    };
    expect(offlineResponse(path, links)).toEqual({ data: links });
    invalidatePageAuthorization("lost");
    expect(offlineResponse(path, links)).toEqual({
      data: { pages: [links.pages[0]], unavailable: ["gone", "lost"], items: { kept: { key: "WEB-1" } } },
    });
    // A copy from before items came with it.
    const { items: _, ...older } = links;
    expect(offlineResponse(path, older)).toEqual({ data: { pages: [links.pages[0]], unavailable: ["gone", "lost"], items: {} } });
    invalidatePageAuthorization("page");
    expect(offlineResponse(path, links)).toBeUndefined();
  });

  it("lists offline only the favorite views whose database, and page, may be shown from the saved copy", async () => {
    await signIn();
    await api("/pages/page");
    const at = (id: string) => ({ id, title: id, icon: null, workspaceId: "space" });
    const views = [
      { id: "own", name: "", type: "table", database: at("page"), page: null },
      { id: "on a page never opened", name: "", type: "table", database: at("page"), page: at("host") },
      { id: "of a database never opened", name: "", type: "table", database: at("other"), page: at("page") },
    ];
    const listed = () => (offlineResponse("/favorite-views", { views })?.data as { views: typeof views } | undefined)?.views.map(({ id }) => id);
    expect(listed()).toEqual(["own"]);
    invalidatePageAuthorization("page");
    expect(listed()).toEqual([]);
  });

  it("requires a fresh read on offline startup for an instance with policy", async () => {
    await signIn();
    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    expect(accountAuthorization()).toBe("unknown");
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("uses the original offline path after an online confirmation on a default self-host", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    await signIn();
    await api("/pages/page");
    expect(workspaceAuthorization("space")).toBe("legacy");
    expect(mayServeLegacyAssets("alice")).toBe(true);
    expect(mayServeLegacyAssets("bob")).toBe(false);

    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    expect(accountAuthorization()).toBe("legacy");
    expect(mayServeLegacyAssets("alice")).toBe(true);
    await expect(apiWithSource("/pages/page")).resolves.toMatchObject({ data: { page }, fromOffline: true });
  });

  it("keeps a workspace revoked on a default self-host locked through restart and older-server responses", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    await signIn();
    await api("/pages/page");
    workspaceReply = () => Response.json({ error: "not_found" }, { status: 404 });
    await refreshClientPolicy();
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(mayServeLegacyAssets("alice")).toBe(false);

    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    expect(accountAuthorization()).toBe("legacy");
    expect(workspaceAuthorization("space")).toBe("unavailable");
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(mayServeLegacyAssets("alice")).toBe(false);

    network.onLine = true;
    authorizationNetwork(true);
    accountReply = () => new Response(null, { status: 404 });
    startPolicySession("alice", false);
    await waitForClientPolicy();
    await resolveWorkspacePolicy("space", true);
    expect(workspaceAuthorization("space")).toBe("unavailable");
  });

  it("does not undo a workspace refusal with a successful policy reply already in flight", async () => {
    accountReply = unconfigured;
    await signIn();
    let reply!: (response: Response) => void;
    fetchMock.mockImplementation(async (path) => {
      if (path === policyPath) return new Promise((resolve) => (reply = resolve));
      return Response.json({ error: "not_found" }, { status: 404 });
    });
    const pending = resolveWorkspacePolicy("space");
    await Promise.resolve();
    await expect(api("/workspaces/space")).rejects.toMatchObject({ status: 404 });
    reply(unconfigured());
    await pending;
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(mayServeLegacyAssets("alice")).toBe(false);
  });

  it("observes another tab's workspace loss before admitting an earlier page response", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    await signIn();
    await api("/pages/page");
    let reply!: (response: Response) => void;
    fetchMock.mockImplementationOnce(async () => new Promise((resolve) => (reply = resolve)));
    const pending = api("/pages/page");

    vi.resetModules();
    const tab = await import("../src/lib/offline-authorization");
    tab.beginAuthorization("alice", false, false);
    tab.invalidateWorkspaceAuthorization("space");
    // The other tab restored workspace access before this tab processed either storage event.
    const now = tab.authorizationClock();
    tab.acceptAuthorization("space", { headers: unconfigured().headers, sent: now, received: now });
    expect(tab.workspaceAuthorization("space")).toBe("legacy");
    reply(Response.json({ page }));
    await expect(pending).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(mayUseDraft("page")).toBe(false);
    tab.endAuthorization();
  });

  it("keeps revoked outbox edits held through sign-out and restart while personal edits still replay", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    const personal = { ...page, id: "personal", workspaceId: "private" };
    const saved = { ...page, title: "Server title" } as PageDetail;
    let user = "alice";
    let teamPage: typeof page | null = page;
    let refuseTeamWrite = true;
    fetchMock.mockImplementation(async (path, init) => {
      if (path === me) return unconfigured();
      if (path === policyPath) return workspaceReply();
      if (path === "/api/auth/workspaces/private/policy") return unconfigured();
      if (path === "/api/auth/me") return Response.json({ user: { id: user } });
      if (path === pagePath && init?.method === "PATCH" && refuseTeamWrite) return Response.json({ error: "storage_limit" }, { status: 413 });
      if (path === pagePath || path === `${pagePath}?offline-access=1`) {
        if (!teamPage) return Response.json({ error: "not_found" }, { status: 404 });
        return network.onLine ? Response.json({ page: teamPage }) : cachedPage();
      }
      if (path === "/api/pages/personal" || path === "/api/pages/personal?offline-access=1") return Response.json({ page: personal });
      throw new Error("Unexpected request");
    });
    await claimOfflineData(user);
    await signIn();
    await api("/pages/page");
    await api("/pages/personal");
    network.onLine = false;
    authorizationNetwork(false);
    await sendOrQueue("/pages/page", { title: "Team draft" });
    await sendOrQueue("/pages/personal", { title: "Personal draft" });
    network.onLine = true;
    await flush();
    const refused = readJournal("alice").changes[0]!.refusal!;
    expect(refused.code).toBe("storage_limit");
    expect(withQueuedPage(saved).title).toBe("Team draft");

    teamPage = null;
    workspaceReply = () => Response.json({ error: "not_found" }, { status: 404 });
    await refreshClientPolicy();
    expect(withQueuedPage(saved).title).toBe("Server title");
    resolveQueuedRefusal(refused, false);
    resolveQueuedRefusal(refused, true);
    await clearOfflineData({ pendingSignOut: true });
    await changingSession(async () => {});

    vi.resetModules();
    const reopened = await import("../src/lib/offline");
    const reopenedPolicy = await import("../src/lib/client-policy");
    const reopenedApi = await import("../src/lib/api");
    user = "bob";
    await reopened.claimOfflineData(user);
    reopenedPolicy.startPolicySession(user, false);
    await reopenedPolicy.waitForClientPolicy();
    expect(reopened.withQueuedPage(saved).title).toBe("Server title");
    await reopened.flush(true);
    expect(localStorage.getItem("nibloft-offline-queue:alice")).toContain("Team draft");

    user = "alice";
    await changingSession(async () => {});
    await reopened.claimOfflineData(user);
    reopenedPolicy.startPolicySession(user, false);
    await reopenedPolicy.waitForClientPolicy();
    await expect(reopenedApi.api("/pages/page")).rejects.toMatchObject({ status: 404 });
    await reopened.flush(true);
    expect(reopened.withQueuedPage(saved).title).toBe("Server title");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([path]) => path)).toEqual([pagePath, "/api/pages/personal"]);

    workspaceReply = unconfigured;
    teamPage = { ...page, role: "viewer" };
    await reopenedPolicy.resolveWorkspacePolicy("space", true);
    await expect(reopenedApi.api("/pages/page")).resolves.toEqual({ page: teamPage });
    await reopened.flush(true);
    expect(localStorage.getItem("nibloft-offline-queue:alice")).toContain("Team draft");
    expect(reopened.withQueuedPage(saved).title).toBe("Server title");

    refuseTeamWrite = false;
    teamPage = page;
    await reopened.flush(true);
    const reopenedJournal = await import("../src/lib/offline-journal");
    reopened.resolveQueuedRefusal(reopenedJournal.readJournal("alice").changes[0]!.refusal!, true);
    await reopened.flush();
    expect(fetchMock.mock.calls.filter(([path, init]) => path === pagePath && init?.method === "PATCH")).toHaveLength(2);
    expect(localStorage.getItem("nibloft-offline-queue:alice")).not.toContain("Team draft");
    reopenedPolicy.endPolicySession();
  });

  it("loads a known personal page and its scoped PDF offline after a separate workspace was revoked", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    const personal = { ...page, id: "personal", workspaceId: "private" };
    const file = { file: { id: "personal-pdf" }, page: { id: personal.id }, workspace: { id: personal.workspaceId }, permissions: { canAnnotate: true } };
    const offline = { headers: { "x-nibloft-offline": "1" } };
    await signIn();
    await api("/pages/page");
    workspaceReply = () => Response.json({ error: "not_found" }, { status: 404 });
    await refreshClientPolicy();
    endPolicySession();

    network.onLine = false;
    startPolicySession("alice", false, true);
    fetchMock.mockImplementation(async (path) => {
      if (path === "/api/pages/personal") return Response.json({ page: personal }, offline);
      if (path === "/api/attachments/personal-pdf/info") return Response.json(file, offline);
      return cachedPage();
    });
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
    await expect(api("/pages/personal")).resolves.toEqual({ page: personal });
    expect(mayUseDraft("personal")).toBe(true);
    await api("/attachments/personal-pdf/info");
    expect(mayServeOfflineAsset("alice", "/attachments/personal-pdf")).toBe(true);
    expect(mayServeOfflineAsset("alice", "/attachments/unknown-pdf")).toBe(false);
    expect(mayServeOfflineAsset("bob", "/attachments/personal-pdf")).toBe(false);
  });

  it("allows an editor to unlock a live locked page while keeping content edits locked", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    await claimOfflineData("alice");
    await signIn();
    fetchMock.mockResolvedValueOnce(Response.json({ page: { ...page, locked: true } }));
    await api("/pages/page");
    await expect(sendOrQueue("/pages/page", { title: "Not yet editable" })).rejects.toMatchObject({ code: "offline_access_locked" });
    await sendOrQueue("/pages/page", { locked: false });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ locked: false }]);
  });

  it("preserves a reader's cached PDF access without granting annotation retries", async () => {
    accountReply = unconfigured;
    workspaceReply = unconfigured;
    const info = {
      file: { id: "reader-pdf" },
      page: { id: page.id },
      workspace: { id: page.workspaceId },
      permissions: { canAnnotate: false },
    };
    const path = "/attachments/reader-pdf/info";
    await signIn();
    fetchMock.mockResolvedValueOnce(Response.json(info));
    await api(path);
    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    fetchMock.mockResolvedValueOnce(Response.json(info, { headers: { "x-nibloft-offline": "1" } }));
    await expect(api(path)).resolves.toEqual(info);
    expect(mayServeOfflineAsset("alice", "/attachments/reader-pdf")).toBe(true);
    expect(mayUseDraft(attachmentAccessId("reader-pdf"))).toBe(false);
  });

  it("applies concurrent refusals for each affected workspace", async () => {
    accountReply = unconfigured;
    await signIn();
    fetchMock.mockImplementation(async () => unconfigured());
    await Promise.all([resolveWorkspacePolicy("one"), resolveWorkspacePolicy("two")]);
    fetchMock.mockImplementation(async (path) => (path === me ? unconfigured() : Response.json({ error: "not_found" }, { status: 404 })));
    await refreshClientPolicy();
    expect(workspaceAuthorization("one")).toBe("unavailable");
    expect(workspaceAuthorization("two")).toBe("unavailable");
  });

  it.each([
    ["disabled", unconfigured],
    ["missing mode and deadline", () => policy()],
    ["invalid mode", () => policy(undefined, { "Nibloft-Offline-Authorization": "disabled, enabled" })],
    ["contradictory mode and partial deadline", () => policy(undefined, { "Nibloft-Offline-Authorization": "disabled", "Nibloft-Server-Time": "600000" })],
    ["older server", () => Response.json({ error: "not_found" }, { status: 404 })],
  ])("holds an expired managed lock when reconnect reports %s", async (_label, reply) => {
    await signIn();
    await api("/pages/page");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(accountAuthorization()).toBe("locked");
    fetchMock.mockImplementation(async () => reply());
    await refreshClientPolicy();
    expect(accountAuthorization()).toBe("locked");
    expect(mayServeLegacyAssets("alice")).toBe(false);

    endPolicySession();
    startPolicySession("alice", false);
    await waitForClientPolicy();
    expect(accountAuthorization()).toBe("locked");
  });

  it("recognizes intact deadline headers from older policy servers", async () => {
    const old = policy(10_000);
    old.headers.delete("Nibloft-Offline-Authorization");
    fetchMock.mockResolvedValueOnce(old);
    await signIn();
    expect(accountAuthorization()).toBe("bounded");
  });

  it("preserves compatibility for a verified older server without the account policy route", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await signIn();
    expect(accountAuthorization()).toBe("legacy");
    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    await expect(api("/pages/page")).resolves.toEqual({ page });
  });

  it("does not revive a page refused live by an older server after an offline restart", async () => {
    let refused = false;
    fetchMock.mockImplementation(async (path) => {
      if (path === me || path === policyPath) return new Response(null, { status: 404 });
      if (!network.onLine) return cachedPage();
      return refused ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json({ page });
    });
    await signIn();
    await api("/pages/page");
    refused = true;
    await expect(api("/pages/page")).rejects.toMatchObject({ status: 404 });
    endPolicySession();
    network.onLine = false;
    startPolicySession("alice", false, true);
    expect(accountAuthorization()).toBe("legacy");
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("clears a previous bound on a partial response and does not reopen it offline", async () => {
    await signIn();
    await api("/pages/page");
    workspaceReply = () => policy(undefined);
    await refreshClientPolicy();
    expect(workspaceAuthorization("space")).toBe("online");
    network.onLine = false;
    authorizationNetwork(false);
    expect(workspaceAuthorization("space")).toBe("locked");
    await expect(api("/pages/page")).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("locks immediately on a shorter elapsed bound, and ignores a superseded response", async () => {
    await signIn();
    await api("/pages/page");
    let late!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    const first = refreshClientPolicy(true);
    await Promise.resolve();
    workspaceReply = () => policy(0);
    await refreshClientPolicy(true);
    expect(workspaceAuthorization("space")).toBe("locked");
    late(policy(90_000));
    await first;
    expect(workspaceAuthorization("space")).toBe("locked");
  });

  it("does not display a delayed page read after a fence and a newer grant", async () => {
    await signIn();
    await api("/pages/page");
    let late!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    const old = api("/pages/page");
    await vi.advanceTimersByTimeAsync(2000);
    workspaceReply = () => policy(3000);
    await refreshClientPolicy();
    late(Response.json({ page: { ...page, role: "full" } }));
    await expect(old).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(pageAuthorization("page")).toBe(false);
  });

  it("rejects a workspace response from a previous cookie session", async () => {
    await signIn();
    let late!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    const pending = resolveWorkspacePolicy("space");
    await Promise.resolve();
    await changingSession(async () => {});
    late(policy(30_000));
    await pending;
    expect(workspaceAuthorization("space")).toBe("unknown");
  });

  it("holds the original instance's drafts if the same origin starts serving a different instance", async () => {
    await signIn();
    await api("/pages/page");
    expect(confirmOfflineInstance("alice", "instance-original")).toBe(true);
    expect(confirmOfflineInstance("alice", "instance-replacement")).toBe(false);
    expect(accountAuthorization()).toBe("locked");
    expect(pageAuthorization("page", true)).toBe(false);
    expect(confirmOfflineInstance("alice", "instance-original")).toBe(true);
  });

  it("counts time spent suspended and locks if the wall clock rolls backward", async () => {
    await signIn();
    await api("/pages/page");
    vi.setSystemTime(602000);
    checkAuthorization();
    expect(workspaceAuthorization("space")).toBe("locked");
    vi.setSystemTime(599000);
    checkAuthorization();
    expect(accountAuthorization()).toBe("locked");
  });

  it("fences a persisted browser page until an online authorization check", async () => {
    await signIn();
    const generation = authorizationGeneration();
    suspendAuthorization();
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(accountAuthorization()).toBe("locked");
    await refreshClientPolicy();
    expect(accountAuthorization()).toBe("bounded");
  });
});
