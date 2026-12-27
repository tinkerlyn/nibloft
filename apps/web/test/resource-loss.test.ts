import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { PageDetail } from "@nibloft/shared";
import { cellMutation, pendingCells } from "../src/database/hooks";
import { authorizedCollab } from "../src/editor/authorized-collab";
import { api, isOnline } from "../src/lib/api";
import { endPolicySession, startPolicySession, waitForClientPolicy } from "../src/lib/client-policy";
import { captureContentAccess } from "../src/lib/content-access";
import { mayUseDraft, verifyDraftAccess } from "../src/lib/draft-access";
import { createWarmer } from "../src/lib/prefetch";
import { PAGE_VIEW, pageQuery } from "../src/lib/queries";
import { uploadImportFiles } from "../src/lib/file-import";
import { claimOfflineData, flush, parkPageEdit, sendOrQueue } from "../src/lib/offline";
import { readJournal } from "../src/lib/offline-journal";
import {
  accountAuthorization,
  authorizationGeneration,
  authorizationNetwork,
  holdOpenResource,
  hasPageAccessLoss,
  holdSplitView,
  invalidatePageAuthorization,
  recordPageAuthorization,
  resourceGeneration,
  subscribeAuthorizationFence,
} from "../src/lib/offline-authorization";
import { attachmentAccessId, mayServeOfflineAsset } from "../src/lib/resource-authorization";
import { watchSessionAccess } from "../src/lib/session";
import { inkRecoveryScope } from "../src/team-draft-recovery/ink-scope";

vi.mock("../src/page-types/registry", () => ({ preloadSurface: async () => {} }));
vi.mock("../src/lib/screens", () => ({ preloadPlace: async () => {} }));
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

// The whole app is mounted under `authorizationGeneration()` (App.tsx): while it stays the same, the open page keeps its
// editor, its cursor and what is being typed.

const detail = (id: string, more: object = {}) => ({ id, workspaceId: "space", role: "editor", locked: false, breadcrumb: [], ...more });
const blocks = {
  database: { id: "database", path: "/databases/database", key: ["database", "database"], ok: { database: { id: "database", title: "Birds", rows: [] } } },
  "synced block": { id: "block", path: "/synced-blocks/block", key: ["synced-block", "block"], ok: { block: { id: "block", role: "editor", locked: false } } },
  attachment: {
    id: attachmentAccessId("file"),
    path: "/attachments/file/info",
    key: ["file-info", "file"],
    ok: { file: { id: "file" }, page: { id: "open" }, workspace: { id: "space" }, permissions: { canAnnotate: true } },
  },
};

type Reply = Response | Promise<Response> | undefined;
let route: (path: string, method: string, init?: RequestInit) => Reply;
const network = { onLine: true };
let values: Map<string, string>;
let document: EventTarget & { visibilityState: string; documentElement: object };
let cleanups: (() => void)[];
const sent: string[] = [];

const refusal = (status: number) => Response.json({ error: status === 403 ? "forbidden" : "not_found" }, { status });
const policy = () =>
  Response.json({ revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null }, { headers: { "Nibloft-Offline-Authorization": "disabled" } });

function gate() {
  let open!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => (open = resolve));
  return { answer, open };
}

/** Refuses these resources from now on, and answers everything else. */
function refuse(status: number, ...ids: string[]) {
  const before = route;
  route = (path, method, init) => (ids.some((id) => path.split("/").includes(id)) ? refusal(status) : before(path, method, init));
}

async function signIn(offline = false) {
  startPolicySession("alice", false, offline);
  await waitForClientPolicy();
}

function watch() {
  const app = vi.fn();
  const own = (id: string) => {
    const fence = vi.fn();
    cleanups.push(subscribeAuthorizationFence(fence, id));
    return fence;
  };
  cleanups.push(subscribeAuthorizationFence(app));
  return { app, own, generation: authorizationGeneration() };
}

beforeEach(async () => {
  cleanups = [];
  sent.length = 0;
  values = new Map();
  network.onLine = true;
  document = Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: {} });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", document);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("location", { origin: "https://nibloft.test" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  route = (path, method) => {
    if (path.endsWith("/policy")) return policy();
    if (path === "/auth/me") return Response.json({ user: { id: "alice" } });
    if (path === "/mobile/discovery") return Response.json({ instanceId: "a".repeat(32) });
    for (const { path: at, ok } of Object.values(blocks)) if (path === at) return Response.json(ok);
    const page = /^\/pages\/([^/]+)$/.exec(path)?.[1];
    if (page)
      return Response.json({ page: detail(page, page === "open" ? { breadcrumb: [{ id: "parent" }] } : page === "row" ? { parentId: "database" } : {}) });
    throw new Error(`Unexpected ${method} ${path}`);
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = input.split("?")[0]!.slice("/api".length);
    const method = init?.method ?? "GET";
    sent.push(`${method} ${path}`);
    const response = await route(path, method, init);
    if (network.onLine) return response!;
    const headers = new Headers(response!.headers);
    headers.set("x-nibloft-offline", "1");
    return new Response(response!.body, { status: response!.status, headers });
  });
  await claimOfflineData("alice");
  await signIn();
  await api("/pages/open");
  for (const { path } of Object.values(blocks)) await api(path);
  await api("/pages/database");
  await api("/pages/block");
  cleanups.push(holdOpenResource("open", ["parent"]));
});

