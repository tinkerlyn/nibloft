import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FeaturesContext, useFeatures, type Features } from "../../src/features/context";
import { FeaturePlacePage } from "../../src/features/FeaturePlacePage";
import { FeatureSettings } from "../../src/features/FeatureSettings";
import { placeAt, type PluginSection as Section } from "../../src/features/places";
import { PluginSection } from "../../src/features/PluginSection";
import { SeenContext } from "../../src/database/page/seen";
import type { MobileFeatureSpace } from "../../src/reuse/features";
import { tIn } from "../../src/reuse/i18n";
import type { PageTree, SyncEngine } from "../../src/sync";
import { ConnectionError } from "../../src/connection/errors";
import { page } from "../downloads/fixtures";
import { nativeRoot } from "../database/native-tree";

const ui = vi.hoisted(() => ({
  request: vi.fn(),
  openURL: vi.fn(async (_url: string) => {}),
  plugins: [] as { id: string; name: string; enabled: boolean; blocks: string[] }[],
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  const kinds = ["ActivityIndicator", "Image", "Pressable", "Switch", "Text", "TextInput", "View"];
  return {
    ...Object.fromEntries(kinds.map((kind) => [kind, native(kind)])),
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn() },
    Linking: { openURL: ui.openURL },
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    useWindowDimensions: () => ({ width: 1024, fontScale: 1 }),
  };
});
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("../database/native-tree")).native("Symbol"), NativeSearchField: () => null, NativeSearchGlyph: () => null }));
vi.mock("../../modules/popover", () => ({}));
vi.mock("../../src/connection", () => ({ connection: {}, accountKey: () => "account" }));
vi.mock("../../src/connection/runtime", () => ({ connection: { pinAccount: async () => ({ request: ui.request }) } }));
vi.mock("../../src/design/SettingsList", async () => {
  const { native } = await import("../database/native-tree");
  return { SettingsSection: native("Section"), SettingsCell: native("Cell"), rows: (children: unknown) => [children], rowKey: (_child: unknown, index: number) => index };
});
vi.mock("../../src/account/preferences/SettingsUI", async () => {
  const { native } = await import("../database/native-tree");
  return { SettingsGroup: native("Group"), SettingsSwitch: native("Toggle"), SettingsText: native("Text"), SettingsButton: native("Button") };
});
vi.mock("../../src/spaces/useSpaceAdmin", () => ({ spaceFailure: (_error: unknown, message: string) => ({ message }), useAnnounce: () => undefined }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => ui.plugins }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPreferences: () => ({ account: { identity } }), useAccountPresentation: () => presentation };
});

const t = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn("en", key, values);
const identity = { issuer: "https://notes.example.test", instanceId: "a".repeat(32), userId: "me" };
const FEATURE = "product_management";
const on = (trackers: MobileFeatureSpace["trackers"] = []): MobileFeatureSpace => ({ id: "s", features: [{ id: FEATURE, name: "Product management" }], trackers });
const features = (spaces?: MobileFeatureSpace[], members = ["s"]): Features => ({
  supported: true,
  members: new Set(members),
  ...(spaces && { spaces: new Map(spaces.map((space) => [space.id, space])) }),
});

let tree: ReturnType<typeof nativeRoot>;
beforeEach(() => {
  ui.request.mockReset();
  ui.openURL.mockClear();
  ui.plugins = [];
  tree = nativeRoot();
});
afterEach(async () => {
  await tree.unmount();
  vi.unstubAllGlobals();
});
const all = () => tree.container.all();
/** Once what is loaded late is there. Nothing is thrown inside `act`: React would drop what it still has to draw. */
const shows = (text: string) =>
  vi.waitFor(
    async () => {
      await settled();
      expect(tree.container.text).toContain(text);
    },
    { timeout: 4_000 },
  );
const press = (label: string) => act(async () => all().find(({ props }) => props.accessibilityLabel === label || props.label === label)!.props.onPress());
const settled = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 20)));

