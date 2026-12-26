import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activate,
  close,
  EMPTY,
  follow,
  getTabs,
  insertNear,
  move,
  open,
  othersOf,
  pinOf,
  rightOf,
  setTabsUser,
  sideOf,
  togglePin,
  withPin,
  withSide,
  withTabs,
  type TabsState,
} from "../src/lib/tabs";

const paths = (s: TabsState) => s.tabs.map((t) => `${t.pinned ? "📌" : ""}${t.path}`);
const activePath = (s: TabsState) => s.tabs.find((t) => t.id === s.active)?.path;
const idOf = (s: TabsState, path: string) => s.tabs.find((t) => t.path === path)!.id;

/** Three tabs a, b, c, with b shown. */
function three() {
  let s = follow({ ...EMPTY, enabled: true }, "/page/a");
  s = open(s, "/page/b");
  s = open(s, "/page/c");
  return activate(s, idOf(s, "/page/b"));
}

describe("tabs of open pages", () => {
  it("opens a first tab on the place shown, which then follows the links", () => {
    let s = follow(EMPTY, "/");
    expect(paths(s)).toEqual(["/"]);
    s = follow(s, "/page/a");
    expect(paths(s)).toEqual(["/page/a"]);
    expect(activePath(s)).toBe("/page/a");
  });

  it("opens new tabs after the current one, those opened in the background in order", () => {
    let s = three();
    s = open(s, "/page/x", { background: true });
    s = open(s, "/page/y", { background: true });
    expect(paths(s)).toEqual(["/page/a", "/page/b", "/page/x", "/page/y", "/page/c"]);
    expect(activePath(s)).toBe("/page/b");
    s = open(s, "/page/z");
    expect(activePath(s)).toBe("/page/z");
  });

  it("keeps the place on screen when the first tab is opened in the background", () => {
    const s = open(EMPTY, "/page/x", { background: true, current: "/page/a" });
    expect(paths(s)).toEqual(["/page/a", "/page/x"]);
    expect(activePath(s)).toBe("/page/a");
  });

  it("shows the next tab on the right when the current one closes, else the left one", () => {
    let s = three();
    s = close(s, [idOf(s, "/page/b")]);
    expect(activePath(s)).toBe("/page/c");
    s = close(s, [idOf(s, "/page/c")]);
    expect(activePath(s)).toBe("/page/a");
    s = close(s, [idOf(s, "/page/a")]);
    expect(s.tabs).toEqual([]);
    expect(s.active).toBeNull();
  });

  it("closes the others or those on the right, sparing pinned tabs", () => {
    let s = three();
    s = togglePin(s, idOf(s, "/page/c"));
    expect(paths(s)).toEqual(["📌/page/c", "/page/a", "/page/b"]);
    expect(othersOf(s, idOf(s, "/page/a"))).toEqual([idOf(s, "/page/b")]);
    expect(rightOf(s, idOf(s, "/page/c"))).toEqual([idOf(s, "/page/a"), idOf(s, "/page/b")]);
  });

  it("keeps a pinned tab on its page: links followed from it open in another tab", () => {
    let s = three();
    s = togglePin(s, idOf(s, "/page/b"));
    s = follow(s, "/page/d");
    expect(paths(s)).toEqual(["📌/page/b", "/page/d", "/page/a", "/page/c"]);
    expect(activePath(s)).toBe("/page/d");
    // Back to a place already open: its tab is shown.
    s = activate(s, idOf(s, "/page/b"));
    s = follow(s, "/page/c");
    expect(paths(s)).toHaveLength(4);
    expect(activePath(s)).toBe("/page/c");
  });

  it("unpins a tab to the start of the others", () => {
    let s = three();
    s = togglePin(s, idOf(s, "/page/b"));
    s = togglePin(s, idOf(s, "/page/c"));
    s = togglePin(s, idOf(s, "/page/b"));
    expect(paths(s)).toEqual(["📌/page/c", "/page/b", "/page/a"]);
  });

  it("moves a tab before or after another, pinning it among the pinned ones", () => {
    let s = three();
    s = move(s, idOf(s, "/page/a"), idOf(s, "/page/c"), true);
    expect(paths(s)).toEqual(["/page/b", "/page/c", "/page/a"]);
    s = move(s, idOf(s, "/page/a"), idOf(s, "/page/b"), false);
    expect(paths(s)).toEqual(["/page/a", "/page/b", "/page/c"]);
    s = togglePin(s, idOf(s, "/page/a"));
    s = move(s, idOf(s, "/page/c"), idOf(s, "/page/a"), true);
    expect(paths(s)).toEqual(["📌/page/a", "📌/page/c", "/page/b"]);
    // Dropped after the last tab: unpinned.
    s = move(s, idOf(s, "/page/a"), null, true);
    expect(paths(s)).toEqual(["📌/page/c", "/page/b", "/page/a"]);
  });

  it("opens a page dropped on the tabs where it lands", () => {
    let s = three();
    s = insertNear(s, "/page/x", idOf(s, "/page/a"), false);
    expect(paths(s)).toEqual(["/page/x", "/page/a", "/page/b", "/page/c"]);
    expect(activePath(s)).toBe("/page/x");
  });
});

