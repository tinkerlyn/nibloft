import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadAuthority } from "../src/editor/upload-access";
import { api } from "../src/lib/api";
import { endPolicySession, refreshClientPolicy, startPolicySession, waitForClientPolicy } from "../src/lib/client-policy";
import { accountAuthorization, authorizationGeneration, pageAuthorization } from "../src/lib/offline-authorization";
import { forgetServerIdentity, isWaitingForServer, readServerIdentity } from "../src/lib/server-identity";
import { watchSessionAccess } from "../src/lib/session";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const [here, elsewhere] = ["a".repeat(32), "b".repeat(32)];
const network = { onLine: true };
let window: EventTarget;
let values: Map<string, string>;
let discovery: () => Response | Promise<Response>;
let asked = 0;
let clock = Date.parse("2026-12-25T10:00:00Z");
let cleanups: (() => void)[];

const read = (fresh = false) => readServerIdentity(AbortSignal.timeout(60_000), fresh);
const tooMany = (seconds: number) =>
  Response.json({ error: "too_many_requests", retryAfterSeconds: seconds }, { status: 429, headers: { "retry-after": String(seconds) } });

beforeEach(() => {
  // A pause asked for in one test is over in the next.
  vi.useFakeTimers({ now: (clock += 3_600_000) });
  cleanups = [];
  asked = 0;
  values = new Map();
  window = new EventTarget();
  network.onLine = true;
  discovery = () => Response.json({ instanceId: here });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: {} }));
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("location", { origin: "https://nibloft.test" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal("fetch", async (input: string) => {
    const path = input.split("?")[0];
    if (path === "/api/mobile/discovery") {
      asked++;
      return discovery();
    }
    if (path === "/api/auth/me") return Response.json({ user: { id: "alice" } });
    if (path!.endsWith("/policy"))
      return Response.json(
        { revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null },
        { headers: { "Nibloft-Offline-Authorization": "disabled" } },
      );
    const page = /^\/api\/pages\/([^/]+)$/.exec(path!)?.[1];
    if (page) return Response.json({ page: { id: page, workspaceId: "space", role: "editor", locked: false, breadcrumb: [], pageType: null } });
    throw new Error(`Unexpected ${input}`);
  });
  forgetServerIdentity();
});