afterEach(() => {
  for (const clean of cleanups.reverse()) clean();
  endPolicySession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(Object.entries(blocks))("an embedded %s", (_kind, block) => {
  it.each([403, 404])("refused with %i locks alone, and a save of the open page still arrives", async (status) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    const shown = new QueryObserver(qc, { queryKey: block.key, queryFn: () => api(block.path) });
    const page = new QueryObserver(qc, { queryKey: ["page", "open"], queryFn: () => api("/pages/open") });
    const drawn: unknown[] = [];
    cleanups.push(
      shown.subscribe(() => {}),
      page.subscribe(({ data }) => drawn.push(data)),
    );
    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBeTruthy());
    await vi.waitFor(() => expect(page.getCurrentResult().data).toBeTruthy());

    const fences = watch();
    const [open, lost] = [fences.own("open"), fences.own(block.id)];
    const mayCopy = captureContentAccess("open", "space");
    const mayCopyBlock = captureContentAccess(block.id, "space");
    const save = gate();
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? save.answer : before(path, method, init));
    const saving = sendOrQueue("/pages/open", { title: "Typed" });
    await vi.waitFor(() => expect(sent).toContain("PATCH /pages/open"));
    refuse(status, ...block.path.split("/").slice(2, 3));

    drawn.length = 0;
    await shown.refetch();
    await vi.waitFor(() => expect(shown.getCurrentResult()).toMatchObject({ isError: true, data: undefined, error: { status } }));
    expect(lost).toHaveBeenCalledOnce();
    expect(mayUseDraft(block.id)).toBe(false);
    expect(mayCopyBlock()).toBe(false);

    expect(authorizationGeneration()).toBe(fences.generation);
    expect(fences.app).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(mayCopy()).toBe(true);
    expect(mayUseDraft("open")).toBe(true);
    save.open(Response.json({ page: detail("open", { title: "Typed" }) }));
    await expect(saving).resolves.toMatchObject({ page: { title: "Typed" } });
    expect(readJournal("alice")).toMatchObject({ changes: [], heldPages: [] });
    // The open page is asked for again, in case it went too, and is never without its content.
    const reads = sent.filter((call) => call === "GET /pages/open").length;
    await vi.waitFor(() => expect(sent.filter((call) => call === "GET /pages/open").length).toBeGreaterThan(reads));
    expect(drawn.every(Boolean)).toBe(true);
  });

  it("stays out of the offline copies after a reload, and the open page stays in them", async () => {
    refuse(404, ...block.path.split("/").slice(2, 3));
    await expect(api(block.path)).rejects.toMatchObject({ status: 404 });
    endPolicySession();
    vi.resetModules();
    const [again, policies, offline] = await Promise.all([import("../src/lib/api"), import("../src/lib/client-policy"), import("../src/lib/offline")]);
    await offline.claimOfflineData("alice");
    network.onLine = false;
    policies.startPolicySession("alice", false, true);
    // The browser still holds an old copy, for example under another address.
    route = (path) => (path === "/pages/open" ? Response.json({ page: detail("open") }) : Response.json(block.ok));
    await expect(again.api(block.path)).rejects.toMatchObject({ code: "offline_access_locked" });
    await expect(again.api("/pages/open")).resolves.toMatchObject({ page: { id: "open" } });
    policies.endPolicySession();
  });

  it("drops an answer from before it was refused, without giving the access back", async () => {
    const late = gate();
    const before = route;
    route = (path, method, init) => (path === block.path ? late.answer : before(path, method, init));
    const old = api(block.path);
    route = before;
    refuse(404, ...block.path.split("/").slice(2, 3));
    await expect(api(block.path)).rejects.toMatchObject({ status: 404 });
    late.open(Response.json(block.ok));
    await expect(old).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(mayUseDraft(block.id)).toBe(false);
  });
});

