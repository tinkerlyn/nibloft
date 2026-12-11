import { ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { NativeTabControl } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, layout, space, typography } from "../design/tokens";
import type { Target } from "../sidebar/model";
import { activate, closeTabs, moveTab, togglePin, type Pane } from "./model";

type Props = {
  pane: Pane;
  title(target: Target): string;
  change(update: (pane: Pane) => Pane): void;
  create(target?: Target, after?: string): void;
};

export function TabBar({ pane, title, change, create }: Props) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const height = Math.max(hitTarget.min, typography.sidebarRow.size * fontScale + space[2]);
  return (
    <View style={[styles.bar, { borderBottomColor: colors.separator[scheme], height }]}>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tabbar"
        accessible={false}
        accessibilityLabel={t("tabs.label")}
      >
        {pane.tabs.map((tab, index) => {
          const label = title(tab.entries[tab.current]!.target);
          const selected = tab.id === pane.active;
          const previous = pane.tabs[index - 1];
          const next = pane.tabs[index + 1];
          const others = pane.tabs.filter(({ id, pinned }) => id !== tab.id && !pinned);
          const right = pane.tabs.slice(index + 1).filter(({ pinned }) => !pinned);
          const menu = [
            { id: "pin", title: t(tab.pinned ? "tabs.unpin" : "tabs.pin") },
            ...(previous ? [{ id: "earlier", title: t("mobileSidebar.moveEarlier") }] : []),
            ...(next ? [{ id: "later", title: t("mobileSidebar.moveLater") }] : []),
            { id: "duplicate", title: t("tabs.duplicate"), group: 1 },
            ...(others.length ? [{ id: "others", title: t("tabs.closeOthers"), group: 1 }] : []),
            ...(right.length ? [{ id: "right", title: t("tabs.closeRight"), group: 1 }] : []),
            { id: "close", title: t("tabs.close"), group: 1 },
          ];
          const run = {
            pin: () => change((state) => togglePin(state, tab.id)),
            earlier: () => previous && change((state) => moveTab(state, tab.id, previous.id, false)),
            later: () => next && change((state) => moveTab(state, tab.id, next.id, true)),
            duplicate: () => create(tab.entries[tab.current]!.target, tab.id),
            others: () =>
              change((state) =>
                closeTabs(
                  state,
                  others.map(({ id }) => id),
                ),
              ),
            right: () =>
              change((state) =>
                closeTabs(
                  state,
                  right.map(({ id }) => id),
                ),
              ),
            close: () => change((state) => closeTabs(state, [tab.id])),
          };
          return (
            <View
              key={tab.id}
              style={[
                styles.tab,
                { height },
                previous?.pinned && !tab.pinned && { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.separator[scheme] },
              ]}
            >
              <NativeTabControl
                style={{ width: tab.pinned ? hitTarget.min : layout.sidebarRow.minTitleWidth * Math.min(fontScale, 2), height }}
                configuration={JSON.stringify({
                  title: tab.pinned ? "" : label,
                  ...(tab.pinned && { symbol: "pin.fill" }),
                  label: tab.pinned ? t("mobileCommands.pinnedTab", { title: label }) : label,
                  position: t("mobileCommands.tabPosition", { index: index + 1, total: pane.tabs.length }),
                  selected,
                })}
                onTabAction={() => change((state) => activate(state, tab.id))}
              />
              <NativeTabControl
                style={{ width: hitTarget.min, height }}
                configuration={JSON.stringify({
                  title: "",
                  symbol: "ellipsis",
                  label: t("mobileCommands.tabOptions", { title: label }),
                  menu,
                })}
                onTabAction={({ nativeEvent: { id } }) => run[id as keyof typeof run]?.()}
              />
            </View>
          );
        })}
      </ScrollView>
      <NativeTabControl
        style={{ width: hitTarget.min, height }}
        configuration={JSON.stringify({ title: "", symbol: "plus", label: t("tabs.new") })}
        onTabAction={() => create()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { flexDirection: "row", paddingHorizontal: space[1] },
});