afterEach(() => {
  for (const clean of cleanups.reverse()) clean();
  endPolicySession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("which server answers", () => {
  it("is asked once for everyone who needs it at the same time and shortly after", async () => {
    await expect(Promise.all([read(), read(), read(true)])).resolves.toEqual([here, here, here]);
    await vi.advanceTimersByTimeAsync(29_000);
    await expect(read()).resolves.toBe(here);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    discovery = () => Response.json({ instanceId: elsewhere });
    await expect(read()).resolves.toBe(elsewhere);
    expect(asked).toBe(2);
  });

  it("is asked again for kept annotations and uploads, after a lost connection and for another session", async () => {
    await read();
    discovery = () => Response.json({ instanceId: elsewhere });
    await expect(read(true)).resolves.toBe(elsewhere);
    discovery = () => Response.json({ instanceId: here });
    await expect(read()).resolves.toBe(elsewhere);
    forgetServerIdentity();
    await expect(read()).resolves.toBe(here);
    values.set("nibloft-session-change", "another-session");
    await read();
    expect(asked).toBe(4);
  });

  it("isn't kept from before a lost connection", async () => {
    let open!: (response: Response) => void;
    discovery = () => new Promise((resolve) => (open = resolve));
    const before = read();
    await vi.advanceTimersByTimeAsync(0);
    forgetServerIdentity();
    const answer = open;
    discovery = () => Response.json({ instanceId: elsewhere });
    await expect(read()).resolves.toBe(elsewhere);
    answer(Response.json({ instanceId: here }));
    await expect(before).resolves.toBe(here);
    await expect(read()).resolves.toBe(elsewhere);
  });

  it.each([
    ["has none", () => Response.json({}, { status: 404 }), null],
    ["has mobile access off", () => Response.json({ error: "mobile_unavailable" }, { status: 503 }), null],
    ["sends something else", () => Response.json({ instanceId: "<html>" }), null],
  ])("may stay unknown when it %s", async (_case, reply, id) => {
    discovery = reply;
    await expect(read()).resolves.toBe(id);
  });

  it("isn't guessed from an error or an offline copy", async () => {
    discovery = () => Response.json({}, { status: 500 });
    await expect(read()).rejects.toMatchObject({ status: 500 });
    discovery = () => Response.json({ instanceId: here }, { headers: { "x-nibloft-offline": "1" } });
    await expect(read()).rejects.toMatchObject({ code: "offline" });
  });
});

describe("a server that asks for a pause", () => {
  it("is asked again when the pause is over, once for everyone, and not before", async () => {
    discovery = () => tooMany(20);
    const answers = Promise.all([read(), read(true)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isWaitingForServer()).toBe(true);
    discovery = () => Response.json({ instanceId: here });
    await vi.advanceTimersByTimeAsync(19_900);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(answers).resolves.toEqual([here, here]);
    expect(asked).toBe(2);
    expect(isWaitingForServer()).toBe(false);
  });

  it("is still the one it said it was just before", async () => {
    await read();
    discovery = () => tooMany(50);
    const fresh = read(true);
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(read()).resolves.toBe(here);
    expect(asked).toBe(2);
    discovery = () => Response.json({ instanceId: here });
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(fresh).resolves.toBe(here);
  });

  it("holds up nobody longer than they can wait", async () => {
    discovery = () => tooMany(50);
    const upload = new AbortController();
    const answer = readServerIdentity(upload.signal, true);
    await vi.advanceTimersByTimeAsync(0);
    upload.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    discovery = () => Response.json({ instanceId: here });
    await vi.advanceTimersByTimeAsync(51_000);
    await vi.waitFor(() => expect(isWaitingForServer()).toBe(false));
  });

  it("doesn't take access away: the open page goes on, and access is confirmed after the pause", async () => {
    const qc = new QueryClient();
    cleanups.push(() => qc.clear(), watchSessionAccess(qc));
    startPolicySession("alice", false);
    await waitForClientPolicy();
    await api("/pages/open");
    const generation = authorizationGeneration();
    const before = asked;
    window.dispatchEvent(new Event("online"));
    discovery = () => tooMany(30);
    forgetServerIdentity();
    void refreshClientPolicy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isWaitingForServer()).toBe(true);
    expect(authorizationGeneration()).toBe(generation);
    expect(accountAuthorization()).not.toBe("locked");
    expect(pageAuthorization("open")).toBe(true);
    discovery = () => Response.json({ instanceId: here });
    await vi.advanceTimersByTimeAsync(25_000);
    await vi.waitFor(() => expect(isWaitingForServer()).toBe(false));
    await expect(api("/pages/open")).resolves.toMatchObject({ page: { id: "open" } });
    expect(authorizationGeneration()).toBe(generation);
    expect(asked - before).toBeLessThan(6);
  });
});

it("isn't kept for the next session, which can be on another server at the same address", async () => {
  const qc = new QueryClient();
  cleanups.push(() => qc.clear(), watchSessionAccess(qc));
  startPolicySession("alice", false);
  await waitForClientPolicy();
  endPolicySession();
  discovery = () => Response.json({ instanceId: elsewhere });
  await expect(read()).resolves.toBe(elsewhere);
  expect(asked).toBe(2);
});

it("is read again as soon as the pause is over when a session started in it", async () => {
  // Node's own timers don't follow the test's clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("", "TimeoutError")), ms);
    return controller.signal;
  });
  cleanups.push(() => vi.restoreAllMocks());
  const qc = new QueryClient();
  cleanups.push(() => qc.clear(), watchSessionAccess(qc));
  let policies = 0;
  const plain = fetch;
  vi.stubGlobal("fetch", (input: string) => {
    if (input.includes("/auth/me/policy")) policies++;
    return plain(input);
  });
  discovery = () => tooMany(20);
  startPolicySession("alice", false);
  await vi.advanceTimersByTimeAsync(15_000);
  const before = policies;
  discovery = () => Response.json({ instanceId: here });
  await vi.advanceTimersByTimeAsync(6_000);
  await vi.waitFor(() => expect(policies).toBeGreaterThan(before));
  expect(asked).toBe(2);
});

it("is asked once while a session starts and pages are opened, and afresh for an upload", async () => {
  const qc = new QueryClient();
  cleanups.push(() => qc.clear(), watchSessionAccess(qc));
  startPolicySession("alice", false);
  await waitForClientPolicy();
  for (const id of ["one", "two", "three", "four"]) await api(`/pages/${id}`);
  await refreshClientPolicy();
  expect(asked).toBe(1);
  await uploadAuthority("alice", "one", undefined, new AbortController().signal);
  expect(asked).toBe(2);
  window.dispatchEvent(new Event("offline"));
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(100);
  expect(asked).toBe(3);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(100);
  expect(asked).toBe(4);
  // The connection failed without the browser saying so.
  const plain = fetch;
  vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
  await expect(api("/pages/one")).rejects.toMatchObject({ code: "offline" });
  vi.stubGlobal("fetch", plain);
  await api("/pages/one");
  expect(asked).toBe(5);
});
