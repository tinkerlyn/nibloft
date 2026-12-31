// The bell of a page as people use it: what it shows and asks the server, and when. What is kept and sent: watching.test.ts.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { ShownWatching } from "../../src/notices/watching/replica";
import type { WatchInfo } from "../../src/reuse/notices";
import { nativeRoot } from "../database/native-tree";
import { spoken } from "./screens";

type Group = { id: string; placement: string; items: { id: string; title: string; symbol: string; run(): void }[] };
const ui = vi.hoisted(() => ({ toolbar: undefined as unknown }));
vi.mock("react", async () => (await import("./screens")).web());
vi.mock("react-native", async () => (await import("./screens")).reactNative());
vi.mock("../../src/account/preferences/AccountProvider", async () => (await import("./screens")).presentation());
vi.mock("../../src/account/preferences/SettingsUI", async () => {
  const { native } = await import("../database/native-tree");
  return { SettingsText: native("Text"), SettingsButton: native("Action") };
});
vi.mock("../../src/design/Sheet", async () => ({ Sheet: (await import("../database/native-tree")).native("Sheet") }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/shell/context", () => {
  const registerToolbar = (group: unknown) => {
    ui.toolbar = group;
    return () => void (ui.toolbar = undefined);
  };
  const shell = { registerToolbar };
  return { useShell: () => shell };
});

const { askAfter, WatchBell } = await import("../../src/notices/watching/WatchBell");

const info = (watching: boolean, more: Partial<WatchInfo> = {}): WatchInfo => ({
  watching,
  reason: null,
  changes: true,
  people: [{ id: "bo", name: "Bo", avatarUrl: null }],
  ...more,
});
const identity = { issuer: "https://one.example", instanceId: "a".repeat(32), userId: "me" };
let listener: () => void;
let shown: ShownWatching | undefined;
const engine = {
  readWatching: vi.fn(async () => shown),
  askWatching: vi.fn(async () => {}),
  queueWatching: vi.fn(async () => {}),
  subscribeWatching: (next: () => void) => ((listener = next), () => {}),
  sync: vi.fn(async () => ({ phase: "idle" as const })),
};
let root: ReturnType<typeof nativeRoot>;
const render = async (online = true) => {
  await root.render(<WatchBell identity={identity} name="Ada" engine={engine} pageId="page" online={online} />);
  await pass(0);
};
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const change = async (next: ShownWatching | undefined) => {
  shown = next;
  await act(async () => listener());
};
const bell = () => (ui.toolbar as Group | undefined)?.items[0];
const all = (kind: string) => root.container.all().filter((element) => element.kind === kind);
const actions = () => all("Action").map(({ props }) => props.label);
const press = (label: string) => act(async () => all("Action").find(({ props }) => props.label === label)!.props.onPress());

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  engine.askWatching.mockResolvedValue(undefined);
  engine.queueWatching.mockResolvedValue(undefined);
  ui.toolbar = undefined;
  shown = { info: info(false), watching: false, waiting: false };
  root = nativeRoot();
});
afterEach(async () => {
  await root.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows whether one watches the page, who else does, and changes it", async () => {
  await render();
  expect(ui.toolbar).toMatchObject({ placement: "trailing", items: [{ title: "Watch", symbol: "bell" }] });
  await act(async () => bell()!.run());
  expect(actions()).toEqual(["Watch"]);
  expect(all("View").flatMap(({ props }) => props.accessibilityLabel ?? [])).toEqual(["Bo"]);
  await press("Watch");
  expect(engine.queueWatching).toHaveBeenCalledWith("page", true);
  expect(engine.sync).toHaveBeenCalledOnce();
  await change({ info: info(true, { reason: "assigned" }), watching: true, waiting: false });
  expect(bell()).toMatchObject({ title: "Watching", symbol: "bell.fill" });
  expect(actions()).toEqual(["Stop watching"]);
  expect(root.container.text).toMatch(/assign/i);
  await press("Stop watching");
  expect(engine.queueWatching).toHaveBeenLastCalledWith("page", false);
  expect(spoken.announce).toHaveBeenCalledTimes(2);
  await act(async () => all("Sheet")[0]!.props.onCancel());
  expect(all("Sheet")).toEqual([]);
});

it("asks the server once for a page that stays open, again when a change has arrived or there is a connection, and never by itself", async () => {
  await render();
  await pass(askAfter - 10);
  expect(engine.askWatching).not.toHaveBeenCalled();
  await pass(10);
  expect(engine.askWatching).toHaveBeenCalledOnce();
  await pass(3600_000);
  expect(engine.askWatching).toHaveBeenCalledOnce();
  await change({ info: info(true), watching: true, waiting: true });
  await pass(askAfter);
  expect(engine.askWatching).toHaveBeenCalledOnce();
  await change({ info: info(true), watching: true, waiting: false });
  await pass(askAfter);
  expect(engine.askWatching).toHaveBeenCalledTimes(2);
  await render(false);
  await pass(askAfter);
  expect(engine.askWatching).toHaveBeenCalledTimes(2);
  await render(true);
  await pass(askAfter);
  expect(engine.askWatching).toHaveBeenCalledTimes(3);
  await act(async () => bell()!.run());
  expect(engine.askWatching).toHaveBeenCalledTimes(4);
});

it("says without a connection what isn't known or not sent yet", async () => {
  shown = { waiting: false };
  await render(false);
  await act(async () => bell()!.run());
  expect(actions()).toEqual(["Watch", "Stop watching"]);
  expect(root.container.text).toContain("Who is watching is shown once the server has answered.");
  await press("Watch");
  expect(engine.sync).not.toHaveBeenCalled();
  await change({ watching: true, waiting: true });
  expect(actions()).toEqual(["Stop watching"]);
  expect(root.container.text).toContain("This change is sent when you are online.");
  engine.queueWatching.mockRejectedValue(new Error("full"));
  await press("Stop watching");
  expect(root.container.text).toContain("This couldn't be saved on this iPad. Try again.");
});

it("isn't there for what this account can't open or watch", async () => {
  await render();
  expect(bell()).toBeDefined();
  await change(undefined);
  expect(bell()).toBeUndefined();
  await change({ waiting: false });
  expect(bell()).toBeDefined();
  engine.askWatching.mockRejectedValue(new ConnectionError("api_error", { status: 404 }));
  await pass(askAfter);
  expect(bell()).toBeUndefined();
});