describe("the side pane of the split view", () => {
  it("is one for the device while the tab bar is off", () => {
    let s = withSide(EMPTY, "/page/x");
    expect(sideOf(s)).toBe("/page/x");
    s = withSide(s, null);
    expect(sideOf(s)).toBeNull();
  });

  it("belongs to each tab while the bar is on, and follows the tab shown", () => {
    let s = withSide(three(), "/tasks");
    expect(sideOf(s)).toBe("/tasks");
    expect(s.tabs.find((t) => t.path === "/page/b")!.side).toBe("/tasks");
    s = activate(s, idOf(s, "/page/c"));
    expect(sideOf(s)).toBeNull();
    s = withSide(s, "/page/x");
    s = activate(s, idOf(s, "/page/b"));
    expect(sideOf(s)).toBe("/tasks");
  });

  it("stays with its tab when the tab follows a link", () => {
    let s = withSide(three(), "/page/x");
    s = follow(s, "/page/d");
    expect(activePath(s)).toBe("/page/d");
    expect(sideOf(s)).toBe("/page/x");
  });

  it("isn't copied to new tabs", () => {
    const s = open(withSide(three(), "/page/x"), "/page/z");
    expect(sideOf(s)).toBeNull();
  });

  it("goes with the tab shown when the bar is turned on, and is kept for when it is off", () => {
    let s = withSide({ ...three(), enabled: false }, "/page/x");
    s = withTabs(s, true);
    expect(sideOf(s)).toBe("/page/x");
    s = withSide(s, "/page/y");
    expect(sideOf(withTabs(s, false))).toBe("/page/x");
  });

  it("is taken by the first tab, opened while it was showing", () => {
    const s = follow({ ...withSide(EMPTY, "/page/x"), enabled: true }, "/page/a");
    expect(sideOf(s)).toBe("/page/x");
  });
});

describe("the pinned pane of the split view", () => {
  it("needs a side pane, and is released when it closes", () => {
    expect(pinOf(withPin(EMPTY, "main"))).toBeNull();
    let s = withPin(withSide(EMPTY, "/page/x"), "side");
    expect(pinOf(s)).toBe("side");
    s = withSide(s, null);
    expect(pinOf(s)).toBeNull();
    expect(withPin(withSide(s, "/page/y"), null)).toEqual(withSide(s, "/page/y"));
  });

  it("changes sides, or is released, with the pin button", () => {
    let s = withSide(EMPTY, "/page/x");
    s = withPin(s, "main");
    expect(pinOf(s)).toBe("main");
    expect(pinOf(withPin(s, "side"))).toBe("side");
    expect(pinOf(withPin(s, null))).toBeNull();
  });

  it("belongs to each tab while the bar is on, as the side pane does", () => {
    let s = withPin(withSide(three(), "/tasks"), "main");
    expect(s.tabs.find((t) => t.path === "/page/b")!.pin).toBe("main");
    s = activate(s, idOf(s, "/page/c"));
    expect(pinOf(s)).toBeNull();
    s = withPin(withSide(s, "/page/x"), "side");
    s = activate(s, idOf(s, "/page/b"));
    expect(pinOf(s)).toBe("main");
    s = follow(s, "/page/d");
    expect(pinOf(s)).toBe("main");
  });

  it("is not copied to new tabs, and goes with the side pane when the bar is turned on", () => {
    expect(pinOf(open(withPin(withSide(three(), "/page/x"), "main"), "/page/z"))).toBeNull();
    const s = withPin(withSide({ ...three(), enabled: false }, "/page/x"), "side");
    expect(pinOf(withTabs(s, true))).toBe("side");
    expect(pinOf(follow({ ...s, enabled: true, tabs: [], active: null }, "/page/a"))).toBe("side");
  });
});

describe("tabs saved on places that no longer exist", () => {
  afterEach(() => {
    setTabsUser(null);
    vi.unstubAllGlobals();
  });

  it("are dropped, and a side pane showing one is closed", () => {
    const tab = (id: string, path: string, side?: string) => ({ id, path, pinned: true, side });
    const saved = {
      tabs: [tab("1", "/inbox"), tab("2", "/feedback/mine/abc?x=1"), tab("3", "/roadmap"), tab("4", "/page/a", "/feedback"), tab("5", "/page/feedback")],
      active: "2",
    };
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "nibloft-tabs:ada" ? JSON.stringify(saved) : "1") });
    setTabsUser("ada");
    expect(getTabs().tabs.map((t) => t.path)).toEqual(["/page/a", "/page/feedback"]);
    expect(getTabs().tabs[0]!.side).toBeUndefined();
    expect(getTabs().active).toBeNull();
  });
});
