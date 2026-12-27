import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import type { FunctionComponent } from "react";
// @ts-expect-error The built-in plugin is shipped as a JavaScript module.
import { activate as activateTimer } from "../../server/plugins/timer/client.js";
import { endPolicySession, refreshClientPolicy, startPolicySession, trackWorkspacePolicy, waitForClientPolicy } from "../src/lib/client-policy";
import { api } from "../src/lib/api";
import { moduleOn } from "../src/lib/modules";
import { changingSession } from "../src/lib/session-change";
import { invalidatePageAuthorization, invalidateWorkspaceAuthorization } from "../src/lib/offline-authorization";
import {
  activateClient, appWidgets, blockRenderer, capturePluginAccess, embedProviders, fileCellSources, fileSources, loadPlugins, pluginActions, pluginSidebarItems, selectionMenus, setEnabledPlugins, subscribeToAppPlugins,
  type ClientPluginApi, type PluginFileCellContext,
} from "../src/plugins/registry";

const auth = vi.hoisted(() => ({ id: "" }));
const pluginRoot = vi.hoisted(() => ({ render: vi.fn(), unmount: vi.fn() }));
vi.mock("react-dom/client", () => ({ createRoot: () => pluginRoot }));
vi.mock("../src/lib/session", () => ({
  getSessionUser: () => (auth.id ? { id: auth.id, name: auth.id, role: "member" } : null),
  useSession: vi.fn(),
}));
vi.mock("../src/components/ui", () => ({ Modal: () => null, Button: () => null }));

const storage = new Map<string, string>();
const readLocal = vi.fn((key: string) => storage.get(key) ?? null);
const network = { onLine: true };
const fetchMock = vi.fn<typeof fetch>();
const policyResponse = (plugins: boolean) => Response.json({ revision: 1, instanceRevision: 1, features: { plugins }, limits: {}, storage: null });
const catalog = (enabled: boolean, clientUrl: string | null = null) =>
  Response.json({ plugins: [{ id: "timer", enabled, clientUrl, formulaFunctions: [] }] });
const me = "/api/auth/me/policy";
const list = "/api/plugins";
const state = "/api/plugins/timer/state";
let sdk: ClientPluginApi;

async function signIn(id: string) {
  auth.id = id;
  startPolicySession(id, false);
  await waitForClientPolicy();
  await loadPlugins();
  await activateClient({ id: "timer" }, (client) => {
    sdk = client;
    activateTimer(client);
  });
}

beforeEach(() => {
  storage.clear();
  readLocal.mockClear();
  fetchMock.mockReset();
  network.onLine = true;
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("localStorage", {
    getItem: readLocal,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", fetchMock);
  storage.set("nibloft-timer:alice:snapshot", JSON.stringify({ state: { status: "running", mode: "stopwatch", runningSince: Date.now() - 15_000 } }));
});

afterEach(() => {
  auth.id = "";
  endPolicySession();
  setEnabledPlugins([]);
  vi.unstubAllGlobals();
});

it("removes Timer contributions as soon as a personal write is denied, then restores them after policy refresh", async () => {
  let answerPolicy!: (reply: Response) => void;
  let signingIn = true;
  fetchMock.mockImplementation(async (url) => {
    if (url === list) return catalog(true);
    if (url === state) return Response.json({ error: "plugins_off", message: "Other locale" }, { status: 403 });
    if (signingIn) return policyResponse(true);
    return new Promise((resolve) => {
      answerPolicy = resolve;
    });
  });
  await signIn("alice");
  signingIn = false;
  const cachedAction = pluginActions().find(({ id }) => id === "plugin:timer:open")!;
  const widget = appWidgets()[0]![1] as FunctionComponent;
  const badge = pluginSidebarItems()[0]![1].Badge as FunctionComponent;
  expect(widget({})).toBeTruthy();
  expect(badge({})).toBeTruthy();

  await expect(sdk.fetch("/state", { method: "PUT", body: {}, acceptConflict: true })).rejects.toMatchObject({
    code: "plugins_off",
    message: t("policy.pluginsOff"),
  });
  expect(appWidgets()).toEqual([]);
  expect(pluginSidebarItems()).toEqual([]);
  expect(pluginActions()).toEqual([]);
  expect(widget({})).toBeNull();
  expect(badge({})).toBeNull();
  await cachedAction.run();
  expect(storage.has("nibloft-timer:alice:snapshot")).toBe(true);

  answerPolicy(policyResponse(false));
  await waitForClientPolicy();
  const recovered = refreshClientPolicy();
  await Promise.resolve();
  answerPolicy(policyResponse(true));
  await recovered;
  expect(appWidgets()).toHaveLength(1);
  expect(pluginActions().some(({ id }) => id === "plugin:timer:stop")).toBe(true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([me, list, state, me, me]);
});

it("keeps a learned denial across an offline restart and only reads the current account's cache", async () => {
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(false)));
  await signIn("alice");
  expect(appWidgets()).toEqual([]);
  endPolicySession();
  network.onLine = false;
  fetchMock.mockImplementation(async () => {
    const cached = catalog(true);
    cached.headers.set("x-nibloft-offline", "1");
    return cached;
  });
  auth.id = "alice";
  startPolicySession("alice", false, true);
  await expect(api("/plugins")).rejects.toMatchObject({ code: "offline_access_locked" });
  expect(appWidgets()).toEqual([]);
  expect(pluginActions()).toEqual([]);
  expect(readLocal).not.toHaveBeenCalledWith("nibloft-timer:alice:snapshot");

  await changingSession(async () => {});
  expect(appWidgets()).toEqual([]);
  readLocal.mockClear();
  network.onLine = true;
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(true)));
  await signIn("bob");
  const widget = appWidgets()[0]![1] as FunctionComponent;
  expect(widget({})).toBeTruthy();
  expect(readLocal).toHaveBeenCalledWith("nibloft-timer:bob:snapshot");
  expect(readLocal).not.toHaveBeenCalledWith("nibloft-timer:alice:snapshot");
});

