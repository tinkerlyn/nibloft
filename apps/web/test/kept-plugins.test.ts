import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { ySyncPlugin } from "@tiptap/y-tiptap";
import type { ClientPluginInfo } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseExtensions } from "../src/editor/extensions";
import { slashItems, type CommandContext } from "../src/editor/commands";
import { trustSchema } from "../src/editor/pluginSchema";
import { endPolicySession, startPolicySession, trackWorkspacePolicy, waitForClientPolicy } from "../src/lib/client-policy";
import { claimOfflineData, clearOfflineData } from "../src/lib/offline";
import { moduleOn, setModulesOff } from "../src/lib/modules";
import {
  activateClient,
  blockRenderer,
  embedProviders,
  loadPlugins,
  pluginAvailableInWorkspace,
  setEnabledPlugins,
  startFromKept,
} from "../src/plugins/registry";
import { FakeView, schema, serialized } from "./documentModelHarness";

const auth = vi.hoisted(() => ({ id: "" }));
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
vi.mock("../src/lib/session", () => ({
  getSessionUser: () => (auth.id ? { id: auth.id, name: auth.id, role: "member" } : null),
  useSession: vi.fn(),
}));

const stored = new Map<string, string>();
const network = { onLine: true, serviceWorker: { controller: { postMessage: vi.fn() } } };
const fetchMock = vi.fn<typeof fetch>();
const keptBy = (account: string) => JSON.parse(stored.get(`nibloft-plugins:${account}`) ?? "null");
const block = { id: "note", title: "Note", description: "", icon: "N", keywords: "", defaultData: {} };
const plugin = (id: string, enabled = true) =>
  ({ id, name: id, enabled, clientUrl: null, formulaFunctions: [], propertyTypes: [], blocks: [block], embeds: [{ name: id }] }) as unknown as ClientPluginInfo;

/** The server: its list, and what it was asked with. */
const server = { plugins: [plugin("sketch")], modulesOff: [] as string[], etag: 'W/"1"', asked: [] as (string | null)[], down: false };
function answer(url: unknown, init?: RequestInit) {
  if (server.down) throw new TypeError("Failed to fetch");
  if (url !== "/api/plugins") {
    const headers = { "Nibloft-Offline-Authorization": "disabled" };
    return Response.json({ revision: 1, instanceRevision: 1, features: { plugins: true }, limits: {}, storage: null }, { headers });
  }
  const tag = new Headers(init?.headers).get("if-none-match");
  server.asked.push(tag);
  if (tag === server.etag) return new Response(null, { status: 304, headers: { etag: server.etag } });
  return Response.json({ plugins: server.plugins, modulesOff: server.modulesOff }, { headers: { etag: server.etag } });
}

async function signIn(id: string) {
  auth.id = id;
  startPolicySession(id, false);
  await claimOfflineData(id);
  if (!server.down) await waitForClientPolicy();
}
/** What a reload leaves: what is on the device, nothing in memory. */
function leave() {
  endPolicySession();
  setEnabledPlugins([]);
  auth.id = "";
}

beforeEach(() => {
  stored.clear();
  Object.assign(server, { plugins: [plugin("sketch")], modulesOff: [], etag: 'W/"1"', asked: [], down: false });
  fetchMock.mockReset().mockImplementation(async (url, init) => answer(url, init));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", network);
  // `Object.keys` of a Storage lists what is stored.
  vi.stubGlobal(
    "localStorage",
    new Proxy(
      {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      },
      { ownKeys: () => [...stored.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) },
    ),
  );
  vi.stubGlobal("caches", { delete: async () => true, open: async () => ({ put: async () => {} }) });
  vi.stubGlobal("indexedDB", { databases: async () => [] });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  leave();
  setModulesOff([]);
  vi.unstubAllGlobals();
});

