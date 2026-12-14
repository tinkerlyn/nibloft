import { expect, it, vi } from "vitest";
import { makePane, maxTabs, openTab, togglePin, type Pane } from "./model";
import { runTabAction, TabBar, tabActions } from "./TabBar";

vi.mock("react-native", () => ({ StyleSheet: { hairlineWidth: 1 }, View: "View" }));
vi.mock("../../modules/shell", () => ({ NativeTabStrip: "TabStrip" }));
vi.mock("../account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }) }));

function controls(initial: Pane) {
  let pane = initial;
  const create = vi.fn();
  const props = () => ({
    pane,
    title: ({ id }: { id: string }) => id,
    create,
    change: (update: (state: Pane) => Pane) => { pane = update(pane); },
  });
  const bar = () => TabBar(props())?.props.children;
  return {
    bar,
    create,
    current: () => pane,
    press: (tab: string, id: string) => bar().props.onTabAction({ nativeEvent: { tab, id } }),
    titleAction: (id: string) => runTabAction(props(), pane.active, id),
  };
}

it("hides one tab and keeps pin, duplicate and close in the title menu", () => {
  const pane = makePane({ type: "page", id: "guide" });
  const ui = controls(pane);
  expect(ui.bar()).toBeUndefined();
  expect(tabActions(pane, 0, (key) => key).map(({ id }) => id)).toEqual(["pin", "duplicate", "close"]);
  ui.titleAction("pin");
  expect(ui.current().tabs[0]?.pinned).toBe(true);
  ui.titleAction("duplicate");
  expect(ui.create).toHaveBeenCalledWith({ type: "page", id: "guide" }, pane.active);
  ui.titleAction("close");
  expect(ui.current().active).not.toBe(pane.active);
});

it("selects, moves and closes tabs by ID and excludes pinned tabs from bulk closes", () => {
  const first = makePane();
  const second = openTab(togglePin(first, first.active));
  const third = openTab(second);
  const ui = controls(third);
  ui.press(second.active, "activate");
  ui.press(second.active, "later");
  expect(ui.current().active).toBe(second.active);
  expect(ui.current().tabs.map(({ id }) => id)).toEqual([first.active, third.active, second.active]);
  ui.press(second.active, "others");
  expect(ui.current().tabs.map(({ id }) => id)).toEqual([first.active, second.active]);
  ui.press(second.active, "close");
  expect(ui.bar()).toBeUndefined();
  expect(ui.current().active).toBe(first.active);
});

it("keeps Duplicate Tab operable at the cap so the shell can announce the limit", () => {
  let pane = makePane();
  for (let i = 1; i < maxTabs; i++) pane = openTab(pane, { type: "page", id: `page-${i}` });
  const ui = controls(pane);
  const tabs = JSON.parse(ui.bar().props.configuration);
  expect(tabs.at(-1).menu).toContainEqual(expect.objectContaining({ id: "duplicate" }));
  ui.press(pane.active, "duplicate");
  expect(ui.create).toHaveBeenLastCalledWith({ type: "page", id: `page-${maxTabs - 1}` }, pane.active);
});
