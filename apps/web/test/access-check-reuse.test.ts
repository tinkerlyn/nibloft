import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { authorizedCollab } from "../src/editor/authorized-collab";
import { api, readAhead } from "../src/lib/api";
import {
  cancelClientPolicyReads,
  endPolicySession,
  pluginPolicy,
  refreshClientPolicy,
  renewClientPolicy,
  startPolicySession,
  storageChanged,
  trackWorkspacePolicy,
  waitForClientPolicy,
  watchPolicyAccess,
  workspacePluginDecision,
  workspacePolicy,
} from "../src/lib/client-policy";
import { verifyDraftAccess } from "../src/lib/draft-access";
import { refreshGrantAccess } from "../src/lib/live";
import { liveStream } from "../src/lib/live-stream";
import { claimOfflineData } from "../src/lib/offline";
import {
  accountAuthorization,
  authorizationGeneration,
  authorizationNetwork,
  hasPageAccessLoss,
  holdOpenResource,
  suspendAuthorization,
  workspaceAuthorization,
} from "../src/lib/offline-authorization";
import { keys, PAGE_VIEW, pageQuery } from "../src/lib/queries";
import { fileInfoQuery } from "../src/lib/reader";
import { readSessionInLanguage, watchSessionAccess } from "../src/lib/session";
import { changingSession } from "../src/lib/session-change";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
vi.mock("../src/plugins/registry", () => ({ dispatchPluginLive: () => {} }));

// What the web app asks the server again about access, and what it doesn't (docs/CLIENT-POLICY.md, "Whose answer it is").

const ACCOUNT = "GET /auth/me/policy";
const SPACE = "GET /auth/workspaces/space/policy";
const SIGNED_IN = "GET /auth/me";
const DISCOVERY = "GET /mobile/discovery";

type Reply = Response | Promise<Response>;
let route: (path: string, method: string) => Reply;
let sent: string[];
let cookie: string;
/** An older server says nothing of whose answer it is. */
let names: boolean;
let role: string;
let locked: boolean;
let space: string;
let cleanups: (() => void)[];
let page: EventTarget & { visibilityState: string };
let win: EventTarget;
const network = { onLine: true };

const refusal = (status: number) => Response.json({ error: "not_found" }, { status });
/** The wall clock alone: what a sleeping computer leaves of the browser's own clock. */
const sleepFor = (ms: number) => vi.setSystemTime(Date.now() + ms);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function gate() {
  let open!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => (open = resolve));
  return { answer, open };
}
function refuse(...ids: string[]) {
  const before = route;
  route = (path, method) => (ids.some((id) => path.split("/").includes(id)) ? refusal(404) : before(path, method));
}
/** The calls made by `run`. Which server it is is asked once in 30 seconds (server-identity.test.ts). */
async function calls(run: () => unknown) {
  await waitForClientPolicy();
  sent.length = 0;
  await run();
  await waitForClientPolicy();
  return sent.filter((call) => call !== DISCOVERY);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"], now: 1_800_000_000_000 });
  cleanups = [];
  sent = [];
  cookie = "alice";
  names = true;
  role = "editor";
  locked = false;
  space = "space";
  network.onLine = true;
  const values = new Map<string, string>();
  page = Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null, documentElement: { style: {} } });
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("location", { origin: "https://nibloft.test" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  route = (path, method) => {
    const answer = (data: object, checked = false) =>
      Response.json(data, { headers: { "Nibloft-Offline-Authorization": "disabled", ...(checked && names && { "nibloft-account": cookie }) } });
    if (path.endsWith("/policy")) return answer({ revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null }, true);
    if (path === "/auth/me") return answer({ user: { id: cookie, role: "member", locale: "en" } });
    if (path === "/mobile/discovery") return answer({ instanceId: "a".repeat(32) });
    if (path === "/databases/database") return answer({ database: { id: "database", rows: [] } });
    if (path === "/workspaces") return answer({ workspaces: [] });
    if (path === "/workspaces/space/pages" || path === "/pages/shared") return answer({ pages: [] });
    const id = /^\/pages\/([^/]+)$/.exec(path)?.[1];
    if (id) return answer({ page: { id, workspaceId: space, role, locked, breadcrumb: [] } }, true);
    throw new Error(`Unexpected ${method} ${path}`);
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = input.split("?")[0]!.slice("/api".length);
    const method = init?.method ?? "GET";
    sent.push(`${method} ${path}`);
    return route(path, method);
  });
  liveStream.connected = true;
  liveStream.since = Date.now() - 60_000;
  await claimOfflineData("alice");
});