it("finds a place by its target, and no other target", () => {
  expect(placeAt("place:s/trackers")).toMatchObject({ spaceId: "s", place: { feature: FEATURE } });
  for (const id of ["home", "place:s/other", "place:trackers", "space:s"]) expect(placeAt(id), id).toBeUndefined();
});

it("hands out what the last sync brought for the spaces they are in, and draws nothing again for the same", async () => {
  let spaces = [on(), { ...on(), id: "elsewhere" }];
  let tell = () => {};
  const source = { supported: () => true, read: async () => structuredClone(spaces), subscribe: (listener: () => void) => ((tell = listener), () => {}) };
  const engine = { featureSpaces: source } as unknown as SyncEngine;
  const pages = { spaces: [{ space: { id: "s" } }] } as unknown as PageTree;
  const seen: Features[] = [];
  const Reader = () => {
    const value = useFeatures(engine, pages);
    seen.push(value);
    return null;
  };
  await tree.render(<Reader />);
  await settled();
  expect(seen[0]!.spaces).toBeUndefined();
  expect([...seen.at(-1)!.spaces!.keys()]).toEqual(["s"]);
  const drawn = seen.length;
  await act(async () => tell());
  await settled();
  expect(seen).toHaveLength(drawn);
  spaces = [];
  await act(async () => tell());
  await settled();
  expect(seen.at(-1)!.spaces!.size).toBe(0);
});

it("shows nothing of the account before, nor an answer that a newer one overtook", async () => {
  const pages = { spaces: [{ space: { id: "s" } }] } as unknown as PageTree;
  const answers: ((spaces: MobileFeatureSpace[]) => void)[] = [];
  let tell = () => {};
  const engineOf = (read: () => Promise<MobileFeatureSpace[]>) =>
    ({ featureSpaces: { supported: () => true, read, subscribe: (listener: () => void) => ((tell = listener), () => {}) } }) as unknown as SyncEngine;
  const [before, after] = [engineOf(async () => [on()]), engineOf(() => new Promise((resolve) => void answers.push(resolve)))];
  const seen: Features[] = [];
  const Reader = ({ engine }: { engine: SyncEngine }) => {
    seen.push(useFeatures(engine, pages));
    return null;
  };
  await tree.render(<Reader engine={before} />);
  await settled();
  expect(seen.at(-1)!.spaces!.size).toBe(1);
  seen.length = 0;
  await tree.render(<Reader engine={after} />);
  await settled();
  expect(seen.every(({ spaces }) => spaces === undefined)).toBe(true);
  await act(async () => tell());
  await act(async () => answers[1]!([]));
  await act(async () => answers[0]!([on()]));
  await settled();
  expect(seen.at(-1)!.spaces!.size).toBe(0);
});

const { place, spaceId } = placeAt("place:s/trackers")!;
const catalog = new Map(
  [
    { ...page("top"), title: "Website" },
    { ...page("items"), kind: "database" as const, parentId: "top", title: "Tasks", icon: "🧩" },
    { ...page("projects"), kind: "database" as const, parentId: "top", title: "", icon: "https://tracker.example.test/pixel.png" },
  ].map((one) => [one.id, one]),
);
const trackers = (known: Features, owner = false, open = vi.fn()) => (
  <FeaturePlacePage {...{ place, spaceId, identity, owner, open }} features={known} pages={catalog} />
);

it("lists the trackers of a space with the databases this iPad has, and opens them", async () => {
  const open = vi.fn();
  await tree.render(trackers(features([on([{ id: "t", databases: { projects: "projects", items: "items", sprints: "not-here" } }])]), false, open));
  await shows("Website");
  expect(all().flatMap(({ kind, props }) => (kind === "Pressable" ? [props.accessibilityLabel] : []))).toEqual(["Tasks", t("common.untitled")]);
  // An icon is never loaded from an address that a page names.
  expect(all().some(({ kind }) => kind === "Image")).toBe(false);
  expect(tree.container.text).not.toContain("pixel");
  await press("Tasks");
  expect(open).toHaveBeenCalledWith("items");
  expect(ui.request).not.toHaveBeenCalled();
});

