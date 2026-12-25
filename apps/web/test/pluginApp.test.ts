import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { activateClient, dispatchPluginLive, pluginActions, setEnabledPlugins, type ClientPluginApi } from "../src/plugins/registry";
import { currentPage, setPluginPageCache, subscribeCurrentPage } from "../src/plugins/currentPage";
import { closeSidePane, getSidePath, openInSidePane, setFocusedPane, setMainPane, setSplitRoom } from "../src/lib/panes";
import { withPomodoroPrefix } from "../src/editor/widgets/pomodoroTitle";
import { keys } from "../src/lib/queries";

// The dialog pieces handed to plugins need a page; these tests have none.
vi.mock("../src/components/ui", () => ({ Modal: () => null, Button: () => null }));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null }));

/** Runs a plugin's browser code and hands back the object it received. */
async function plugin(id: string): Promise<ClientPluginApi> {
  let sdk: ClientPluginApi | null = null;
  await activateClient({ id }, (s) => {
    sdk = s;
  });
  return sdk!;
}

afterEach(() => setEnabledPlugins([]));

describe("commands of plugins", () => {
  it("are in the palette while their plugin is on, under ids of their own", async () => {
    const a = await plugin("cmd_a");
    const run = vi.fn();
    a.registerCommands([{ id: "start", title: () => "Start timer", keywords: () => "pomodoro", shortcut: "Alt+T", run }]);
    expect(pluginActions().filter((x) => x.id.startsWith("plugin:cmd_a"))).toEqual([]);
    setEnabledPlugins(["cmd_a"]);
    const [action] = pluginActions().filter((x) => x.id.startsWith("plugin:cmd_a"));
    expect(action).toMatchObject({ id: "plugin:cmd_a:start", section: "go", shortcut: "Alt+T" });
    expect(action!.title()).toBe("Start timer");
    expect(action!.keywords!()).toBe("pomodoro");
    await action!.run();
    expect(run).toHaveBeenCalledOnce();
  });

  it("leave out those hidden by `when`, and those whose texts throw", async () => {
    const a = await plugin("cmd_b");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    a.registerCommands([
      { id: "hidden", title: () => "Hidden", when: () => false, run: () => {} },
      {
        id: "broken",
        title: () => {
          throw new Error("boom");
        },
        run: () => {},
      },
      { id: "ok", title: () => "Shown", run: () => {} },
    ]);
    setEnabledPlugins(["cmd_b"]);
    expect(pluginActions().map((x) => x.id)).toEqual(["plugin:cmd_b:ok"]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("are replaced by a new list", async () => {
    const a = await plugin("cmd_c");
    setEnabledPlugins(["cmd_c"]);
    a.registerCommands([{ id: "one", title: () => "One", run: () => {} }]);
    a.registerCommands([{ id: "two", title: () => "Two", run: () => {} }]);
    expect(pluginActions().map((x) => x.id)).toEqual(["plugin:cmd_c:two"]);
  });
});

describe("live messages of plugins", () => {
  it("reach the handlers of their own plugin only, while it is on", async () => {
    const a = await plugin("live_a");
    const b = await plugin("live_b");
    const ha = vi.fn();
    const hb = vi.fn();
    const stop = a.onLive(ha);
    b.onLive(hb);
    dispatchPluginLive("live_a", { n: 1 });
    expect(ha).not.toHaveBeenCalled();
    setEnabledPlugins(["live_a", "live_b"]);
    dispatchPluginLive("live_a", { n: 2 });
    expect(ha).toHaveBeenCalledWith({ n: 2 });
    expect(hb).not.toHaveBeenCalled();
    stop();
    dispatchPluginLive("live_a", { n: 3 });
    expect(ha).toHaveBeenCalledTimes(1);
  });

  it("still reach the other handlers when one throws", async () => {
    const a = await plugin("live_c");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ok = vi.fn();
    a.onLive(() => {
      throw new Error("boom");
    });
    a.onLive(ok);
    setEnabledPlugins(["live_c"]);
    dispatchPluginLive("live_c", "hi");
    expect(ok).toHaveBeenCalledWith("hi");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("moving the focused pane from a plugin", () => {
  it("uses the main router or the focused side pane", async () => {
    const sdk = await plugin("test_navigation");
    const main = vi.fn();
    setMainPane("/page/one", main);
    try {
      sdk.navigate("/account/plugin-timer");
      expect(main).toHaveBeenCalledExactlyOnceWith("/account/plugin-timer");
      setSplitRoom(true);
      openInSidePane("/page/two");
      setFocusedPane("side");
      sdk.navigate("/page/three");
      expect(getSidePath()).toBe("/page/three");
      expect(main).toHaveBeenCalledOnce();
      setFocusedPane("main");
      sdk.navigate("/page/four");
      expect(main).toHaveBeenLastCalledWith("/page/four");
    } finally {
      closeSidePane();
      setSplitRoom(false);
      setMainPane("/", () => {});
    }
  });
});

describe("the page open, for plugins", () => {
  const page = (id: string, kind: PageDetail["kind"], parentId: string | null = null) =>
    ({ id, title: `Title ${id}`, icon: null, kind, parentId }) as unknown as PageDetail;

  it("is the focused pane's page, a row knowing its database, null elsewhere", () => {
    const cache = new QueryClient();
    cache.setQueryData(keys.page("p1"), page("p1", "page"));
    cache.setQueryData(keys.page("r1"), page("r1", "row", "db1"));
    const release = setPluginPageCache(cache);
    const navigate = () => {};

    setMainPane("/", navigate);
    expect(currentPage()).toBeNull();

    setMainPane("/page/p1?view=x", navigate);
    expect(currentPage()).toMatchObject({ id: "p1", kind: "page", databaseId: null });
    // The same object while nothing changed, so that React doesn't draw again.
    expect(currentPage()).toBe(currentPage());

    // A row opened beside it, and worked in.
    setSplitRoom(true);
    openInSidePane("/page/r1");
    setFocusedPane("side");
    expect(currentPage()).toMatchObject({ id: "r1", kind: "row", databaseId: "db1" });
    // No room for two panes: only the main one is shown, so it is the one worked in.
    setSplitRoom(false);
    expect(currentPage()?.id).toBe("p1");

    // A page not loaded yet is unknown.
    setMainPane("/page/unknown", navigate);
    expect(currentPage()).toBeNull();

    closeSidePane();
    release();
    setMainPane("/page/p1", navigate);
    expect(currentPage()).toBeNull();
  });
});

it("tells of a page's change after the render that made it, not during it", async () => {
  vi.stubGlobal("window", new EventTarget());
  const cache = new QueryClient();
  const release = setPluginPageCache(cache);
  const changed = vi.fn();
  const stop = subscribeCurrentPage(changed);
  // What a page view does while it renders, once its access was taken away and it reads the page anew.
  cache.getQueryCache().build(cache, { queryKey: keys.page("p1") });
  expect(changed).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  stop();
  release();
  vi.unstubAllGlobals();
});

it("removes the block timer's prefix while preserving the plugin timer and current page title", () => {
  const current = "01:25 ⏱ · Second page";
  expect(withPomodoroPrefix(current, "19:49 · 🍅 · ")).toBe("01:25 ⏱ · 19:49 · 🍅 · Second page");
  expect(withPomodoroPrefix("01:23 ⏱ · 19:49 · 🍅 · Third page", "")).toBe("01:23 ⏱ · Third page");
  expect(withPomodoroPrefix("Fourth page", "")).toBe("Fourth page");
  // A page whose own title starts with a time keeps it.
  expect(withPomodoroPrefix("10:30 Standup · Notes", "")).toBe("10:30 Standup · Notes");
});
