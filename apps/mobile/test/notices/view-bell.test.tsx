// The bell above a database, and the views one watches in the account's settings, as people use them. What is kept and sent: views.test.ts.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShownView, ShownViews } from "../../src/notices/watching/views/replica";
import type { WatchedView } from "../../src/reuse/notices";
import { nativeRoot } from "../database/native-tree";
import { spoken } from "./screens";

vi.mock("react", async () => (await import("./screens")).web());
vi.mock("react-native", async () => (await import("./screens")).reactNative());
vi.mock("../../src/account/preferences/AccountProvider", async () => (await import("./screens")).presentation());
vi.mock("../../src/account/preferences/SettingsUI", async () => {
  const { native } = await import("../database/native-tree");
  return { SettingsText: native("Text"), SettingsButton: native("Action") };
});
vi.mock("../../src/design/SettingsList", async () => {
  const { native } = await import("../database/native-tree");
  return { SettingsSection: native("Section"), SettingsCell: native("Cell"), SettingsRow: native("Row") };
});
vi.mock("../../src/design/PageAction", async () => ({ PageAction: (await import("../database/native-tree")).native("Bell") }));
vi.mock("../../src/design/Sheet", async () => ({ Sheet: (await import("../database/native-tree")).native("Sheet") }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/sync/native", () => ({ openAccountSync: async () => engine }));

const { askAfter } = await import("../../src/notices/watching/useShown");
const { ViewWatchBell } = await import("../../src/notices/watching/views/ViewWatchBell");
const { WatchedViews } = await import("../../src/notices/watching/views/WatchedViews");

const identity = { issuer: "https://one.example", instanceId: "a".repeat(32), userId: "me" };
let shown: ShownView | undefined;
let views: ShownViews | undefined;
const listeners = new Set<() => void>();
const engine = {
  readWatchedView: vi.fn(async () => shown),
  readWatchedViews: vi.fn(async () => views),
  askWatchedViews: vi.fn(async () => {}),
  queueViewWatching: vi.fn(async () => {}),
  subscribeWatching: (next: () => void) => {
    listeners.add(next);
    return () => void listeners.delete(next);
  },
  supportsWatchedViews: vi.fn(() => true),
  sync: vi.fn(async () => ({ phase: "idle" as const })),
};
const open = vi.fn();
let root: ReturnType<typeof nativeRoot>;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const all = (kind: string) => root.container.all().filter((element) => element.kind === kind);
const actions = () => all("Action").map(({ props }) => props.label);
const press = (label: string) => act(async () => all("Action").find(({ props }) => (props.accessibilityLabel ?? props.label) === label)!.props.onPress());
const change = async () => {
  await act(async () => listeners.forEach((listener) => listener()));
};
const bell = async (online = true, filtered = true) => {
  await root.render(<ViewWatchBell {...{ identity, engine, online, filtered }} viewId="view" databaseId="db" />);
  await pass(0);
};
const list = async (online = true) => {
  await root.render(<WatchedViews {...{ identity, online, open }} />);
  await pass(0);
};
const view = (id: string, more: Partial<WatchedView> = {}): WatchedView => ({ id, name: id, type: "table", database: { id: "db", title: "Tasks", icon: null }, page: null, ...more });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  engine.askWatchedViews.mockResolvedValue(undefined);
  engine.queueViewWatching.mockResolvedValue(undefined);
  engine.supportsWatchedViews.mockReturnValue(true);
  shown = { watching: false, waiting: false };
  views = { views: [], known: true, waiting: false };
  root = nativeRoot();
});
afterEach(async () => {
  await root.unmount();
  vi.useRealTimers();
});