it("says what an owner can do where there is no tracker, and where", async () => {
  await tree.render(trackers(features([on()]), true));
  await shows(t("mobileFeatures.noTracker"));
  await press(t("mobileSpaces.openBrowser"));
  expect(ui.openURL).toHaveBeenCalledWith("https://notes.example.test/workspace/s/trackers");
  await tree.render(trackers(features([on()])));
  await shows(t("trackerSetup.inviteOthers"));
  expect(all().some(({ kind }) => kind === "Pressable")).toBe(false);
});

it("has nothing behind a tab that outlived its feature, and says nothing before it knows", async () => {
  await tree.render(trackers(features()));
  expect(tree.container.text).toBe("");
  for (const spaces of [[], [{ id: "s", features: [{ id: "another", name: "Another" }] }]]) {
    await tree.render(trackers(features(spaces)));
    expect(tree.container.text).toBe(t("feature.unavailable"));
  }
});

const progress: Section = { id: "p", kind: "plugin", pluginId: FEATURE, name: "progress", title: "", folded: false, fallback: "" };
const section = (known: Features, more: Partial<Parameters<typeof PluginSection>[0]> = {}): ReactNode => (
  <FeaturesContext.Provider value={known}>
    <PluginSection {...{ identity, section: progress, pageId: "one", workspaceId: "s", folded: false, onFold: vi.fn(), waits: false, online: true, ...more }} />
  </FeaturesContext.Provider>
);
const counts = { databaseId: "items", done: 199, started: 1, total: 200, cancelled: 2 };
const off = t("arrange.pluginOff", { name: "Progress" });

it("asks for the progress of an item once it is seen, and never says 100 % too early", async () => {
  ui.request.mockResolvedValue({ data: { progress: counts } });
  await tree.render(section(features([on()]), { folded: true }));
  await settled();
  expect(ui.request).not.toHaveBeenCalled();
  await tree.render(section(features([on()])));
  await shows(t("trackerSetup.progressDone", { done: 199, total: 200, percent: "99%" }));
  expect(tree.container.text).toContain(t("trackerSetup.progressCancelled", { count: 2 }));
  expect(ui.request.mock.calls.map(([path]) => path)).toEqual(["/api/features/product_management/progress/one"]);
});

it("shows a member nothing of a feature that is off, without asking", async () => {
  await tree.render(section(features([])));
  await settled();
  expect(tree.container.text).toBe("Progress" + off);
  await tree.render(section(features([]), { section: { ...progress, fallback: "Ask Ada" } }));
  expect(tree.container.text).toBe("ProgressAsk Ada");
  expect(ui.request).not.toHaveBeenCalled();
});

it("asks nothing before the section is in sight, nor before it knows what is on", async () => {
  ui.request.mockResolvedValue({ data: { progress: counts } });
  const below = { pane: { current: null }, onMove: () => () => {}, keepInSight: () => {}, letGo: () => {}, show: () => {} };
  await tree.render(<SeenContext.Provider value={below}>{section(features([on()]))}</SeenContext.Provider>);
  await settled();
  await tree.unmount();
  tree = nativeRoot();
  await tree.render(section(features()));
  await settled();
  expect(tree.container.text).toBe("Progress");
  expect(ui.request).not.toHaveBeenCalled();
});

it("takes nothing that hides or turns text from a layout", async () => {
  const calls: Section = { id: "c", kind: "plugin", pluginId: "calls", name: "calls", title: "Ca\u202ells\u0007", folded: false, fallback: "On the\u202e web\u0007." };
  await tree.render(section(features([]), { section: calls }));
  expect(tree.container.text).toBe("calls" + t("mobilePlugins.blockOnWeb") + t("mobileSpaces.openBrowser"));
});