describe("the list of plugins kept on the device", () => {
  it("is asked for as before when there is none, then starts the next visit and is only checked", async () => {
    await signIn("alice");
    expect(startFromKept()).toBeUndefined();
    await expect(loadPlugins()).resolves.toEqual(server.plugins);
    expect(server.asked).toEqual([null]);
    expect(keptBy("alice")).toMatchObject({ etag: 'W/"1"', plugins: [{ id: "sketch" }] });

    leave();
    await signIn("alice");
    expect(startFromKept()).toEqual(server.plugins);
    await expect(loadPlugins()).resolves.toEqual(server.plugins);
    expect(server.asked).toEqual([null, 'W/"1"']);
  });

  it("never reaches the next account of the browser, and goes at sign-out", async () => {
    await signIn("alice");
    await loadPlugins();
    leave();
    server.etag = 'W/"2"';
    await signIn("bob");
    expect(keptBy("alice")).toBeNull();
    expect(startFromKept()).toBeUndefined();
    await loadPlugins();
    expect(server.asked).toEqual([null, null]);

    await clearOfflineData({ keepEdits: true });
    expect(keptBy("bob")).not.toBeNull();
    expect(startFromKept()).toBeUndefined();
    await clearOfflineData({ pendingSignOut: true });
    expect(keptBy("bob")).toBeNull();
  });

  it("isn't read or written in a tab whose browser went over to another account", async () => {
    await signIn("alice");
    await loadPlugins();
    const before = stored.get("nibloft-plugins:alice");
    stored.set("nibloft-offline-user", "bob");
    server.etag = 'W/"2"';
    server.plugins = [plugin("sketch"), plugin("other")];
    expect(startFromKept()).toBeUndefined();
    await loadPlugins();
    expect(server.asked).toEqual([null, null]);
    expect(stored.get("nibloft-plugins:alice")).toBe(before);
    expect(keptBy("bob")).toBeNull();
  });

  it("counts as none when it isn't what this version of the app keeps", async () => {
    await signIn("alice");
    await loadPlugins();
    const kept = keptBy("alice");
    for (const plugins of [[null], [{ ...plugin("sketch"), blocks: undefined }], [{ id: "sketch" }], {}]) {
      stored.set("nibloft-plugins:alice", JSON.stringify({ ...kept, plugins }));
      expect(startFromKept()).toBeUndefined();
    }
    server.asked = [];
    await expect(loadPlugins()).resolves.toEqual(server.plugins);
    expect(server.asked).toEqual([null]);
    expect(keptBy("alice").plugins).toHaveLength(1);
  });

  it("stops offering a plugin switched off elsewhere, and a module, once the server has answered", async () => {
    await signIn("alice");
    let untrack = trackWorkspacePolicy("team");
    await waitForClientPolicy();
    await loadPlugins();
    const menu = () =>
      slashItems({ plugins: server.plugins, workspaceId: "team", pageId: "page" } as unknown as CommandContext)({ query: "Note" }).map(({ title }) => title);
    expect(menu()).toContain("Note");
    untrack();
    leave();

    await signIn("alice");
    untrack = trackWorkspacePolicy("team");
    await waitForClientPolicy();
    startFromKept();
    expect(menu()).toContain("Note");
    expect(embedProviders("team")).toEqual([{ name: "sketch" }]);
    Object.assign(server, { plugins: [plugin("sketch", false)], modulesOff: ["core_graph", "/graph"], etag: 'W/"2"' });
    await loadPlugins();
    expect(menu()).not.toContain("Note");
    expect(embedProviders("team")).toEqual([]);
    expect(moduleOn("/graph")).toBe(false);
    expect(keptBy("alice").plugins).toMatchObject([{ id: "sketch", enabled: false }]);
    // Back on: the same editor offers it again.
    Object.assign(server, { plugins: [plugin("sketch")], modulesOff: [], etag: 'W/"3"' });
    await loadPlugins();
    expect(menu()).toContain("Note");
    untrack();
  });

  it("draws a page's blocks offline where the space allowed it last, and gives the plugin nothing else there", async () => {
    await signIn("alice");
    let untrack = trackWorkspacePolicy("team");
    await waitForClientPolicy();
    await loadPlugins();
    const activate = () => activateClient({ id: "sketch" }, (sdk) => sdk.registerBlock("note", () => null));
    await activate();
    expect(blockRenderer("sketch", "note", "team", "page")).toBeDefined();
    expect(keptBy("alice").drawnIn).toEqual(["team:sketch"]);
    untrack();
    leave();

    server.down = true;
    network.onLine = false;
    try {
      await signIn("alice");
      untrack = trackWorkspacePolicy("team");
      expect(startFromKept()).toHaveLength(1);
      await activate();
      await expect(loadPlugins()).rejects.toMatchObject({ status: 0 });
      expect(blockRenderer("sketch", "note", "team", "page")).toBeDefined();
      expect(blockRenderer("sketch", "note", "other", "page")).toBeUndefined();
      expect(pluginAvailableInWorkspace("sketch", "team", "page")).toBe(false);
      untrack();
    } finally {
      network.onLine = true;
    }
  });
});

describe("a page with a block of a plugin that the kept list doesn't have", () => {
  const page = () => {
    const known = getSchema(baseExtensions({ collaborative: true, plugins: [plugin("sketch", false)] }));
    const node = known.node("doc", null, [known.node("paragraph", null, known.text("Text")), known.node("plugin_sketch__note", { data: '{"text":"mine"}' })]);
    return { known, doc: serialized(node, 7) };
  };
  const open = (doc: Y.Doc, withSchema: typeof schema, onInvalidContent?: () => void) => {
    const plugins = [ySyncPlugin(doc.getXmlFragment("default"), { onInvalidContent })];
    return new FakeView(EditorState.create({ schema: withSchema, plugins }));
  };

  it("leaves the block in the page, takes no typing, and shows it once the editor is made from the server's list", () => {
    const { known, doc } = page();
    const before = Y.encodeStateAsUpdate(doc);
    const unknown = vi.fn();
    const view = open(doc, schema, unknown);
    expect(unknown).toHaveBeenCalledOnce();
    view.dispatch(view.state.tr.insertText("typed", 1));
    view.destroy();
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    const again = open(doc, known);
    expect(again.state.doc.lastChild!.toJSON()).toMatchObject({ type: "plugin_sketch__note", attrs: { data: '{"text":"mine"}' } });
    again.destroy();
  });

  it("goes on through a page emptied by undo once the server's list is in, but not past an unknown block", () => {
    const { known, doc } = page();
    const unknown = vi.fn();
    const view = open(doc, known, unknown);
    trustSchema(view.state);
    const shared = doc.getXmlFragment("default");
    shared.delete(0, shared.length);
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(unknown).not.toHaveBeenCalled();
    expect(shared.toString()).toContain("typed");
    view.destroy();

    const other = page().doc;
    const paused = open(other, schema, unknown);
    trustSchema(paused.state);
    paused.dispatch(paused.state.tr.insertText("typed", 1));
    expect(other.getXmlFragment("default").toString()).not.toContain("typed");
    expect(other.getXmlFragment("default").length).toBe(2);
    paused.destroy();
  });

  it("keeps the block's content through edits while its plugin is off", () => {
    const { known, doc } = page();
    const view = open(doc, known);
    view.dispatch(view.state.tr.insertText("More ", 1));
    view.destroy();
    const again = open(doc, known);
    expect(again.state.doc.textContent).toBe("More Text");
    expect(again.state.doc.lastChild!.attrs.data).toBe('{"text":"mine"}');
    again.destroy();
  });
});
