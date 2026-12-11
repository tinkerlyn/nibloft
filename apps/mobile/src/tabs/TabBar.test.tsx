import type { ReactElement } from "react";
import { expect, it, vi } from "vitest";
import { makePane, maxTabs, openTab } from "./model";
import { TabBar } from "./TabBar";

vi.mock("react-native", () => ({
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: "View",
}));
vi.mock("../../modules/shell", () => ({ NativeTabControl: "TabControl" }));
vi.mock("../account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }) }));

it("keeps the plus button and Duplicate Tab operable at the cap", () => {
  let pane = makePane();
  for (let i = 1; i < maxTabs; i++) pane = openTab(pane, { type: "page", id: `page-${i}` });
  const create = vi.fn();
  const bar = TabBar({ pane, title: ({ id }) => id, create, change: vi.fn() });
  const [list, plus] = bar.props.children;
  expect(JSON.parse(plus.props.configuration)).toMatchObject({ label: "tabs.new" });
  plus.props.onTabAction();
  expect(create).toHaveBeenLastCalledWith();

  const tabs = list.props.children as ReactElement<{ children: ReactElement<{ configuration: string; onTabAction(event: object): void }>[] }>[];
  const menu = tabs.at(-1)!.props.children[1]!;
  expect(JSON.parse(menu.props.configuration).menu).toContainEqual(expect.objectContaining({ id: "duplicate" }));
  menu.props.onTabAction({ nativeEvent: { id: "duplicate" } });
  expect(create).toHaveBeenLastCalledWith({ type: "page", id: `page-${maxTabs - 1}` }, pane.active);
});