it("lets the server say whether somebody with the page alone sees it", async () => {
  ui.request.mockRejectedValue(new ConnectionError("api_error", { status: 404 }));
  await tree.render(section(features([], [])));
  await shows(off);
  await tree.unmount();
  tree = nativeRoot();
  ui.request.mockResolvedValue({ data: { progress: null } });
  await tree.render(section(features([], [])));
  await shows(t("trackerSetup.progressNone"));
});

it("says so without a connection, and offers to try again when it failed", async () => {
  await tree.render(section(features([on()]), { online: false }));
  await shows(t("mobileFeatures.progressNeedsConnection"));
  expect(ui.request).not.toHaveBeenCalled();
  ui.request.mockRejectedValueOnce(new ConnectionError("server_error"));
  await tree.render(section(features([on()])));
  await shows(t("mobileFeatures.progressFailed"));
  ui.request.mockResolvedValue({ data: { progress: counts } });
  await press(t("common.tryAgain"));
  await shows("99%");
  // Kept as it was read when the connection goes.
  await tree.render(section(features([on()]), { online: false }));
  await settled();
  expect(tree.container.text).toContain("99%");
});

it("counts again when this iPad's items change, and keeps the number meanwhile", async () => {
  const told = new Map<string, () => void>();
  const onItems = (id: string, listener: () => void) => (told.set(id, listener), () => void told.delete(id));
  ui.request.mockResolvedValue({ data: { progress: { ...counts, done: 1 } } });
  await tree.render(section(features([on()]), { onItems }));
  await shows(t("trackerSetup.progressDone", { done: 1, total: 200, percent: "0%" }));
  expect([...told.keys()]).toEqual(["items"]);
  ui.request.mockResolvedValue({ data: { progress: counts } });
  await act(async () => told.get("items")!());
  await act(async () => new Promise((done) => setTimeout(done, 100)));
  await act(async () => told.get("items")!());
  expect(tree.container.text).toContain("0%");
  await shows("99%");
  await act(async () => new Promise((done) => setTimeout(done, 600)));
  // Two shortly after each other are asked for once.
  expect(ui.request).toHaveBeenCalledTimes(2);
  // One that fails takes nothing away.
  ui.request.mockRejectedValue(new ConnectionError("server_error"));
  await act(async () => told.get("items")!());
  await vi.waitFor(() => expect(ui.request).toHaveBeenCalledTimes(3), { timeout: 4_000 });
  await settled();
  expect(tree.container.text).toContain("99%");
  // Nothing is asked once the page is without a connection, not for a change just before either.
  await act(async () => told.get("items")!());
  await tree.render(section(features([on()]), { onItems, online: false }));
  expect(told.size).toBe(0);
  await act(async () => new Promise((done) => setTimeout(done, 600)));
  expect(ui.request).toHaveBeenCalledTimes(3);
});

it("names the plugin that draws a section in the browser, and leads there", async () => {
  const calls: Section = { id: "c", kind: "plugin", pluginId: "calls", name: "calls", title: "", folded: false, fallback: "" };
  ui.plugins = [{ id: "calls", name: "Phone calls", enabled: true, blocks: [] }];
  await tree.render(section(features([]), { section: calls }));
  expect(tree.container.text).toBe("Phone calls" + t("mobilePlugins.blockOnWeb") + t("mobileSpaces.openBrowser"));
  await press(t("mobileSpaces.openBrowser"));
  expect(ui.openURL).toHaveBeenCalledWith("https://notes.example.test/page/one");
  await tree.render(section(features([]), { section: { ...calls, title: "Calls", fallback: "Calls are on the web." } }));
  expect(tree.container.text).toBe("CallsCalls are on the web." + t("mobileSpaces.openBrowser"));
  expect(ui.request).not.toHaveBeenCalled();
});