it("closes a separately rooted source picker and drops late source metadata at an authorization fence", async () => {
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(true)));
  await signIn("alice");
  const host = { hidden: false, remove: vi.fn() };
  vi.stubGlobal("document", { createElement: () => host, body: { appendChild: vi.fn() } });
  let choose!: (value: string) => void;
  const normal = sdk.ui.showDialog<string>((close) => {
    choose = close;
    return null;
  });
  choose("ordinary source");
  await expect(normal).resolves.toBe("ordinary source");
  host.remove.mockClear();
  pluginRoot.unmount.mockClear();

  const pending = sdk.ui.showDialog<string>((close) => {
    choose = close;
    return null;
  });
  invalidateWorkspaceAuthorization("team-space");
  expect(host.hidden).toBe(true);
  choose("late team source");
  await expect(pending).resolves.toBeUndefined();
  expect(host.remove).toHaveBeenCalledOnce();
  expect(pluginRoot.unmount).toHaveBeenCalledOnce();
});

it("closes a picker opened for a page when that page is lost on its own, and not when another one is", async () => {
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(true)));
  await signIn("alice");
  const untrack = trackWorkspacePolicy("team");
  const changed = vi.fn();
  const stop = subscribeToAppPlugins(changed);
  try {
    await waitForClientPolicy();
    const host = { hidden: false, remove: vi.fn() };
    vi.stubGlobal("document", { createElement: () => host, body: { appendChild: vi.fn() } });
    sdk.registerFileSource({ label: "Source", pick: async () => (await sdk.ui.showDialog<never[]>(() => null)) ?? [] });
    const pending = fileSources("team", "page")[0]!.pick({ pageId: "page", multiple: true });
    changed.mockClear();
    invalidatePageAuthorization("embedded");
    expect(host.hidden).toBe(false);
    expect(changed).toHaveBeenCalled();
    invalidatePageAuthorization("page");
    expect(host.hidden).toBe(true);
    await expect(pending).resolves.toEqual([]);
  } finally {
    stop();
    untrack();
  }
});