afterEach(() => {
  for (const clean of cleanups.reverse()) clean();
  endPolicySession();
  liveStream.connected = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function watch(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  cleanups.push(() => qc.clear(), watchSessionAccess(qc));
  return qc;
}
function show(workspaceId: string) {
  let shown = true;
  const release = trackWorkspacePolicy(workspaceId);
  const leave = () => {
    if (shown) release();
    shown = false;
  };
  cleanups.push(leave);
  return leave;
}
/** A page of the space on screen: what is asked for as it opens, and the function that leaves it. */
async function openPage(id = "one") {
  await api(`/pages/${id}`);
  const leave = show("space");
  await waitForClientPolicy();
  return leave;
}
async function signedIn() {
  const qc = watch();
  startPolicySession("alice", false);
  await waitForClientPolicy();
  return { qc, leave: await openPage() };
}

describe("the next page of the same space", () => {
  it("asks for the page, and nothing else", async () => {
    const { leave } = await signedIn();
    await pass(29_000);
    expect(await calls(() => (leave(), openPage("two")))).toEqual(["GET /pages/two"]);
    expect(workspacePolicy("space")).toMatchObject({ revision: 1 });
  });

  it("asks who is signed in after each answer where the server doesn't say whose it is", async () => {
    names = false;
    const { leave } = await signedIn();
    expect(await calls(() => (leave(), openPage("two")))).toEqual(["GET /pages/two", SIGNED_IN]);
  });

  it("asks for a policy that got old with the page, not after it", async () => {
    const { leave } = await signedIn();
    await pass(31_000);
    const held = gate();
    const before = route;
    route = (path, method) => (path === "/pages/two" ? held.answer : before(path, method));
    sent.length = 0;
    leave();
    const opened = openPage("two");
    await vi.waitFor(() => expect(sent).toEqual(expect.arrayContaining(["GET /pages/two", SPACE])));
    held.open(await before("/pages/two", "GET"));
    await opened;
    expect(sent.filter((call) => call === SPACE)).toHaveLength(1);
  });

  it("keeps nothing of a space once its policy is old, or when it was never read", async () => {
    const { leave } = await signedIn();
    leave();
    expect(workspacePolicy("space")).toBeDefined();
    await pass(30_000);
    expect(workspacePolicy("space")).toBeUndefined();
    expect(await calls(() => refreshClientPolicy())).toEqual([ACCOUNT]);
    show("other")();
    expect(await calls(() => refreshClientPolicy())).toEqual([ACCOUNT]);
  });
});

const losses: [string, () => unknown][] = [
  ["30 seconds passed", () => pass(30_000)],
  ["the computer slept", () => sleepFor(30_000)],
  ["the clock was set back", () => sleepFor(-1_000)],
  ["the event stream is down", () => (liveStream.connected = false)],
  ["the event stream was interrupted", () => (liveStream.since = Date.now() + 1)],
  ["the app came back to the foreground", () => cancelClientPolicyReads()],
  ["what is stored changed", () => storageChanged()],
  ["another page was refused", () => (refuse("gone"), api("/pages/gone").catch(() => {}))],
  ["a database was refused", () => (refuse("database"), api("/databases/database").catch(() => {}))],
  [
    "another tab lost a page",
    async () => {
      vi.resetModules();
      const tab = await import("../src/lib/offline-authorization");
      tab.beginAuthorization("alice", false, false);
      tab.recordPageAuthorization("elsewhere", "space", true);
      tab.invalidatePageAuthorization("elsewhere");
      tab.endAuthorization();
    },
  ],
];

describe("a policy is asked for again", () => {
  it.each(losses)("by the next page once %s", async (_name, lose) => {
    const { leave } = await signedIn();
    leave();
    await lose();
    expect(await calls(() => openPage("two"))).toContain(SPACE);
  });

  it.each(losses)("by the editor's connection once %s", async (_name, lose) => {
    await signedIn();
    expect(await calls(() => verifyDraftAccess("alice", "one", true, undefined, "together"))).toEqual(["GET /pages/one"]);
    await lose();
    expect(await calls(() => verifyDraftAccess("alice", "one", true, undefined, "together"))).toEqual(expect.arrayContaining(["GET /pages/one", SPACE]));
  });

  it.each(["shown", "kept"])("at once by an access event, for a space that is %s", async (state) => {
    const { qc, leave } = await signedIn();
    if (state === "kept") leave();
    expect(await calls(() => refreshGrantAccess(qc))).toEqual(expect.arrayContaining([ACCOUNT, SPACE]));
  });

  it("and a space taken away meanwhile is lost, also when none of its pages is on screen", async () => {
    const { qc, leave } = await signedIn();
    leave();
    refuse("space");
    await calls(() => refreshGrantAccess(qc));
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(workspacePolicy("space")).toBeUndefined();
  });

  it("before anything shows from a kept one that no longer counts", async () => {
    const { leave } = await signedIn();
    leave();
    expect(workspacePluginDecision("space", "timer")).toBe("allowed");
    liveStream.connected = false;
    expect(workspacePolicy("space")).toBeUndefined();
    expect(workspacePluginDecision("space", "timer")).toBe("unknown");
    const held = gate();
    const before = route;
    route = (path, method) => (path.endsWith("/space/policy") ? held.answer : before(path, method));
    show("space");
    expect(workspacePolicy("space")).toBeUndefined();
    held.open(refusal(500));
    await waitForClientPolicy();
    expect(workspacePolicy("space")).toBeUndefined();
  });

  it("by the first page on screen, when an older answer was only used to admit it", async () => {
    await signedIn();
    space = "other";
    await api("/pages/moved");
    await pass(31_000);
    expect(await calls(() => show("other"))).toContain("GET /auth/workspaces/other/policy");
  });

  it("30 seconds after it was asked for, not after it was answered", async () => {
    const { leave } = await signedIn();
    const held = gate();
    const before = route;
    route = (path, method) => (path.endsWith("/space/policy") ? held.answer : before(path, method));
    const reading = refreshClientPolicy();
    await vi.waitFor(() => expect(sent).toContain(SPACE));
    await pass(3_000);
    held.open(await before("/auth/workspaces/space/policy", "GET"));
    await reading;
    route = before;
    await pass(28_000);
    expect(await calls(() => (leave(), openPage("two")))).toContain(SPACE);
  });

  // With an offline deadline, the answer itself can say that access has ended.
  const deadline = (left: number) => ({
    headers: { "nibloft-account": "alice", "Nibloft-Server-Time": String(Date.now()), "Nibloft-Offline-Authorized-Until": String(Date.now() + left) },
  });
  const policyUntil = (ended: string) => {
    const before = route;
    route = (path, method) =>
      path.endsWith("/policy")
        ? Response.json({ revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null }, deadline(path.endsWith(ended) ? 0 : 3_600_000))
        : before(path, method);
  };
  it("when its answer said that access has ended", async () => {
    policyUntil("/space/policy");
    watch();
    startPolicySession("alice", false);
    show("space");
    await waitForClientPolicy();
    expect(workspaceAuthorization("space")).toBe("locked");
    expect(await calls(() => refreshClientPolicy())).toContain(SPACE);
    expect(await calls(() => renewClientPolicy("space"))).toContain(SPACE);
  });

  it("after a suspension that found the account locked already", async () => {
    policyUntil("/me/policy");
    watch();
    startPolicySession("alice", false);
    show("space");
    await waitForClientPolicy();
    expect([accountAuthorization(), workspaceAuthorization("space")]).toEqual(["locked", "bounded"]);
    expect(await calls(() => renewClientPolicy("space"))).not.toContain(SPACE);
    suspendAuthorization(true);
    expect(await calls(() => renewClientPolicy("space"))).toContain(SPACE);
  });

  it("after a loss that came while it was being read", async () => {
    const { leave } = await signedIn();
    const held = gate();
    const before = route;
    route = (path, method) => (path.endsWith("/space/policy") ? held.answer : before(path, method));
    const reading = refreshClientPolicy();
    await vi.waitFor(() => expect(sent).toContain(SPACE));
    refuse("gone");
    await api("/pages/gone").catch(() => {});
    held.open(await before("/auth/workspaces/space/policy", "GET"));
    await reading;
    leave();
    expect(await calls(() => openPage("two"))).toContain(SPACE);
  });

  it.each<[string, () => unknown]>([
    ["the cookie changed", () => changingSession(async () => {})],
    ["the session ended", () => endPolicySession(true)],
  ])("by the next session, once %s", async (_name, end) => {
    const { leave } = await signedIn();
    leave();
    await end();
    expect(workspacePolicy("space")).toBeUndefined();
    startPolicySession("alice", false);
    expect(await calls(() => openPage("two"))).toContain(SPACE);
  });

  it("after the tab was suspended", async () => {
    const { leave } = await signedIn();
    leave();
    suspendAuthorization(true);
    expect(accountAuthorization()).toBe("locked");
    expect(workspacePolicy("space")).toBeUndefined();
    await expect(api("/pages/two")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(await calls(() => refreshClientPolicy())).toEqual(expect.arrayContaining([ACCOUNT, SPACE]));
  });
});

describe("an answer made for someone else", () => {
  it.each(["/pages/two", "/pages/two?offline-access=1"])("doesn't show, and ends the session (%s)", async (path) => {
    await signedIn();
    cookie = "bob";
    await expect(api(path)).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(pluginPolicy()).toBeUndefined();
  });

  it("isn't kept either for a page that is only pointed at", async () => {
    await signedIn();
    expect(
      await calls(() =>
        readAhead(
          () => true,
          () => api("/pages/two"),
        ),
      ),
    ).toEqual(["GET /pages/two"]);
    cookie = "bob";
    await expect(
      readAhead(
        () => true,
        () => api("/pages/three"),
      ),
    ).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(pluginPolicy()).toBeUndefined();
  });

  it("doesn't show either when the right person is signed in again by the time it is checked", async () => {
    await signedIn();
    const before = route;
    route = (path, method) => {
      cookie = path === "/pages/two" ? "bob" : "alice";
      return before(path, method);
    };
    await expect(api("/pages/two")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(sent).toContain(SIGNED_IN);
    expect(pluginPolicy()?.accountId).toBe("alice");
    await expect(api("/pages/three")).resolves.toMatchObject({ page: { id: "three" } });
  });

  it("doesn't show either beside an answer that says nothing of whose it is", async () => {
    await signedIn();
    const before = route;
    const held = gate();
    route = (path, method) => {
      if (path === "/auth/me") return held.answer.then((response) => response.clone());
      cookie = path === "/pages/two" ? "bob" : "alice";
      names = path !== "/pages/three";
      return before(path, method);
    };
    const foreign = expect(api("/pages/two")).rejects.toMatchObject({ code: "offline_access_locked" });
    await vi.waitFor(() => expect(sent).toContain(SIGNED_IN));
    const unnamed = api("/pages/three");
    await vi.waitFor(() => expect(sent).toContain("GET /pages/three"));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    cookie = "alice";
    held.open(await before("/auth/me", "GET"));
    await foreign;
    await expect(unnamed).resolves.toMatchObject({ page: { id: "three" } });
  });

  it.each([
    ["emptied", ""],
    ["repeated", "alice, alice"],
  ])("is told by asking who is signed in where a proxy %s the header", async (_name, header) => {
    await signedIn();
    const before = route;
    route = async (path, method) => {
      const response = await before(path, method);
      if (response.headers.has("nibloft-account")) response.headers.set("nibloft-account", header);
      return response;
    };
    expect(await calls(() => api("/pages/two"))).toEqual(["GET /pages/two", SIGNED_IN]);
    cookie = "bob";
    await expect(api("/pages/three")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(pluginPolicy()).toBeUndefined();
  });

  it("isn't taken for the space's policy, nor by the editor's connection", async () => {
    await signedIn();
    const lost = vi.fn();
    cleanups.push(watchPolicyAccess(lost, vi.fn()));
    cookie = "bob";
    await expect(verifyDraftAccess("alice", "one", true, undefined, "together")).rejects.toMatchObject({ code: "offline_access_locked" });
    await pass(31_000);
    route = (path) =>
      path.endsWith("/policy")
        ? Response.json({ revision: 9, instanceRevision: 1, features: {}, limits: {}, storage: null }, { headers: { "nibloft-account": "bob" } })
        : refusal(404);
    await refreshClientPolicy();
    expect(workspacePolicy("space")?.revision).not.toBe(9);
  });
});

/** The connection of a page's editor, with a socket that only pretends, and what it is asked to send. */
function editorOf(id: string, editing: boolean, aside = false) {
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      readyState = 0;
      close() {}
      send() {}
    },
  );
  const doc = new Y.Doc();
  const collab = authorizedCollab("ws://nibloft.test/collab", id, doc, "alice", editing, false, aside);
  cleanups.push(() => doc.destroy(), collab.destroy);
  const said = vi.spyOn(collab.provider, "sendStateless").mockImplementation(() => {});
  return { ...collab, token: collab.provider.configuration.token as () => Promise<string>, said };
}

describe("the editor's connection", () => {
  const connect = (editing = true) => verifyDraftAccess("alice", "one", editing, undefined, "together");

  it("asks for the page once it is open, and nothing else, each time it connects", async () => {
    await signedIn();
    const { token } = editorOf("one", true);
    for (let i = 0; i < 2; i++) {
      expect(
        await calls(async () => {
          await expect(token()).resolves.toBe("session");
        }),
      ).toEqual(["GET /pages/one"]);
    }
    role = "viewer";
    await expect(token()).rejects.toThrow();
  });

  it("is refused for the text of another account than the one signed in", async () => {
    await signedIn();
    await expect(verifyDraftAccess("bob", "one", false, undefined, "together")).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("asks for the page with the policies that are due, not after them", async () => {
    await signedIn();
    await pass(31_000);
    const held = gate();
    const before = route;
    route = (path, method) => (path.endsWith("/space/policy") ? held.answer : before(path, method));
    sent.length = 0;
    let done = false;
    const connected = connect().then(() => (done = true));
    await vi.waitFor(() => expect(sent).toEqual(expect.arrayContaining(["GET /pages/one", ACCOUNT, SPACE])));
    // It waits for them all the same.
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    held.open(await before("/auth/workspaces/space/policy", "GET"));
    await connected;
    expect(sent).not.toContain(SIGNED_IN);
  });

  it("goes through today's sequence with a server that doesn't say whose answer it is", async () => {
    names = false;
    await signedIn();
    const asked = await calls(connect);
    expect(asked.indexOf(SIGNED_IN)).toBe(0);
    expect(asked.indexOf(ACCOUNT)).toBeLessThan(asked.indexOf("GET /pages/one"));
    expect(asked.lastIndexOf(SPACE)).toBeGreaterThan(asked.indexOf("GET /pages/one"));
  });

  it("learns in that one read of a lowered role, a lock, a lost page and an ended session", async () => {
    await signedIn();
    locked = true;
    await expect(connect()).rejects.toMatchObject({ code: "offline_access_locked" });
    await expect(connect(false)).resolves.toMatchObject({ locked: true });
    locked = false;
    role = "viewer";
    await expect(connect()).rejects.toMatchObject({ code: "offline_access_locked" });
    role = "editor";
    await expect(connect()).resolves.toMatchObject({ role: "editor" });
    const before = route;
    refuse("one");
    await expect(connect()).rejects.toMatchObject({ status: 404 });
    route = before;
    await expect(connect()).resolves.toMatchObject({ id: "one" });
    route = () => Response.json({ error: "unauthorized" }, { status: 401 });
    await expect(connect()).rejects.toMatchObject({ status: 401 });
  });

  it("is refused when the space goes while the page is being read", async () => {
    await signedIn();
    await pass(31_000);
    const before = route;
    route = (path, method) => (path.endsWith("/space/policy") ? refusal(404) : before(path, method));
    await expect(connect()).rejects.toMatchObject({ code: "offline_access_locked" });
  });

  it("is refused for a page that was moved, until it is checked in its new space", async () => {
    await signedIn();
    show("other");
    await waitForClientPolicy();
    await pass(31_000);
    space = "other";
    await expect(connect()).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(await calls(connect)).toEqual(expect.arrayContaining(["GET /pages/one", "GET /auth/workspaces/other/policy"]));
  });

  it("leaves the checks before an upload as they were", async () => {
    await signedIn();
    expect(await calls(() => verifyDraftAccess("alice", "one", true))).toEqual(expect.arrayContaining([SIGNED_IN, ACCOUNT, SPACE, "GET /pages/one"]));
  });
});

// A page whose link is pointed at, or that was just left (src/editor/document-pool.ts).
describe("the connection of a page nobody looks at", () => {
  it("passes the checks of an open one, and says that nobody looks", async () => {
    await signedIn();
    await pass(31_000);
    const { token } = editorOf("two", false, true);
    const held = gate();
    const before = route;
    route = (path, method) => (path === "/pages/two" ? held.answer : before(path, method));
    sent.length = 0;
    const answer = token();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    // The policies that are due are asked for once the person is known to see the page.
    expect(sent).toEqual(["GET /pages/two"]);
    held.open(await before("/pages/two", "GET"));
    await expect(answer).resolves.toBe("aside");
    expect(sent).toEqual(expect.arrayContaining([ACCOUNT, SPACE]));
  });

  it("is refused without a word: only opening the page finds out that it is lost", async () => {
    await signedIn();
    await pass(31_000);
    const generation = authorizationGeneration();
    const { token, setAside } = editorOf("two", false, true);
    refuse("two");
    expect(await calls(() => expect(token()).rejects.toThrow())).toEqual(["GET /pages/two"]);
    expect(hasPageAccessLoss("two")).toBe(false);
    expect(authorizationGeneration()).toBe(generation);
    setAside(false);
    await expect(token()).rejects.toMatchObject({ status: 404 });
    expect(hasPageAccessLoss("two")).toBe(true);
  });

  it("counts as opened from the click on, also with its check under way", async () => {
    await signedIn();
    const { token, setAside } = editorOf("two", false, true);
    const held = gate();
    route = () => held.answer;
    const answer = token();
    setAside(false);
    held.open(refusal(404));
    await expect(answer).rejects.toMatchObject({ status: 404 });
    expect(hasPageAccessLoss("two")).toBe(true);
  });

  it("isn't asked for ahead where the server doesn't say whose answer it is", async () => {
    names = false;
    await signedIn();
    const { token } = editorOf("two", false, true);
    expect(await calls(() => expect(token()).rejects.toThrow())).toEqual([]);
  });

  it("shows nobody there, and tells the server when that changes", async () => {
    await signedIn();
    const { provider, token, setAside, said } = editorOf("two", false, true);
    expect(provider.awareness!.getLocalState()).toBeNull();
    // As a cursor would.
    provider.setAwarenessField("user", { name: "Alice" });
    expect(provider.awareness!.getLocalState()).toBeNull();
    await token();
    // Opened before the server let it in.
    setAside(false);
    expect(said).not.toHaveBeenCalled();
    provider.authenticatedHandler("read-write");
    expect(said.mock.calls).toEqual([["open"]]);
    provider.setAwarenessField("user", { name: "Alice" });
    expect(provider.awareness!.getLocalState()).toEqual({ user: { name: "Alice" } });
    setAside(true);
    expect(provider.awareness!.getLocalState()).toBeNull();
    expect(said.mock.calls).toEqual([["open"], ["aside"]]);
    // Not twice, and as part of the token when it connects again.
    provider.authenticatedHandler("read-write");
    expect(said).toHaveBeenCalledTimes(2);
    setAside(false);
    await expect(token()).resolves.toBe("session");
  });

  describe("once it is opened, with its text there already", () => {
    const shown = async () => {
      await signedIn();
      const editor = editorOf("two", false, true);
      await editor.token();
      editor.provider.isSynced = true;
      const line = editor.provider.configuration.websocketProvider.webSocket as { readyState: number };
      line.readyState = 1;
      const lost = vi.fn();
      editor.provider.on("close", lost);
      return { ...editor, line, lost };
    };

    it("checks who is signed in and the page, as a new connection does, and stays", async () => {
      const { setAside, isLive, lost } = await shown();
      expect(await calls(() => setAside(false))).toEqual(["GET /pages/two"]);
      expect(await calls(() => setAside(true))).toEqual([]);
      expect(isLive()).toBe(true);
      expect(lost).not.toHaveBeenCalled();
    });

    it("doesn't count from the moment the server closes its connection", async () => {
      const { isLive, line } = await shown();
      expect(isLive()).toBe(true);
      line.readyState = 2;
      expect(isLive()).toBe(false);
    });

    it("sends nothing more after the answer that someone else is signed in", async () => {
      const { setAside, isLive, lost, token } = await shown();
      cookie = "bob";
      setAside(false);
      await vi.waitFor(() => expect(lost).toHaveBeenCalled());
      expect(isLive()).toBe(false);
      await expect(token()).rejects.toThrow();
    });

    it("closes a page that was lost, and leaves a newer connection alone", async () => {
      const { setAside, isLive, lost, token } = await shown();
      const held = gate();
      const before = route;
      route = () => held.answer;
      setAside(false);
      route = before;
      await token();
      held.open(Response.json({ error: "unavailable" }, { status: 503 }));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(lost).not.toHaveBeenCalled();
      setAside(true);
      refuse("two");
      setAside(false);
      await vi.waitFor(() => expect(hasPageAccessLoss("two")).toBe(true));
      expect(isLive()).toBe(false);
    });
  });

  it("has no copy on this device", async () => {
    await signedIn();
    const { copy, setEditable, setAside } = editorOf("one", false, true);
    const openCopy = vi.fn();
    vi.stubGlobal("indexedDB", { open: () => (openCopy(), {}) });
    setEditable(true);
    expect(copy(true)).toBeNull();
    expect(openCopy).not.toHaveBeenCalled();
    setAside(false);
    setEditable(true);
    expect(copy(true)).not.toBeNull();
    expect(openCopy).toHaveBeenCalledOnce();
  });
});

describe("a return to the tab", () => {
  const LISTS = ["GET /workspaces", "GET /workspaces/space/pages", "GET /pages/shared"];
  async function shown() {
    const qc = watch();
    const list = (queryKey: readonly unknown[], path: string) => ({ queryKey, queryFn: () => api(path), staleTime: 300_000 });
    const queries = [
      { queryKey: ["me"], queryFn: () => readSessionInLanguage() },
      list(keys.workspaces, "/workspaces"),
      list(keys.pages("space"), "/workspaces/space/pages"),
      list(keys.shared, "/pages/shared"),
      { ...pageQuery("one"), meta: PAGE_VIEW },
      pageQuery("linked"),
    ];
    for (const query of queries) {
      const observer = new QueryObserver(qc, query as never);
      cleanups.push(observer.subscribe(() => {}));
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeTruthy());
    }
    show("space");
    await waitForClientPolicy();
    return qc;
  }
  const look = (visibilityState: string) => {
    page.visibilityState = visibilityState;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  async function back(qc: QueryClient, extra?: () => void) {
    sent.length = 0;
    look("visible");
    extra?.();
    await vi.waitFor(() => expect(sent).toContain(SPACE));
    // Until the last of them has been answered.
    for (let quiet = 0; quiet < 20; quiet++) {
      if (qc.isFetching()) quiet = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return [...sent];
  }

  it("asks who is signed in, for each policy once and for what is due by its own rule", async () => {
    const qc = await shown();
    look("hidden");
    await pass(11_000);
    const asked = await back(qc);
    for (const call of [SIGNED_IN, ACCOUNT, SPACE, DISCOVERY, "GET /pages/one", "GET /pages/linked"])
      expect(asked.filter((other) => other === call)).toHaveLength(1);
    for (const list of LISTS) expect(asked).not.toContain(list);
  });

  it("asks for the page on screen however short it was", async () => {
    const qc = await shown();
    look("hidden");
    await pass(1_000);
    const asked = await back(qc);
    expect(asked).toEqual(expect.arrayContaining([SIGNED_IN, ACCOUNT, SPACE, "GET /pages/one"]));
    expect(asked).not.toContain("GET /pages/linked");
  });

  it("asks for the open file, which nothing else would", async () => {
    const qc = await shown();
    const before = route;
    const info = { file: { id: "file" }, page: { id: "one" }, workspace: { id: "space" }, permissions: { canAnnotate: true } };
    route = (path, method) => (path === "/attachments/file/info" ? Response.json(info, { headers: { "nibloft-account": cookie } }) : before(path, method));
    const file = new QueryObserver(qc, fileInfoQuery("file"));
    cleanups.push(file.subscribe(() => {}));
    await vi.waitFor(() => expect(file.getCurrentResult().data).toBeTruthy());
    look("hidden");
    await pass(1_000);
    expect(await back(qc)).toContain("GET /attachments/file/info");
  });

  it.each<[string, () => unknown]>([
    ["the stream is down", () => (liveStream.connected = false)],
    ["the stream was interrupted meanwhile", () => (liveStream.since = Date.now() + 1)],
    ["it was hidden for more than a minute", () => pass(50_001)],
    ["the computer slept", () => sleepFor(2_000)],
    ["the network was gone meanwhile", () => win.dispatchEvent(new Event("offline"))],
    ["the browser froze the tab meanwhile", () => page.dispatchEvent(new Event("freeze"))],
  ])("asks for everything again when %s", async (_name, happen) => {
    const qc = await shown();
    look("hidden");
    await pass(10_000);
    await happen();
    authorizationNetwork(true);
    expect(await back(qc)).toEqual(expect.arrayContaining([SIGNED_IN, ACCOUNT, SPACE, "GET /pages/one", ...LISTS]));
  });

  it("asks for everything when the network comes back during it", async () => {
    const qc = await shown();
    look("hidden");
    await pass(1_000);
    expect(await back(qc, () => win.dispatchEvent(new Event("online")))).toEqual(expect.arrayContaining(LISTS));
  });

  it("asks for everything when the stream goes down during it", async () => {
    const qc = await shown();
    look("hidden");
    await pass(1_000);
    expect(await back(qc, () => (liveStream.connected = false))).toEqual(expect.arrayContaining(LISTS));
  });

  it("asks for everything when it was never hidden, as after a page kept by the browser", async () => {
    const qc = await shown();
    expect(await back(qc)).toEqual(expect.arrayContaining(LISTS));
  });

  it("learns that the space, the page or the session is gone", async () => {
    const qc = await shown();
    cleanups.push(holdOpenResource("one", []));
    look("hidden");
    refuse("space");
    await back(qc);
    expect(workspaceAuthorization("space")).toBe("unavailable");
    expect(qc.getQueryData(keys.pages("space"))).toBeUndefined();
  });
});

describe("a cold start", () => {
  it("asks for the policy and the server with the session, and uses them once", async () => {
    watch();
    const held = gate();
    const before = route;
    route = (path, method) => (path === "/auth/me" ? held.answer : before(path, method));
    const reading = readSessionInLanguage();
    await vi.waitFor(() => expect(sent).toEqual(expect.arrayContaining([SIGNED_IN, ACCOUNT, DISCOVERY])));
    expect(pluginPolicy()).toBeUndefined();
    held.open(await before("/auth/me", "GET"));
    await expect(reading).resolves.toMatchObject({ id: "alice" });
    expect(sent.toSorted()).toEqual([SIGNED_IN, ACCOUNT, DISCOVERY].toSorted());
    expect(accountAuthorization()).toBe("legacy");
    expect(await calls(() => refreshClientPolicy())).toEqual([ACCOUNT]);
  });

  it.each<[string, () => unknown]>([
    ["the server doesn't say whose it is", () => (names = false)],
    ["it was made for someone else", () => (cookie = "bob")],
    ["it failed", () => (route = ((before) => (path: string, method: string) => (path.endsWith("/policy") ? refusal(500) : before(path, method)))(route))],
  ])("asks for the policy after the session when %s", async (_name, change) => {
    watch();
    const before = route;
    await change();
    const held = gate();
    const changed = route;
    route = (path, method) => (path === "/auth/me" ? held.answer : changed(path, method));
    const reading = readSessionInLanguage();
    await vi.waitFor(() => expect(sent).toContain(ACCOUNT));
    await new Promise((resolve) => setImmediate(resolve));
    cookie = "alice";
    route = before;
    held.open(await before("/auth/me", "GET"));
    await expect(reading).resolves.toMatchObject({ id: "alice" });
    expect(sent.filter((call) => call === ACCOUNT)).toHaveLength(2);
    expect(accountAuthorization()).toBe("legacy");
  });

  it.each<[string, () => unknown]>([
    ["is too old", () => pass(4_000)],
    ["is from before the cookie changed", () => changingSession(async () => {})],
  ])("doesn't use one that %s", async (_name, happen) => {
    watch();
    const held = gate();
    const before = route;
    route = (path, method) => (path === "/auth/me" ? held.answer : before(path, method));
    void readSessionInLanguage().catch(() => {});
    await vi.waitFor(() => expect(sent).toContain(ACCOUNT));
    await happen();
    startPolicySession("alice", false);
    await waitForClientPolicy();
    expect(sent.filter((call) => call === ACCOUNT)).toHaveLength(2);
    held.open(refusal(500));
  });

  it("that got no policy opens at the next check of the session, once the server has answered", async () => {
    watch();
    const before = route;
    route = (path, method) => (path.endsWith("/policy") ? refusal(500) : before(path, method));
    await readSessionInLanguage();
    expect(accountAuthorization()).toBe("unknown");
    // Still no answer: still locked.
    expect(await calls(() => readSessionInLanguage())).toEqual([SIGNED_IN, ACCOUNT]);
    expect(accountAuthorization()).toBe("unknown");
    await expect(api("/pages/one")).rejects.toMatchObject({ code: "offline_access_locked" });
    route = before;
    await readSessionInLanguage();
    expect(accountAuthorization()).toBe("legacy");
    await expect(api("/pages/one")).resolves.toMatchObject({ page: { id: "one" } });
    // From then on, that check asks for nothing else.
    expect(await calls(() => readSessionInLanguage())).toEqual([SIGNED_IN]);
  });

  it("from the offline copy shows the open page once the server has confirmed the session, and not before", async () => {
    const qc = watch();
    const before = route;
    route = (path, method) =>
      path === "/auth/me"
        ? Response.json({ user: { id: "alice", role: "member", locale: "en" } }, { headers: { "x-nibloft-offline": "1" } })
        : before(path, method);
    await readSessionInLanguage();
    const one = new QueryObserver(qc, { ...pageQuery("one"), meta: PAGE_VIEW, retry: false });
    cleanups.push(one.subscribe(() => {}));
    await vi.waitFor(() => expect(one.getCurrentResult().error).toMatchObject({ code: "offline_access_locked" }));
    expect(one.getCurrentResult().data).toBeUndefined();
    route = before;
    await readSessionInLanguage();
    await vi.waitFor(() => expect(one.getCurrentResult().data).toMatchObject({ id: "one" }));
  });

  it("stays locked at each check of the session while another server answers", async () => {
    watch();
    await readSessionInLanguage();
    await api("/pages/one");
    const before = route;
    route = (path, method) => (path === "/mobile/discovery" ? Response.json({ instanceId: "b".repeat(32) }) : before(path, method));
    await pass(31_000);
    await expect(api("/pages/one")).rejects.toMatchObject({ code: "offline_access_locked" });
    expect(accountAuthorization()).toBe("locked");
    for (let i = 0; i < 2; i++) {
      await pass(31_000);
      expect(await calls(() => readSessionInLanguage())).toContain(ACCOUNT);
      expect(accountAuthorization()).toBe("locked");
    }
  });

  it("asks for nothing early where nobody has signed in", async () => {
    localStorage.removeItem("nibloft-offline-user");
    const { expectsSession } = await import("../src/lib/offline");
    expect(expectsSession()).toBe(false);
    route = () => Response.json({ error: "unauthorized" }, { status: 401 });
    await expect(readSessionInLanguage()).resolves.toBeNull();
    expect(sent).toEqual([SIGNED_IN]);
  });
});
