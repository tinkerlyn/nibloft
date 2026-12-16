import { useCallback, useLayoutEffect, useRef, type ComponentRef, type ReactNode } from "react";
import { ScrollView, StyleSheet, View, type LayoutRectangle } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { PageAction } from "../design/PageAction";
import { colors, hitTarget, layout, space } from "../design/tokens";
import type { InspectorTab } from "./context";

type Props = {
  width: number;
  height: number;
  tabs?: readonly Pick<InspectorTab, "id" | "title">[];
  selected?: string;
  onSelect(id: string): void;
  onShare?: () => void;
  children: ReactNode;
};

const margin = layout.sidebarRow.horizontalInset;
const inset = space[1];

export function InspectorPane({ width, height, tabs, selected, onSelect, onShare, children }: Props) {
  const { scheme, t } = useAccountPresentation();
  const strip = useRef<ComponentRef<typeof ScrollView>>(null);
  const frames = useRef(new Map<string, LayoutRectangle>());
  const viewport = width - 2 * margin;
  // A long label can wrap within one viewport. Never stack whole rows of tabs above the panel.
  const maxWidth = Math.max(hitTarget.min, viewport - 2 * inset);
  const reveal = useCallback(() => {
    const frame = selected && frames.current.get(selected);
    if (!frame || viewport <= 0) return;
    // UIKit clamps the offset at either end. Keep the same focused control through resizes.
    strip.current?.scrollTo({ x: Math.max(0, frame.x + (frame.width - viewport) / 2), animated: false });
  }, [selected, viewport]);
  useLayoutEffect(reveal, [reveal]);

  return (
    <View collapsable={false} style={[styles.pane, { width, height }]}>
      {!!tabs?.length && (tabs.length > 1 || !selected) && (
        <ScrollView
          ref={strip}
          horizontal
          accessible={false}
          accessibilityRole="tablist"
          keyboardShouldPersistTaps="handled"
          style={styles.strip}
          contentContainerStyle={styles.row}
          onContentSizeChange={reveal}
        >
          {tabs.map(({ id, title }) => (
            <View
              key={id}
              style={{ maxWidth }}
              onLayout={({ nativeEvent }) => {
                frames.current.set(id, nativeEvent.layout);
                if (id === selected) reveal();
              }}
            >
              <PageAction
                scheme={scheme}
                role="tab"
                label={title}
                title={title}
                selected={id === selected}
                onPress={() => {
                  if (id === selected) reveal();
                  onSelect(id);
                }}
              />
            </View>
          ))}
        </ScrollView>
      )}
      {onShare && <PageAction scheme={scheme} label={t("share.button")} title={t("share.button")} symbol="square.and.arrow.up" onPress={onShare} />}
      {/* Keep the divider and panel as siblings so the panel fills the space below the header. */}
      <View style={[styles.separator, { backgroundColor: colors.separator[scheme] }]} />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  pane: { position: "absolute", top: 0, left: 0, paddingTop: margin, paddingHorizontal: margin, gap: space[1] },
  // Cancel the extra sibling gap so the hairline stays flush with the panel.
  separator: { height: StyleSheet.hairlineWidth, marginBottom: -space[1] },
  strip: { flexGrow: 0, flexShrink: 0 },
  row: { minHeight: layout.paneHeader.height, alignItems: "center", gap: space[1], paddingHorizontal: inset },
});