describe("the open page", () => {
  it.each([403, 404])("refused with %i locks the app at once and drops what was asked for before", async (status) => {
    const { app, generation } = watch();
    const mayCopy = captureContentAccess("open", "space");
    const [read, save, other] = [gate(), gate(), gate()];
    const before = route;
    route = (path, method, init) =>
      method === "PATCH" ? save.answer : path === "/pages/open" ? read.answer : path === "/databases/database" ? other.answer : before(path, method, init);
    const reading = api("/pages/open");
    const elsewhere = api("/databases/database");
    const saving = sendOrQueue("/pages/open", { title: "Typed" });
    await vi.waitFor(() => expect(sent).toContain("PATCH /pages/open"));
    route = before;
    refuse(status, "open");
    await expect(api("/pages/open")).rejects.toMatchObject({ status });
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(app).toHaveBeenCalledOnce();
    expect(mayCopy()).toBe(false);
    expect(mayUseDraft("open")).toBe(false);
    read.open(Response.json({ page: detail("open") }));
    other.open(Response.json(blocks.database.ok));
    save.open(Response.json({ page: detail("open") }));
    await expect(reading).rejects.toMatchObject({ code: "offline_access_locked" });
    await expect(elsewhere).rejects.toMatchObject({ code: "offline_access_locked" });
    // What was typed waits in the browser.
    await expect(saving).resolves.toBeNull();
    expect(readJournal("alice")).toMatchObject({ heldPages: ["open"], changes: [{ body: { title: "Typed" } }] });
    expect(mayUseDraft("open")).toBe(false);
  });

  it.each([403, 404])("locks when a page above it is refused with %i", async (status) => {
    const { app, generation } = watch();
    refuse(status, "parent");
    await expect(api("/pages/parent")).rejects.toMatchObject({ status });
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(app).toHaveBeenCalledOnce();
  });

  it("locks when its workspace or the account is refused", async () => {
    const { app, generation } = watch();
    refuse(404, "space");
    await expect(api("/workspaces/space/pages")).rejects.toMatchObject({ status: 404 });
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(mayUseDraft("open")).toBe(false);
    endPolicySession(true);
    expect(authorizationGeneration()).toBe(generation + 2);
    expect(app).toHaveBeenCalledTimes(2);
    expect(accountAuthorization()).toBe("unknown");
  });

  it("locks when another tab lost it or a page above it, and goes on when that tab lost an embedded database", async () => {
    const { app, generation } = watch();
    const typing = captureContentAccess("open", "space");
    vi.resetModules();
    const tab = await import("../src/lib/offline-authorization");
    tab.beginAuthorization("alice", false, false);
    tab.invalidatePageAuthorization("database");
    expect(typing()).toBe(true);
    expect(mayUseDraft("database")).toBe(false);
    expect(authorizationGeneration()).toBe(generation);
    tab.invalidatePageAuthorization("parent");
    expect(typing()).toBe(false);
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(app).toHaveBeenCalledOnce();
    tab.endAuthorization();
  });

  it("finishes its connection while something else on it is refused, and not when it is refused itself", async () => {
    const verify = async (lost: string) => {
      const session = gate();
      const before = route;
      route = (path, method, init) => (path === "/auth/me" ? session.answer : before(path, method, init));
      const verified = verifyDraftAccess("alice", "open", true);
      route = before;
      refuse(404, lost);
      await expect(api(`/pages/${lost}`)).rejects.toMatchObject({ status: 404 });
      // Given back meanwhile: what was asked before the loss still doesn't count.
      route = before;
      await api(`/pages/${lost}`);
      expect(mayUseDraft(lost)).toBe(true);
      session.open(Response.json({ user: { id: "alice" } }));
      return verified;
    };
    await expect(verify("database")).resolves.toMatchObject({ id: "open" });
    cleanups.push(holdSplitView());
    await expect(verify("open")).rejects.toMatchObject({ code: "offline_access_locked" });
  });
});