const info = (enabled: boolean, more: object = {}) => ({ id: FEATURE, name: "Product management", description: "Plan work", enabled, allowed: true, settings: [], values: {}, ...more });
const answer = (...list: object[]) => ({ data: { features: list } });
const engine = (kept: MobileFeatureSpace[] = []) => ({ featureSpaces: { read: async () => kept }, syncTaskChanges: vi.fn(async () => ({ phase: "idle" })) });
const settings = (own: ReturnType<typeof engine>, online = true) => <FeatureSettings identity={identity} spaceId="s" engine={own as unknown as SyncEngine} online={online} />;
const toggle = () => all().find(({ kind }) => kind === "Toggle")!;

it("switches a feature of a space on, and syncs so that its places come", async () => {
  const own = engine();
  ui.request.mockImplementation(async (_path, { method = "GET" }) => answer(info(method === "PATCH")));
  await tree.render(settings(own));
  await shows("Plan work");
  expect(toggle().props).toMatchObject({ label: "Product management", value: false, disabled: false });
  expect(tree.container.text).not.toContain(t("mobileFeatures.trackersInBrowser"));
  await act(async () => toggle().props.onChange(true));
  await shows(t("mobileFeatures.trackersInBrowser"));
  expect(ui.request).toHaveBeenLastCalledWith("/api/workspaces/s/features/product_management", expect.objectContaining({ method: "PATCH", body: { enabled: true } }));
  expect(toggle().props.value).toBe(true);
  expect(own.syncTaskChanges).toHaveBeenCalledTimes(1);
  await press(t("mobileSpaces.openBrowser"));
  expect(ui.openURL).toHaveBeenCalledWith("https://notes.example.test/workspace/s");
});

it("sends one switch at a time", async () => {
  let arrives = (_answer: object) => {};
  ui.request.mockImplementation(async (_path, { method = "GET" }) => (method === "PATCH" ? new Promise((resolve) => (arrives = resolve)) : answer(info(false))));
  await tree.render(settings(engine()));
  await shows("Plan work");
  await act(async () => toggle().props.onChange(true));
  expect(toggle().props.disabled).toBe(true);
  await act(async () => toggle().props.onChange(false));
  expect(ui.request.mock.calls.filter(([, { method }]) => method === "PATCH")).toHaveLength(1);
  await act(async () => arrives(answer(info(true))));
  await settled();
  expect(toggle().props).toMatchObject({ value: true, disabled: false });
});

it("shows what the server has after a refusal, and says why", async () => {
  ui.request.mockImplementation(async (_path, { method = "GET" }) => {
    if (method === "PATCH") throw new ConnectionError("forbidden", { status: 403 });
    return answer(info(false));
  });
  await tree.render(settings(engine()));
  await shows("Plan work");
  await act(async () => toggle().props.onChange(true));
  await shows(t("mobileSpaces.refused"));
  expect(toggle().props).toMatchObject({ value: false, disabled: false });
});

it("offers no switch for what isn't allowed, and nothing where there is nothing or they are no owner", async () => {
  ui.request.mockResolvedValue(answer(info(false, { allowed: false })));
  await tree.render(settings(engine()));
  await shows(t("workspace.featureNotAllowed"));
  expect(toggle().props.disabled).toBe(true);
  for (const nothing of [() => ui.request.mockResolvedValue(answer()), () => ui.request.mockRejectedValue(new ConnectionError("api_error", { status: 404 }))]) {
    nothing();
    await tree.unmount();
    tree = nativeRoot();
    await tree.render(settings(engine()));
    await settled();
    expect(tree.container.text).toBe("");
  }
});

it("lists offline what was on at the last sync, without a switch that works", async () => {
  await tree.render(settings(engine([on()]), false));
  await shows(t("mobileFeatures.switchNeedsConnection"));
  expect(toggle().props).toMatchObject({ label: "Product management", value: true, disabled: true });
  expect(ui.request).not.toHaveBeenCalled();
});
