import { StyleSheet, View } from "react-native";
import { NativeTabStrip } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, layout } from "../design/tokens";
import type { Target, Translate } from "../sidebar/model";
import { activate, closeTabs, moveTab, togglePin, type Pane } from "./model";

type Props = {
  pane: Pane;
  title(target: Target): string;
  change(update: (pane: Pane) => Pane): void;
  create(target: Target, after: string): void;
};

// The focused tab's actions also live in the toolbar title menu when there is no strip.
export function tabActions(pane: Pane, index: number, t: Translate) {
  const tab = pane.tabs[index]!;
  const others = pane.tabs.filter(({ id, pinned }) => id !== tab.id && !pinned);
  return [
    { id: "pin", title: t(tab.pinned ? "tabs.unpin" : "tabs.pin") },
    ...(index > 0 ? [{ id: "earlier", title: t("mobileSidebar.moveEarlier") }] : []),
    ...(pane.tabs[index + 1] ? [{ id: "later", title: t("mobileSidebar.moveLater") }] : []),
    { id: "duplicate", title: t("tabs.duplicate"), group: 1 },
    ...(others.length ? [{ id: "others", title: t("tabs.closeOthers"), group: 1 }] : []),
    ...(pane.tabs.slice(index + 1).some(({ pinned }) => !pinned) ? [{ id: "right", title: t("tabs.closeRight"), group: 1 }] : []),
    { id: "close", title: t("tabs.close"), group: 1 },
  ];
}

export function runTabAction({ pane, change, create }: Omit<Props, "title">, tabId: string, action: string) {
  const index = pane.tabs.findIndex(({ id }) => id === tabId);
  const tab = pane.tabs[index];
  if (!tab) return;
  if (action === "duplicate") return create(tab.entries[tab.current]!.target, tabId);
  change((state) => {
    const position = state.tabs.findIndex(({ id }) => id === tabId);
    if (position < 0) return state;
    switch (action) {
      case "activate":
        return activate(state, tabId);
      case "pin":
        return togglePin(state, tabId);
      case "earlier":
      case "later": {
        const neighbor = state.tabs[position + (action === "later" ? 1 : -1)];
        return neighbor ? moveTab(state, tabId, neighbor.id, action === "later") : state;
      }
      case "others":
      case "right":
        return closeTabs(
          state,
          state.tabs.filter(({ id, pinned }, i) => !pinned && id !== tabId && (action === "others" || i > position)).map(({ id }) => id),
        );
      case "close":
        return closeTabs(state, [tabId]);
      default:
        return state;
    }
  });
}

export function TabBar(props: Props) {
  const { pane, title } = props;
  const { t, scheme } = useAccountPresentation();
  if (pane.tabs.length < 2) return null;
  const tabs = pane.tabs.map((tab, index) => {
    const label = title(tab.entries[tab.current]!.target);
    return {
      id: tab.id,
      title: label,
      label: tab.pinned ? t("mobileCommands.pinnedTab", { title: label }) : label,
      pinned: tab.pinned,
      position: t("mobileCommands.tabPosition", { index: index + 1, total: pane.tabs.length }),
      selected: tab.id === pane.active,
      menu: tabActions(pane, index, t),
    };
  });
  return (
    <View style={{ backgroundColor: colors.fillSecondary[scheme], borderBottomColor: colors.separator[scheme], borderBottomWidth: StyleSheet.hairlineWidth }}>
      <NativeTabStrip
        style={{ height: layout.toolbar.itemSize }}
        accessible={false}
        accessibilityRole="tabbar"
        accessibilityLabel={t("tabs.label")}
        configuration={JSON.stringify(tabs)}
        onTabAction={({ nativeEvent: { tab, id } }) => runTabAction(props, tab, id)}
      />
    </View>
  );
}