describe("work bound to one page", () => {
  it("stays connected while another page is refused, and is cut off with its own", async () => {
    class Socket extends EventTarget {
      readyState = 0;
      close() {}
      send() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    const connect = (id: string, block = false) => {
      const doc = new Y.Doc();
      const connection = authorizedCollab("ws://nibloft.test/collab", id, doc, "alice", true, block);
      const cut = vi.spyOn(connection.provider.configuration.websocketProvider, "disconnect");
      cleanups.push(() => doc.destroy(), connection.destroy);
      const token = connection.provider.configuration.token as () => Promise<string>;
      return { cut, token };
    };
    const [open, embedded] = [connect("open"), connect("block", true)];
    await expect(open.token()).resolves.toBe("session");
    const pending = gate();
    const before = route;
    route = (path, method, init) => (path === "/auth/me" ? pending.answer.then((answer) => answer.clone()) : before(path, method, init));
    const joining = expect(embedded.token()).rejects.toThrow();
    const rejoining = open.token();
    route = before;
    refuse(404, "block");
    await expect(api("/synced-blocks/block")).rejects.toMatchObject({ status: 404 });
    // The grant of the lost block returns while its connection is still being checked: it belongs to the time before.
    route = before;
    await api("/pages/block");
    expect(mayUseDraft("block")).toBe(true);
    pending.open(Response.json({ user: { id: "alice" } }));
    await expect(rejoining).resolves.toBe("session");
    await joining;
    expect(embedded.cut).toHaveBeenCalledOnce();
    expect(open.cut).not.toHaveBeenCalled();
  });

  it("keeps handwriting recoverable only from before its page was lost", async () => {
    const team = { instanceId: "a".repeat(32), teamId: "team", workspaceId: "space", scopeId: "3f2b8c1e-5a4d-4c6b-9e7f-1a2b3c4d5e6f" };
    const plain = route;
    route = (path, method, init) => {
      if (path === "/auth/me") return Response.json({ user: { id: "alice", role: "member" } });
      if (path === "/auth/draft-recovery/scope") return Response.json(team, { headers: { "cache-control": "no-store" } });
      return plain(path, method, init);
    };
    const before = route;
    const signal = new AbortController().signal;
    const scope = inkRecoveryScope("alice", "block", "space", signal);
    scope.begin();
    await vi.waitFor(() => expect(scope.begin()).toBeTruthy());
    refuse(404, "database", "block");
    await expect(api("/pages/database")).rejects.toMatchObject({ status: 404 });
    expect(scope.begin()).toBeTruthy();
    await expect(api("/pages/block")).rejects.toMatchObject({ status: 404 });
    route = before;
    await api("/pages/block");
    expect(mayUseDraft("block")).toBe(true);
    expect(scope.begin()).toBeUndefined();
  });

  it("stops an import when the page it goes to is lost, and not for another one", async () => {
    const requests: { aborted: boolean }[] = [];
    class Upload {
      upload = {};
      aborted = false;
      onabort?: () => void;
      onloadend?: () => void;
      constructor() {
        requests.push(this);
      }
      open() {}
      send() {}
      abort() {
        this.aborted = true;
        this.onabort?.();
        this.onloadend?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", Upload);
    const importing = uploadImportFiles({ workspaceId: "space", parentId: "block" }, [new File(["# Notes"], "notes.md")], () => {});
    const refused = expect(importing).rejects.toMatchObject({ status: 403 });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    refuse(404, "database", "block");
    await expect(api("/pages/database")).rejects.toMatchObject({ status: 404 });
    expect(requests[0]!.aborted).toBe(false);
    await expect(api("/pages/block")).rejects.toMatchObject({ status: 404 });
    expect(requests[0]!.aborted).toBe(true);
    await refused;
  });
});

describe("what else shows a refused resource", () => {
  it("puts away controls drawn before the loss, also when the access comes back", async () => {
    const own = captureContentAccess("database", "space");
    const [unnamed, open] = [captureContentAccess(), captureContentAccess("open", "space")];
    const before = route;
    refuse(404, "database");
    await expect(api("/databases/database")).rejects.toMatchObject({ status: 404 });
    route = before;
    await api("/pages/database");
    expect(captureContentAccess("database", "space")()).toBe(true);
    expect(own()).toBe(false);
    expect(unnamed()).toBe(false);
    expect(open()).toBe(true);
  });

  it("takes a save's answer as it is, and drops a row's when its database is refused", async () => {
    const [save, row] = [gate(), gate()];
    const before = route;
    route = (path, method, init) => (method === "POST" ? save.answer : path === "/databases/database/rows/row" ? row.answer : before(path, method, init));
    const saving = api("/pages", { method: "POST", body: { title: "New" } });
    const reading = api("/databases/database/rows/row");
    refuse(404, "database");
    await expect(api("/databases/database")).rejects.toMatchObject({ status: 404 });
    save.open(Response.json({ page: { id: "new", breadcrumb: [{ id: "database" }] } }));
    await expect(saving).resolves.toMatchObject({ page: { id: "new" } });
    expect(sent.filter((call) => call === "POST /pages")).toHaveLength(1);
    row.open(Response.json({ row: { id: "row" } }));
    await expect(reading).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(sent.filter((call) => call === "GET /databases/database/rows/row")).toHaveLength(1);
  });

  it("doesn't count a row's save as arrived when the row is refused meanwhile", async () => {
    const save = gate();
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? save.answer : before(path, method, init));
    const saving = api("/databases/database/rows/row", { method: "PATCH", body: { values: {} } });
    refuse(404, "row");
    await expect(api("/pages/row")).rejects.toMatchObject({ status: 404 });
    save.open(Response.json({ row: { id: "row" } }));
    await expect(saving).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("doesn't send a plugin's kept edit to a page that is refused while the plugin is checked", async () => {
    parkPageEdit("alice", "/pages/block", { icon: "🔔" }, "timer");
    const before = route;
    let checking = 0;
    route = (path, method, init) => {
      if (path === "/auth/workspaces/space/policy" && sent.at(-2) === "GET /pages/block") {
        checking++;
        invalidatePageAuthorization("block");
      }
      return before(path, method, init);
    };
    await flush(true);
    expect(checking).toBe(1);
    expect(sent.filter((call) => call.startsWith("PATCH"))).toEqual([]);
    expect(readJournal("alice").changes).toHaveLength(1);
    route = before;
    await flush(true);
    expect(sent).toContain("PATCH /pages/block");
  });

  it("asks again for a list from before the loss, and takes the resource out of the lists on screen", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    const list = [{ id: "open" }, { id: "database", title: "Birds" }];
    const favorites = new QueryObserver(qc, { queryKey: ["favorites"], queryFn: () => list, staleTime: Infinity });
    cleanups.push(favorites.subscribe(() => {}));
    qc.setQueryData(["pages", "gone"], list);
    qc.setQueryData(["page", "database"], detail("database"));
    await vi.waitFor(() => expect(favorites.getCurrentResult().data).toHaveLength(2));

    const late = gate();
    let answers = 0;
    const before = route;
    route = (path, method, init) =>
      path === "/favorites" ? (answers++ ? Response.json({ pages: [{ id: "open" }] }) : late.answer) : before(path, method, init);
    const old = api("/favorites");
    refuse(404, "database");
    await expect(api("/databases/database")).rejects.toMatchObject({ status: 404 });
    expect(qc.getQueryData(["favorites"])).toEqual([{ id: "open" }]);
    expect(qc.getQueryData(["pages", "gone"])).toBeUndefined();
    expect(qc.getQueryData(["page", "database"])).toBeUndefined();
    late.open(Response.json({ pages: list }));
    await expect(old).resolves.toEqual({ pages: [{ id: "open" }] });
    expect(answers).toBe(2);
  });

  it("no longer serves files whose place was read before a loss", async () => {
    expect(mayServeOfflineAsset("alice", "/attachments/file")).toBe(true);
    refuse(404, "other");
    await expect(api("/pages/other")).rejects.toMatchObject({ status: 404 });
    expect(mayServeOfflineAsset("alice", "/attachments/file")).toBe(false);
  });

  it("keeps an edit of a row whose database is refused, and leaves edits of the open page alone", async () => {
    await api("/pages/row");
    const save = gate();
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? save.answer : before(path, method, init));
    const saving = sendOrQueue("/databases/database/rows/row", { values: { name: "Typed" } });
    await vi.waitFor(() => expect(sent).toContain("PATCH /databases/database/rows/row"));
    route = before;
    refuse(404, "database");
    await expect(api("/databases/database")).rejects.toMatchObject({ status: 404 });
    save.open(Response.json({ row: { id: "row" } }));
    await expect(saving).resolves.toBeNull();
    expect(readJournal("alice")).toMatchObject({ heldPages: ["row"], changes: [{ path: "/databases/database/rows/row" }] });
  });

  it("goes on sending the open page's waiting edits", async () => {
    network.onLine = false;
    authorizationNetwork(false);
    await sendOrQueue("/pages/open", { title: "Typed offline" });
    network.onLine = true;
    authorizationNetwork(true);
    const session = gate();
    const before = route;
    let held = true;
    route = (path, method, init) => (path === "/auth/me" && held ? ((held = false), session.answer) : before(path, method, init));
    refuse(404, "database");
    const flushed = flush(true);
    await vi.waitFor(() => expect(held).toBe(false));
    await expect(api("/databases/database")).rejects.toMatchObject({ status: 404 });
    session.open(Response.json({ user: { id: "alice" } }));
    await flushed;
    expect(sent).toContain("PATCH /pages/open");
    expect(readJournal("alice").changes).toEqual([]);
  });

  it("a role lowered to reading fences an embedded page alone, and the open page with the app", async () => {
    const fences = watch();
    const embedded = fences.own("database");
    const before = route;
    route = (path, method, init) =>
      /^\/pages\/(database|open)$/.test(path) ? Response.json({ page: detail(path.split("/")[2]!, { role: "viewer" }) }) : before(path, method, init);
    await expect(api("/pages/database")).rejects.toMatchObject({ code: "offline_access_locked" });
    await expect(api<{ page: PageDetail }>("/pages/database")).resolves.toMatchObject({ page: { role: "viewer" } });
    expect(embedded).toHaveBeenCalledOnce();
    expect(authorizationGeneration()).toBe(fences.generation);
    await expect(api("/pages/open")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(authorizationGeneration()).toBe(fences.generation + 1);
  });

  it("shows a cell edit still on its way to nobody else once its account signed out", () => {
    const qc = new QueryClient();
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    const unanswered = { ...cellMutation(qc, "database"), mutationFn: () => new Promise<null>(() => {}) };
    void new MutationObserver(qc, unanswered).mutate({ rowId: "row", propId: "state", value: "unsent" });
    expect(pendingCells(qc, "database")).toHaveLength(1);
    endPolicySession();
    expect(pendingCells(qc, "database")).toEqual([]);
  });

  it("lets a key through that finds an unrelated loss, and stops clicks and keys in what was lost", async () => {
    const qc = new QueryClient();
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    vi.resetModules();
    const tab = await import("../src/lib/offline-authorization");
    tab.beginAuthorization("alice", false, false);
    const press = (type: string, lost: string, isConnected = true) => {
      tab.invalidatePageAuthorization(lost);
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "target", { value: { isConnected } });
      document.dispatchEvent(event);
      return !event.defaultPrevented;
    };
    expect(press("keydown", "database")).toBe(true);
    expect(press("beforeinput", "block")).toBe(true);
    expect(press("keydown", "third", false)).toBe(false);
    expect(press("click", "fourth")).toBe(false);
    expect(press("copy", "fifth")).toBe(false);
    expect(press("keydown", "open")).toBe(false);
    tab.endAuthorization();
  });
});

describe("a lock", () => {
  /** What the server says of a page from now on. */
  const answer = (id: string, more: object = {}) => {
    const before = route;
    route = (path, method, init) => (method === "GET" && path === `/pages/${id}` ? Response.json({ page: detail(id, more) }) : before(path, method, init));
  };
  const locked = { locked: true };
  const follow = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    return qc;
  };

  it("stops the editing of the open page and nothing else, until the unlock", async () => {
    const qc = follow();
    const page = new QueryObserver(qc, { queryKey: ["page", "open"], queryFn: async () => (await api<{ page: PageDetail }>("/pages/open")).page });
    const drawn: unknown[] = [];
    cleanups.push(page.subscribe(({ data }) => drawn.push(data)));
    await vi.waitFor(() => expect(page.getCurrentResult().data).toBeTruthy());
    qc.setQueryData(["pages", "space"], [{ id: "open" }]);
    const fences = watch();
    const own = fences.own("open");
    const reading = resourceGeneration("open");
    const mayCopy = captureContentAccess("open", "space");
    const elsewhere = gate();
    const before = route;
    route = (path, method, init) => (path === "/databases/database" ? elsewhere.answer : before(path, method, init));
    const other = api("/databases/database");
    answer("open", locked);
    drawn.length = 0;
    // Found by the editor's connection. The page view learns of it at once.
    await expect(verifyDraftAccess("alice", "open", false)).resolves.toMatchObject(locked);
    expect(mayUseDraft("open")).toBe(false);
    expect(own).toHaveBeenCalledExactlyOnceWith("open");
    await vi.waitFor(() => expect(page.getCurrentResult().data).toMatchObject(locked));

    const goesOn = () => {
      expect(authorizationGeneration()).toBe(fences.generation);
      expect(fences.app).not.toHaveBeenCalled();
      expect(resourceGeneration("open")).toBe(reading);
      expect(mayCopy()).toBe(true);
      expect(mayUseDraft("open", false)).toBe(true);
      expect(qc.getQueryData(["pages", "space"])).toEqual([{ id: "open" }]);
      expect(drawn.every(Boolean)).toBe(true);
    };
    goesOn();
    elsewhere.open(Response.json(blocks.database.ok));
    await expect(other).resolves.toEqual(blocks.database.ok);
    answer("open");
    await page.refetch();
    expect(mayUseDraft("open")).toBe(true);
    expect(own).toHaveBeenCalledOnce();
    goesOn();
  });

  it("isn't undone by an answer from before it, which is asked for again", async () => {
    const late = gate();
    const before = route;
    route = (path, method, init) => (path === "/pages/open" ? late.answer : before(path, method, init));
    const old = api<{ page: PageDetail }>("/pages/open");
    route = before;
    answer("open", locked);
    await api("/pages/open");
    late.open(Response.json({ page: detail("open") }));
    await expect(old).resolves.toMatchObject({ page: locked });
    expect(mayUseDraft("open")).toBe(false);
  });

  it("isn't undone by a check that was under way", async () => {
    const policies = gate();
    const before = route;
    let asked = false;
    route = (path, method, init) => {
      if (path === "/pages/open") asked = true;
      return asked && path === "/auth/workspaces/space/policy" ? policies.answer.then((response) => response.clone()) : before(path, method, init);
    };
    const check = verifyDraftAccess("alice", "open", true, undefined, true);
    const refused = expect(check).rejects.toBeTruthy();
    await vi.waitFor(() => expect(sent.at(-1)).toBe("GET /auth/workspaces/space/policy"));
    expect(recordPageAuthorization("open", "space", false, true)).toBe(true);
    policies.open(policy());
    await refused;
    expect(mayUseDraft("open")).toBe(false);
  });

  it.each([
    [
      "the role is lowered in the same moment",
      async () => {
        answer("open", { ...locked, role: "viewer" });
        await expect(verifyDraftAccess("alice", "open", false)).rejects.toBeTruthy();
      },
    ],
    ["nothing says that only a lock stops the editing", async () => expect(recordPageAuthorization("open", "space", false)).toBe(false)],
  ])("is not assumed: a loss when %s", async (_what, lose) => {
    const { app, generation } = watch();
    await lose();
    expect(app).toHaveBeenCalledOnce();
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(mayUseDraft("open")).toBe(false);
  });

  it("is a lock in the other tabs too, and a role lost since is a loss there", async () => {
    const fences = watch();
    const own = fences.own("open");
    vi.resetModules();
    const tab = await import("../src/lib/offline-authorization");
    tab.beginAuthorization("alice", false, false);
    expect(tab.recordPageAuthorization("open", "space", true, false)).toBe(true);
    expect(tab.recordPageAuthorization("open", "space", false, true)).toBe(true);
    expect(mayUseDraft("open")).toBe(false);
    expect(mayUseDraft("open", false)).toBe(true);
    expect(own).toHaveBeenCalledExactlyOnceWith("open");
    expect(authorizationGeneration()).toBe(fences.generation);
    expect(tab.recordPageAuthorization("open", "space", false, false)).toBe(false);
    expect(mayUseDraft("open")).toBe(false);
    expect(fences.app).toHaveBeenCalledOnce();
    expect(authorizationGeneration()).toBe(fences.generation + 1);
    tab.endAuthorization();
  });

  it.each([
    ["the role is lowered", () => answer("open", { ...locked, role: "viewer" })],
    ["the page moves to another space", () => answer("open", { ...locked, workspaceId: "elsewhere" })],
    ["the page is refused", () => refuse(404, "open")],
  ])("leaves a real loss as it was: %s while it is locked", async (_what, lose) => {
    const qc = follow();
    answer("open", locked);
    await api("/pages/open");
    qc.setQueryData(["pages", "space"], [{ id: "open" }]);
    const { app, generation } = watch();
    const mayCopy = captureContentAccess("open", "space");
    lose();
    await expect(api("/pages/open")).rejects.toBeTruthy();
    expect(authorizationGeneration()).toBe(generation + 1);
    expect(app).toHaveBeenCalledOnce();
    expect(mayCopy()).toBe(false);
    expect(qc.getQueryData(["pages", "space"])).toBeUndefined();
    expect(mayUseDraft("open")).toBe(false);
  });

  it("leaves an open PDF to be read, unless commenting was taken away", async () => {
    const { path, id, ok } = blocks.attachment;
    cleanups.push(holdOpenResource(id, ["open"]));
    const { app, generation } = watch();
    const before = route;
    const permissions = (role: string) => {
      route = (at, method, init) => (at === path ? Response.json({ ...ok, permissions: { role, canAnnotate: false } }) : before(at, method, init));
    };
    permissions("commenter");
    await api(path);
    expect(mayUseDraft(id)).toBe(false);
    expect(mayUseDraft(id, false)).toBe(true);
    expect(app).not.toHaveBeenCalled();
    permissions("viewer");
    await expect(api(path)).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(app).toHaveBeenCalledOnce();
    expect(authorizationGeneration()).toBe(generation + 1);
  });

  it("turns the page's connection into a reader's, opened again to edit, and a lowered role cuts it off", async () => {
    class Socket extends EventTarget {
      readyState = 0;
      close() {}
      send() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    const doc = new Y.Doc();
    const { provider, setEditable, destroy } = authorizedCollab("ws://nibloft.test/collab", "open", doc, "alice", true);
    cleanups.push(() => doc.destroy(), destroy);
    const socket = provider.configuration.websocketProvider;
    const cut = vi.spyOn(socket, "disconnect");
    const close = vi.fn();
    const token = provider.configuration.token as () => Promise<string>;
    answer("open", locked);
    await expect(token()).resolves.toBe("session");
    expect(cut).not.toHaveBeenCalled();
    socket.webSocket = { close } as unknown as typeof socket.webSocket;
    provider.authenticatedHandler("readonly");
    expect(close).not.toHaveBeenCalled();
    answer("open");
    await api("/pages/open");
    setEditable(true);
    expect(close).toHaveBeenCalledOnce();
    provider.authenticatedHandler("read-write");
    expect(close).toHaveBeenCalledOnce();
    answer("open", { role: "viewer" });
    await expect(token()).rejects.toThrow();
    expect(cut).toHaveBeenCalledOnce();
    socket.webSocket = null;
  });

  it("keeps the title being typed for the unlock, and neither itself nor a cell of a locked database", async () => {
    follow();
    await api("/pages/row");
    const saves: Record<string, ReturnType<typeof gate>> = { "/pages/open": gate(), "/pages/database": gate(), "/databases/database/rows/row": gate() };
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? saves[path]!.answer.then((response) => response.clone()) : before(path, method, init));
    const title = sendOrQueue("/pages/open", { title: "Typed" });
    const lock = sendOrQueue("/pages/database", { locked: true });
    const cell = sendOrQueue("/databases/database/rows/row", { values: { name: "Typed" } });
    await vi.waitFor(() => expect(sent.filter((call) => call.startsWith("PATCH"))).toHaveLength(3));
    answer("open", locked);
    answer("database", locked);
    await api("/pages/open");
    await api("/pages/database");
    saves["/pages/open"]!.open(Response.json({ error: "locked" }, { status: 423 }));
    saves["/pages/database"]!.open(Response.json({ page: detail("database", locked) }));
    saves["/databases/database/rows/row"]!.open(Response.json({ row: { id: "row" } }));
    await expect(title).resolves.toBeNull();
    await expect(lock).resolves.toMatchObject({ page: locked });
    await expect(cell).resolves.toMatchObject({ row: { id: "row" } });
    expect(readJournal("alice")).toMatchObject({ heldPages: ["open"], changes: [{ path: "/pages/open", body: { title: "Typed" } }] });
    route = (path, method, init) => (method === "PATCH" ? Response.json({ page: detail("open", { title: "Typed" }) }) : before(path, method, init));
    await api("/pages/open");
    await vi.waitFor(() => expect(readJournal("alice")).toMatchObject({ heldPages: [], changes: [] }));
    expect(sent.filter((call) => call === "PATCH /pages/open")).toHaveLength(2);
  });

  it("doesn't drop a waiting edit that it overtakes", async () => {
    network.onLine = false;
    authorizationNetwork(false);
    await sendOrQueue("/pages/open", { title: "Typed offline" });
    network.onLine = true;
    authorizationNetwork(true);
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? Response.json({ error: "locked" }, { status: 423 }) : before(path, method, init));
    await flush(true);
    expect(sent).toContain("PATCH /pages/open");
    expect(readJournal("alice")).toMatchObject({ heldPages: ["open"], changes: [{ body: { title: "Typed offline" } }] });
  });
});

