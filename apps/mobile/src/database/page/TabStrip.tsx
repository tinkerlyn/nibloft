import { useEffect, useRef } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type ScrollViewInstance } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import type { LayoutTab, PresentationLayout } from "../../reuse/presentation";
import { tabNumber } from "./contents";

type Props = { layout: PresentationLayout; tabs: readonly LayoutTab[]; open: LayoutTab; choose: (tab: LayoutTab) => void; onLayout: (event: LayoutChangeEvent) => void };

/** The tabs of an item's page, as on the web (`PageTabBar` there): a row that scrolls sideways where they don't fit. */
export function TabStrip({ layout, tabs, open, choose, onLayout }: Props) {
  const { t, scheme } = useAccountPresentation();
  const strip = useRef<ScrollViewInstance>(null);
  const places = useRef(new Map<string, { x: number; width: number }>());
  const seen = useRef({ x: 0, width: 0 });
  // The open one can be seen.
  const show = () => {
    const at = places.current.get(open.id);
    const { x, width } = seen.current;
    if (at && width && (at.x < x || at.x + at.width > x + width)) strip.current?.scrollTo({ x: Math.max(0, at.x - space[6]), animated: false });
  };
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => latest.current(), [open.id]);
  return (
    <View onLayout={onLayout} style={[styles.bar, { borderColor: colors.separator[scheme] }]}>
      <ScrollView
        ref={strip}
        horizontal
        accessible={false}
        accessibilityRole="tablist"
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={64}
        keyboardShouldPersistTaps="handled"
        accessibilityLabel={t("page.tabs")}
        onScroll={({ nativeEvent }) => {
          seen.current.x = nativeEvent.contentOffset.x;
        }}
        onLayout={({ nativeEvent }) => {
          seen.current.width = nativeEvent.layout.width;
          show();
        }}
      >
        {tabs.map((tab) => {
          const selected = tab.id === open.id;
          const name = tab.name || t("page.tabNumber", { number: tabNumber(layout, tab) });
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityLabel={name}
              accessibilityState={{ selected }}
              accessibilityShowsLargeContentViewer
              accessibilityLargeContentTitle={name}
              onPress={() => choose(tab)}
              onLayout={({ nativeEvent }) => {
                places.current.set(tab.id, nativeEvent.layout);
                if (selected) show();
              }}
              style={({ pressed }) => [
                styles.tab,
                { borderColor: selected ? colors.labelPrimary[scheme] : "transparent" },
                pressed && { backgroundColor: colors.fillPressed[scheme] },
              ]}
            >
              <Text
                numberOfLines={1}
                dynamicTypeRamp={typography.propertyName.textStyle}
                style={[styles.name, { color: colors[selected ? "labelPrimary" : "labelSecondary"][scheme] }, selected && styles.selected]}
              >
                {name}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { borderBottomWidth: StyleSheet.hairlineWidth, marginTop: space[2] },
  tab: { minHeight: hitTarget.min, minWidth: hitTarget.min, maxWidth: 280, justifyContent: "center", paddingHorizontal: space[3], borderBottomWidth: 2 },
  name: { fontSize: typography.propertyName.size },
  selected: { fontWeight: "600" },
});