it("keeps legacy pickers available on pages and accepts only raw File results from Files-cell pickers", async () => {
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(true)));
  await signIn("alice");
  const attachments = [{ id: "published", filename: "page.txt", size: 3, mimeType: "text/plain", url: "/api/attachments/published" }];
  const pick = vi.fn(async () => attachments);
  const source = { label: "Source", pick };
  sdk.registerFileSource(source);
  expect(fileCellSources()).toEqual([]);
  await expect(fileSources()[0]!.pick({ pageId: "row", multiple: true })).resolves.toEqual(attachments);

  const ctx = { databaseId: "database", rowId: "row", propertyId: "files", multiple: true, signal: new AbortController().signal };
  const file = new File(["raw"], "cell.txt");
  const pickForCell = vi.fn(async (_ctx: PluginFileCellContext) => [file]);
  sdk.registerFileSource({ ...source, pickForCell });
  await expect(fileCellSources()[0]!.pick(ctx)).resolves.toEqual([file]);
  expect(pickForCell).toHaveBeenCalledWith({ ...ctx, signal: expect.any(AbortSignal) });
  pickForCell.mockResolvedValueOnce(attachments as unknown as File[]);
  await expect(fileCellSources()[0]!.pick(ctx)).rejects.toMatchObject({ code: "internal" });
  expect(pick).toHaveBeenCalledExactlyOnceWith({ pageId: "row", multiple: true });
});

it("aborts a Files-cell dialog and ignores a late result when the plugin or destination loses access", async () => {
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(true) : policyResponse(true)));
  await signIn("alice");
  const host = { hidden: false, remove: vi.fn() };
  vi.stubGlobal("document", { createElement: () => host, body: { appendChild: vi.fn() } });
  const controller = new AbortController();
  const file = new File(["raw"], "late.txt");
  let context!: PluginFileCellContext;
  let complete!: (files: File[]) => void;
  const pickForCell = vi.fn((ctx: PluginFileCellContext) => {
    context = ctx;
    return new Promise<File[]>((resolve) => { complete = resolve; });
  });
  sdk.registerFileSource({ label: "Source", pick: async () => [], pickForCell });
  const source = fileCellSources()[0]!;
  const destination = { databaseId: "database", rowId: "row", propertyId: "files", multiple: true, signal: controller.signal };
  const pending = source.pick(destination);
  setEnabledPlugins([]);
  setEnabledPlugins(["timer"]);
  expect(context.signal.aborted).toBe(true);
  await expect(pending).resolves.toEqual([]);
  complete([file]);

  let closeDialog!: (files: File[]) => void;
  sdk.registerFileSource({ label: "Source", pick: async () => [], pickForCell: ({ signal }) => sdk.ui.showDialog<File[]>((close) => {
    closeDialog = close;
    return null;
  }, signal) });
  await expect(source.pick(destination)).resolves.toEqual([]);
  expect(pickForCell).toHaveBeenCalledOnce();
  const picker = fileCellSources()[0]!.pick(destination);
  controller.abort();
  expect(host.hidden).toBe(true);
  closeDialog([file]);
  await expect(picker).resolves.toEqual([]);
  expect(host.remove).toHaveBeenCalledOnce();
});

it("recovers when the catalogue was first opened while plugins were disabled", async () => {
  const timerUrl = fileURLToPath(new URL("../../server/plugins/timer/client.js", import.meta.url));
  let allowed = false;
  fetchMock.mockImplementation(async (url) => (url === list ? catalog(allowed, allowed ? timerUrl : null) : policyResponse(allowed)));
  auth.id = "alice";
  startPolicySession(auth.id, false);
  await waitForClientPolicy();
  await loadPlugins();
  // The first live catalogue response may also trigger a reconnect policy read.
  await waitForClientPolicy();
  expect(appWidgets()).toEqual([]);
  allowed = true;
  await refreshClientPolicy();
  await loadPlugins();
  expect(appWidgets()).toHaveLength(1);
  expect(pluginActions().some(({ id }) => id === "plugin:timer:stop")).toBe(true);
});

it("learns from the list of plugins which modules are off, also while plugins are refused", async () => {
  let modulesOff: string[] | undefined = ["core_graph", "/graph"];
  fetchMock.mockImplementation(async (url) => (url === list ? Response.json({ plugins: [], modulesOff }) : policyResponse(false)));
  await signIn("alice");
  expect(moduleOn("/graph")).toBe(false);
  modulesOff = [];
  await loadPlugins();
  expect(moduleOn("/graph")).toBe(true);
});

it("keeps the original Timer conflict response available for reconciliation", async () => {
  const conflict = { state: { rev: 9 }, error: "timer_conflict" };
  fetchMock.mockImplementation(async (url) => {
    if (url === list) return catalog(true);
    if (url === state) return Response.json(conflict, { status: 409 });
    return policyResponse(true);
  });
  await signIn("alice");
  const response = await sdk.fetch("/state", { method: "PUT", body: {}, acceptConflict: true });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual(conflict);
});