describe("pointing at a page without opening it", () => {
  let qc: QueryClient;
  let warm: ReturnType<typeof createWarmer>;
  const list = () => (qc.getQueryData<{ id: string }[]>(["pages", "space"]) ?? []).map(({ id }) => id);
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    const pages = ["parent", "gone"].map((id) => ({ id, kind: "page", workspaceId: "space" }));
    qc.setQueryData(["pages", "space"], pages);
    const sidebar = new QueryObserver(qc, {
      queryKey: ["pages", "space"],
      queryFn: () => pages.filter(({ id }) => !hasPageAccessLoss(id)),
      staleTime: Infinity,
    });
    cleanups.push(sidebar.subscribe(() => {}));
    warm = createWarmer(qc);
    const before = route;
    route = (path, method, init) => (/\/(comments|backlinks)$/.test(path) ? Response.json({ threads: [], pages: [] }) : before(path, method, init));
  });
  const nothingHappened = async (fences: ReturnType<typeof watch>) => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fences.app).not.toHaveBeenCalled();
    expect(authorizationGeneration()).toBe(fences.generation);
    expect(list()).toEqual(["parent", "gone"]);
    expect(values.get("nibloft-offline-denied-pages:alice")).toBeUndefined();
  };
  /** Opens it as the page view does. */
  const open = (id: string) => {
    const view = new QueryObserver(qc, { ...pageQuery(id), meta: PAGE_VIEW });
    cleanups.push(view.subscribe(() => {}));
    return view;
  };

  it.each([403, 404])("that is refused with %i takes nothing away, and opening it does", async (status) => {
    refuse(status, "gone");
    const fences = watch();
    sent.length = 0;
    await warm("/page/gone");
    await nothingHappened(fences);
    // Not even the lists are asked for again.
    expect(sent.sort()).toEqual(["GET /pages/gone", "GET /pages/gone/backlinks", "GET /pages/gone/comments"]);

    const view = open("gone");
    await vi.waitFor(() => expect(view.getCurrentResult()).toMatchObject({ isError: true, error: { status } }));
    expect(list()).toEqual(["parent"]);
  });

  it("does so too when it is opened before the answer", async () => {
    const [answer, before] = [gate(), route];
    route = (path, method, init) => (path === "/pages/gone" ? answer.answer.then((response) => response.clone()) : before(path, method, init));
    const pointing = warm("/page/gone");
    const view = open("gone");
    answer.open(refusal(404));
    await pointing;
    await vi.waitFor(() => expect(view.getCurrentResult()).toMatchObject({ isError: true, error: { status: 404 } }));
    expect(list()).toEqual(["parent"]);
  });

  it("leaves a link that shows its title as it is, and what it shows is asked for again on opening", async () => {
    const link = new QueryObserver(qc, { ...pageQuery("gone"), staleTime: Infinity });
    cleanups.push(link.subscribe(() => {}));
    await vi.waitFor(() => expect(link.getCurrentResult().data).toBeTruthy());
    qc.setQueryData(pageQuery("gone").queryKey, (page) => page && { ...page }, { updatedAt: Date.now() - 60_000 });
    const drawn: unknown[] = [];
    // As React reads it: when told of a change, not what the change was.
    cleanups.push(
      link.subscribe(() => {
        const { data, isError } = link.getCurrentResult();
        drawn.push(!!data && !isError);
      }),
    );
    refuse(404, "gone");
    const fences = watch();
    await warm("/page/gone");
    await nothingHappened(fences);
    expect(drawn.every(Boolean)).toBe(true);
    expect(link.getCurrentResult()).toMatchObject({ isError: false, data: { id: "gone" } });

    const view = open("gone");
    await vi.waitFor(() => expect(view.getCurrentResult()).toMatchObject({ isError: true }));
    expect(list()).toEqual(["parent"]);
  });

  it("above the open one, with a lowered role or in another space, doesn't restart the app", async () => {
    await api("/pages/parent");
    const before = route;
    for (const change of [{ role: "viewer" }, { workspaceId: "elsewhere" }]) {
      route = (path, method, init) => (path === "/pages/parent" ? Response.json({ page: detail("parent", change) }) : before(path, method, init));
      const fences = watch();
      await warm("/page/parent");
      await nothingHappened(fences);
      expect(qc.getQueryData(["page", "parent"])).toBeUndefined();
    }
    const fences = watch();
    open("parent");
    await vi.waitFor(() => expect(fences.app).toHaveBeenCalled());
  });

  it("shared from a space the person isn't in doesn't restart the app, and is loaded ahead once that is known", async () => {
    const before = route;
    route = (path, method, init) =>
      path === "/auth/workspaces/foreign/policy"
        ? refusal(404)
        : /^\/pages\/shared\d$/.test(path)
          ? Response.json({ page: detail(path.split("/")[2]!, { workspaceId: "foreign" }) })
          : before(path, method, init);
    const fences = watch();
    sent.length = 0;
    await warm("/page/shared1");
    await nothingHappened(fences);
    expect(sent).not.toContain("GET /auth/workspaces/foreign/policy");
    await api("/pages/shared1").catch(() => {});
    await warm("/page/shared2");
    expect(qc.getQueryData(["page", "shared2"])).toMatchObject({ id: "shared2" });
  });

  it("without a network says nothing of it, and a refusal to answer now doesn't hold back the click", async () => {
    const before = route;
    route = (path, method, init) => (path.startsWith("/pages/gone") ? Promise.reject(new TypeError("Failed to fetch")) : before(path, method, init));
    const fences = watch();
    await warm("/page/gone");
    await nothingHappened(fences);
    expect(isOnline()).toBe(true);

    route = (path, method, init) =>
      path.startsWith("/pages/parent")
        ? Response.json({ error: "too_many_requests" }, { status: 429, headers: { "retry-after": "60" } })
        : before(path, method, init);
    await createWarmer(qc)("/page/parent");
    route = before;
    await expect(api("/pages/parent")).resolves.toBeTruthy();
  });
});

