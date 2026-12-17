import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SHORTCUTS, moveShortcut, orderShortcuts } from "../src/lib/sidebarShortcuts";

const defaults = [...DEFAULT_SHORTCUTS, "plugin:timer"];

describe("orderShortcuts", () => {
  it("is the default order without a saved one", () => {
    expect(orderShortcuts(defaults, [])).toEqual(defaults);
  });

  it("follows the saved order, hidden shortcuts included", () => {
    const saved = ["graph", "home", "capture", "search", "inbox", "tasks", "reminders", "library", "plugin:timer"];
    expect(orderShortcuts(defaults, saved)).toEqual(saved);
  });

  it("drops ids that no longer exist (the Inbox will go) and repeated ones", () => {
    const result = orderShortcuts(["home", "tasks", "search"], ["search", "inbox", "search", "home", "removed"]);
    expect(result).toEqual(["search", "home", "tasks"]);
  });

  it("puts a shortcut the saved order doesn't know after the one before it in the defaults, plugins included", () => {
    // A plugin installed later and a shortcut added by an update: each follows the shortcut that precedes it by default.
    expect(orderShortcuts(defaults, ["search", "capture", "home", "inbox", "tasks", "reminders", "library"])).toEqual([
      "search",
      "capture",
      "plugin:timer",
      "home",
      "inbox",
      "tasks",
      "reminders",
      "library",
      "graph",
    ]);
    // Its predecessor moved elsewhere: it follows it there.
    expect(orderShortcuts(["a", "b", "c", "d"], ["d", "b", "a"])).toEqual(["d", "b", "c", "a"]);
  });

  it("places a new first shortcut at the front", () => {
    expect(orderShortcuts(["new", "a", "b"], ["b", "a"])).toEqual(["new", "b", "a"]);
  });
});

describe("moveShortcut", () => {
  const list = ["a", "b", "c", "d"];
  it("moves an item to a position, clamped to the list", () => {
    expect(moveShortcut(list, "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveShortcut(list, "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveShortcut(list, "b", 99)).toEqual(["a", "c", "d", "b"]);
    expect(moveShortcut(list, "b", -3)).toEqual(["b", "a", "c", "d"]);
  });
  it("leaves the list alone for an unknown id or the same place", () => {
    expect(moveShortcut(list, "x", 1)).toEqual(list);
    expect(moveShortcut(list, "c", 2)).toEqual(list);
  });
});

describe("the per-account preferences", () => {
  const saved = new Map<string, string>();
  beforeEach(() => {
    saved.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function read(userId: string) {
    const { useSidebarFullWidth, useSidebarOrder } = await import("../src/lib/sidebarShortcuts");
    let result: { order: string[]; wide: boolean } | undefined;
    function Probe() {
      result = { order: useSidebarOrder(userId, defaults), wide: useSidebarFullWidth(userId) };
      return null;
    }
    renderToStaticMarkup(<Probe />);
    return result!;
  }

  it("keeps the order and the shape per account, like the branding choice", async () => {
    const { setSidebarFullWidth, setSidebarOrder } = await import("../src/lib/sidebarShortcuts");
    const custom = ["search", ...defaults.filter((id) => id !== "search")];
    setSidebarOrder("a", defaults, custom);
    setSidebarFullWidth("a", true);
    expect(saved.get("nibloft-sidebar-order:a")).toBe(JSON.stringify(custom));
    expect(saved.get("nibloft-sidebar-layout:a")).toBe("rows");
    expect(await read("a")).toEqual({ order: custom, wide: true });
    expect(await read("b")).toEqual({ order: defaults, wide: false });
    vi.resetModules();
    expect(await read("a")).toEqual({ order: custom, wide: true });
  });

  it("forgets the choice when it is the default again", async () => {
    const { setSidebarFullWidth, setSidebarOrder } = await import("../src/lib/sidebarShortcuts");
    setSidebarOrder("a", defaults, ["search", ...defaults.filter((id) => id !== "search")]);
    setSidebarOrder("a", defaults, defaults);
    setSidebarFullWidth("a", true);
    setSidebarFullWidth("a", false);
    expect(saved.size).toBe(0);
  });

  it("ignores a damaged saved order", async () => {
    saved.set("nibloft-sidebar-order:a", "{not json");
    expect((await read("a")).order).toEqual(defaults);
    saved.set("nibloft-sidebar-order:a", JSON.stringify({ not: "a list" }));
    expect((await read("a")).order).toEqual(defaults);
    saved.set("nibloft-sidebar-order:a", JSON.stringify([1, "graph", null]));
    expect((await read("a")).order).toEqual(defaults);
  });

  it("keeps the choices for this visit when browser storage is blocked, and tells the other tabs' events apart", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    const { setSidebarFullWidth, setSidebarOrder } = await import("../src/lib/sidebarShortcuts");
    expect(await read("a")).toEqual({ order: defaults, wide: false });
    setSidebarOrder("a", defaults, ["graph", ...defaults.filter((id) => id !== "graph")]);
    setSidebarFullWidth("a", true);
    const now = await read("a");
    expect(now.order[0]).toBe("graph");
    expect(now.wide).toBe(true);
    setSidebarFullWidth("a", false);
    expect((await read("a")).wide).toBe(false);
  });

  it("tells subscribers about its own changes and about other tabs' (a storage event for its keys, or a cleared store)", async () => {
    const { browserPref } = await import("../src/lib/browserPref");
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const pref = browserPref("x:");
    const notify = vi.fn();
    const stop = pref.subscribe(notify);
    pref.set("a", "1");
    expect(notify).toHaveBeenCalledTimes(1);
    const fromOtherTab = (key: string | null) => target.dispatchEvent(Object.assign(new Event("storage"), { key }));
    fromOtherTab("x:a");
    fromOtherTab(null);
    expect(notify).toHaveBeenCalledTimes(3);
    fromOtherTab("unrelated");
    expect(notify).toHaveBeenCalledTimes(3);
    stop();
    pref.set("a", null);
    fromOtherTab("x:a");
    expect(notify).toHaveBeenCalledTimes(3);
  });
});