it("refreshes on a workspace-level refusal without blocking the personal Timer", async () => {
  const log = "/api/plugins/timer/log";
  fetchMock.mockImplementation(async (url) => {
    if (url === list) return catalog(true);
    if (url === log) return Response.json({ error: "plugins_off" }, { status: 403 });
    return policyResponse(true);
  });
  await signIn("alice");
  await expect(sdk.fetch("/log/bound", { method: "POST" })).rejects.toMatchObject({ code: "offline_access_locked" });
  await expect(sdk.fetch("/log", { method: "POST", body: {} })).rejects.toMatchObject({ message: t("policy.pluginsOff") });
  await waitForClientPolicy();
  expect(appWidgets()).toHaveLength(1);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([me, list, log, me]);
});

it("keeps supported offline Timer visits usable on older servers and ignores a late refusal from a previous cookie session", async () => {
  let reply!: (response: Response) => void;
  fetchMock.mockImplementation(async (url) => {
    if (url === list) return catalog(true);
    if (url === state)
      return new Promise((resolve) => {
        reply = resolve;
      });
    return new Response(null, { status: 404 });
  });
  await signIn("alice");
  const alice = sdk;
  const sent = sdk.fetch("/state").catch((error: unknown) => error);
  await changingSession(async () => {});
  await signIn("bob");
  reply(Response.json({ error: "plugins_off" }, { status: 403 }));
  expect(await sent).toMatchObject({ name: "AbortError" });
  await expect(alice.fetch("/state")).rejects.toMatchObject({ name: "AbortError" });
  expect(appWidgets()).toHaveLength(1);
  expect(storage.has("nibloft-plugin-denial:bob")).toBe(false);
  network.onLine = false;
  await refreshClientPolicy();
  expect(pluginSidebarItems()).toHaveLength(1);
});

it("replaces a workspace allowlist even with the same revision and ignores superseded replies", async () => {
  const path = "/api/auth/workspaces/team/policy";
  const policy = (pluginAllowlist?: string[]) => Response.json(
    { revision: 1, instanceRevision: 1, features: {}, limits: {}, storage: null, pluginAllowlist },
    { headers: { "Nibloft-Offline-Authorization": "disabled" } },
  );
  let allowed: string[] | undefined;
  let arriving: (() => void) | undefined;
  let deliver!: () => void;
  fetchMock.mockImplementation(async (url) => {
    if (url === list) return Response.json({ plugins: [{ id: "timer", enabled: true, clientUrl: null, formulaFunctions: [], embeds: [{ name: "Miro" }] }] });
    if (url !== path) return policy();
    const response = policy(allowed);
    if (!arriving) return response;
    return new Promise((resolve) => {
      deliver = () => resolve(response);
      const arrived = arriving;
      arriving = undefined;
      arrived?.();
    });
  });
  await signIn("alice");
  const untrack = trackWorkspacePolicy("team");
  try {
    await waitForClientPolicy();
    sdk.registerBlock("clock", () => null);
    sdk.registerFileSource({ label: "Fixture source", pick: async () => [] });
    sdk.registerSelectionMenu({ label: "Fixture menu", actions: [{ id: "run", label: "Run", run: () => {} }] });
    const captured = capturePluginAccess("timer", "team", "page");
    const arrived = new Promise<void>((resolve) => { arriving = resolve; });
    const superseded = refreshClientPolicy();
    await arrived;
    allowed = [];
    await refreshClientPolicy(true);
    deliver();
    await superseded;
    expect(blockRenderer("timer", "clock", "team", "page")).toBeUndefined();
    expect(embedProviders("team", "page")).toEqual([]);
    expect(selectionMenus("team", "page")).toEqual([]);
    expect(fileSources("team", "page")).toEqual([]);
    expect(captured()).toBe(false);
    expect(appWidgets()).toHaveLength(1);
    allowed = undefined;
    await refreshClientPolicy();
    expect(blockRenderer("timer", "clock", "team", "page")).toBeDefined();
    expect(embedProviders("team", "page")).toEqual([{ name: "Miro" }]);
    expect(selectionMenus("team", "page")).toHaveLength(1);
    expect(fileSources("team", "page")).toHaveLength(1);
    expect(captured()).toBe(false);
  } finally {
    untrack();
  }
});