describe("the split view", () => {
  it.each(["other", "above"])("losing one side (%s refused) locks that side and leaves the other alone", async (id) => {
    cleanups.push(holdOpenResource("other", ["above"]), holdSplitView());
    await api("/pages/other");
    const fences = watch();
    const [open, other] = [fences.own("open"), fences.own("other")];
    const [here, there] = [resourceGeneration("open"), resourceGeneration("other")];
    const [late, save] = [gate(), gate()];
    const before = route;
    route = (path, method, init) => (method === "PATCH" ? save.answer : path === "/pages/other/comments" ? late.answer : before(path, method, init));
    const reading = api("/pages/other/comments");
    const saving = sendOrQueue("/pages/other", { title: "Typed" });
    await vi.waitFor(() => expect(sent).toContain("PATCH /pages/other"));
    refuse(404, id);
    await expect(api(`/pages/${id}`)).rejects.toMatchObject({ status: 404 });
    expect(other).toHaveBeenCalledOnce();
    expect(resourceGeneration("other")).not.toBe(there);
    late.open(Response.json({ threads: [] }));
    await expect(reading).rejects.toMatchObject({ code: "offline_access_locked" });
    // What was typed there waits in the browser.
    save.open(Response.json({ page: detail("other") }));
    await expect(saving).resolves.toBeNull();
    expect(readJournal("alice")).toMatchObject({ heldPages: ["other"], changes: [{ path: "/pages/other" }] });

    expect(open).not.toHaveBeenCalled();
    expect(fences.app).not.toHaveBeenCalled();
    expect(resourceGeneration("open")).toBe(here);
    expect(authorizationGeneration()).toBe(fences.generation);
  });
});
