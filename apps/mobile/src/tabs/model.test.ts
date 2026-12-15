import { describe, expect, it } from "vitest";
import type { Target } from "../sidebar/model";
import {
  activate,
  closeBeside,
  closeTabs,
  displayedPanes,
  follow,
  makePane,
  makeWindow,
  maxTabs,
  moveTab,
  openBeside,
  openTab,
  pruneWindow,
  saveOffset,
  shownEntry,
  shownTab,
  stepHistory,
  swapPanes,
  togglePin,
  updatePane,
} from "./model";

const page = (id: string): Target => ({ type: "page", id });
const current = (pane: ReturnType<typeof makePane>) => shownEntry(pane).target.id;

describe("workspace tabs", () => {
  it("caps each pane at 24 tabs", () => {
    let pane = makePane();
    for (let index = 1; index < maxTabs; index++) pane = openTab(pane, page(String(index)));
    expect(pane.tabs).toHaveLength(24);
    expect(openTab(pane, page("over the limit"))).toBe(pane);
    const window = openBeside(updatePane(makeWindow(), "main", () => pane), page("beside"));
    expect(window.side?.tabs).toHaveLength(1);
  });

  it("opens after the active group and selects the right neighbor, then the left", () => {
    const first = makePane(page("a"));
    const second = openTab(first, page("b"));
    const third = openTab(second, page("c"));
    expect(third.tabs.map(({ entries }) => entries[0]!.target.id)).toEqual(["a", "b", "c"]);
    let pane = closeTabs(activate(third, second.active), [second.active]);
    expect(current(pane)).toBe("c");
    pane = closeTabs(pane, [third.active]);
    expect(current(pane)).toBe("a");
  });

  it("groups pinned tabs, moves across groups and follows from a pinned tab without replacing it", () => {
    const one = makePane(page("a"));
    const two = openTab(one, page("b"));
    let pane = togglePin(two, two.active);
    expect(pane.tabs.map(({ pinned }) => pinned)).toEqual([true, false]);
    pane = moveTab(pane, one.active, two.active, true);
    expect(pane.tabs.map(({ pinned }) => pinned)).toEqual([true, true]);
    expect(follow(pane, page("a")).active).toBe(one.active);
    pane = follow(pane, page("c"));
    expect(pane.tabs.map(({ pinned }) => pinned)).toEqual([true, true, false]);
    expect(current(pane)).toBe("c");
    pane = moveTab(pane, one.active, pane.active, true);
    expect(pane.tabs.map(({ pinned }) => pinned)).toEqual([true, false, false]);
  });

  it("walks back and forward per tab and drops forward history when navigating from the past", () => {
    const start = makePane(page("a"));
    let pane = follow(follow(start, page("b")), page("c"));
    expect(current(stepHistory(pane, -2))).toBe("a");
    pane = stepHistory(pane, -1);
    expect(current(stepHistory(pane, 1))).toBe("c");
    const another = openTab(pane, page("d"));
    expect(shownTab(another).current).toBe(0);
    pane = follow(activate(another, start.active), page("e"));
    expect(shownTab(pane).entries.map(({ target }) => target.id)).toEqual(["a", "b", "e"]);
  });

  it("keeps history and scroll separate through compact width and switching panes", () => {
    const state = makeWindow();
    let window = openBeside(
      updatePane(state, "main", (pane) => follow(pane, page("a"))),
      page("b"),
    );
    window = updatePane(window, "side", (pane) => follow(pane, page("c")));
    window = updatePane(window, "side", (pane) => {
      const tab = shownTab(pane);
      return saveOffset(pane, tab.id, tab.current, shownEntry(pane).target, 425);
    });
    expect(displayedPanes(window, true)).toEqual(["main", "side"]);
    expect(displayedPanes(window, false)).toEqual(["side"]);
    expect(displayedPanes({ ...window, focused: "main" }, false)).toEqual(["main"]);
    expect(shownEntry(window.side!).offset).toBe(425);
    expect(current(stepHistory(window.side!, -1))).toBe("b");
    expect(current(window.main)).toBe("a");
    expect(shownEntry(window.main).offset).toBe(0);
    expect(shownEntry(stepHistory(stepHistory(window.side!, -1), 1)).offset).toBe(425);
    expect(current(swapPanes(window).main)).toBe("c");
    expect(closeBeside(window).focused).toBe("main");
  });

  it("opens on either half and keeps the opposite pane intact across subsequent drops", () => {
    const original = updatePane(makeWindow(), "main", (pane) => openTab(pane, page("a")));
    const left = openBeside(original, page("left"), "main");
    expect(left.focused).toBe("main");
    expect(left.side).toBe(original.main);
    expect(current(left.main)).toBe("left");
    const right = openBeside(left, page("right"), "side");
    expect(right.focused).toBe("side");
    expect(right.main).toBe(left.main);
    expect(current(right.side!)).toBe("right");
    expect(current(stepHistory(right.side!, -1))).toBe("a");
    const replaceLeft = openBeside(right, page("again"), "main");
    expect(replaceLeft.side).toBe(right.side);
    expect(current(replaceLeft.main)).toBe("again");
    expect(current(stepHistory(replaceLeft.main, -1))).toBe("left");
  });

  it("respects the chosen pane's pinned tab limit", () => {
    let full = makePane();
    for (let i = 1; i < maxTabs; i++) full = openTab(full, page(String(i)));
    full = { ...full, tabs: full.tabs.map((tab) => ({ ...tab, pinned: true })) };
    const window = openBeside({ ...makeWindow(), main: full }, page("right"));
    expect(openBeside(window, page("new"), "main")).toBe(window);
    expect(current(openBeside(window, page("new"), "side").side!)).toBe("new");
  });

  it("drops access-lost entries from all tabs and both panes", () => {
    let state = updatePane(makeWindow(), "main", (pane) => follow(follow(pane, page("gone")), page("safe")));
    state = updatePane(state, "main", (pane) => openTab(pane, page("gone")));
    state = openBeside(state, page("gone"));
    const pruned = pruneWindow(state, (id) => id !== "gone");
    expect(pruned.main.tabs).toHaveLength(1);
    expect(current(pruned.main)).toBe("safe");
    expect(current(pruned.side!)).toBe("home");
    expect(JSON.stringify(pruned)).not.toContain("gone");
    expect(pruneWindow(pruned, () => true)).toBe(pruned);
  });
});