it("shows whether one watches the view that is open, says what one is told, and changes it", async () => {
  await bell();
  expect(all("Bell")[0]!.props).toMatchObject({ label: "Watch this view", symbol: "bell" });
  await act(async () => all("Bell")[0]!.props.onPress());
  expect(root.container.text).toContain("You are told when an item comes into this view");
  await press("Watch this view");
  expect(engine.queueViewWatching).toHaveBeenCalledWith({ id: "view", databaseId: "db" }, true);
  expect(engine.sync).toHaveBeenCalledOnce();
  shown = { watching: true, waiting: false };
  await change();
  expect(all("Bell")[0]!.props).toMatchObject({ label: "Watching this view", symbol: "bell.fill" });
  expect(actions()).toEqual(["Stop watching"]);
  await press("Stop watching");
  expect(engine.queueViewWatching).toHaveBeenLastCalledWith({ id: "view", databaseId: "db" }, false);
  expect(spoken.announce.mock.calls).toEqual([["Watching this view"], ["You stopped watching this view."]]);
  await bell(true, false);
  expect(root.container.text).toContain("This view has no filter");
  await act(async () => all("Sheet")[0]!.props.onCancel());
  expect(all("Sheet")).toEqual([]);
});

it("asks the server once for a view that stays open, when a change has arrived and when there is a connection", async () => {
  await bell(false);
  await pass(askAfter);
  expect(engine.askWatchedViews).not.toHaveBeenCalled();
  await bell();
  await pass(askAfter);
  await pass(3600_000);
  expect(engine.askWatchedViews).toHaveBeenCalledOnce();
  shown = { watching: true, waiting: true };
  await change();
  await pass(askAfter);
  expect(engine.askWatchedViews).toHaveBeenCalledOnce();
  shown = { watching: true, waiting: false };
  await change();
  await pass(askAfter);
  expect(engine.askWatchedViews).toHaveBeenCalledTimes(2);
});

it("says without a connection what isn't known or not sent, and is gone with the database", async () => {
  shown = { waiting: false };
  await bell(false);
  await act(async () => all("Bell")[0]!.props.onPress());
  expect(actions()).toEqual(["Watch this view", "Stop watching"]);
  await press("Watch this view");
  expect(engine.sync).not.toHaveBeenCalled();
  shown = { watching: true, waiting: true };
  await change();
  expect(root.container.text).toContain("This change is sent when you are online.");
  engine.queueViewWatching.mockRejectedValue(new Error("full"));
  await press("Stop watching");
  expect(root.container.text).toContain("This couldn't be saved on this iPad. Try again.");
  shown = undefined;
  await change();
  expect([all("Bell"), all("Sheet")]).toEqual([[], []]);
});

it("lists the views one watches in the settings, to open or to stop", async () => {
  views = { views: [view("Finished"), view("", { type: "board", page: { id: "plan", title: "" } })], known: true, waiting: false };
  await list();
  expect(engine.askWatchedViews).toHaveBeenCalledOnce();
  const rows = () => all("Row").map(({ props }) => [props.label, props.detail]);
  expect(rows()).toEqual([["Finished", "Tasks"], ["Board", "Tasks on Untitled"]]);
  all("Row").forEach(({ props }) => props.onPress());
  expect(open.mock.calls).toEqual([["db"], ["plan"]]);
  await press("Stop watching Finished");
  expect(engine.queueViewWatching).toHaveBeenCalledWith({ id: "Finished", databaseId: "db" }, false);
  expect(all("Section")[0]!.props).toMatchObject({ header: "Views you watch", footer: "You are told when an item comes into one of them." });
  views = { views: [], known: true, waiting: true };
  await list(false);
  await change();
  expect(root.container.text).toContain("You watch no views.");
  expect(all("Section")[0]!.props.footer).toBe("This change is sent when you are online.");
  views = { views: [], known: false, waiting: false };
  await change();
  expect(root.container.text).toBe("");
  expect(all("Section")[0]!.props.footer).toBe("The views you watch are shown once the server has answered.");
});

it("has no list with a server that doesn't let devices watch views", async () => {
  engine.supportsWatchedViews.mockReturnValue(false);
  await list();
  expect(root.container.all()).toEqual([]);
  expect(engine.askWatchedViews).not.toHaveBeenCalled();
});
