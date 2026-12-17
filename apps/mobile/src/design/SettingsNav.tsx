import { useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol, NativeTaskKeys } from "../../modules/shell";
import { SettingsRow, SettingsSection } from "./SettingsList";
import { colors, hitTarget, radius, space, typography, type Scheme } from "./tokens";

export type SettingsNavItem = { id: string; label: string; symbol: string };

/**
 * The vertical navigation of a two-column settings screen, as iPadOS Settings draws it: a sidebar list on the grouped
 * background whose selected row is highlighted and whose content appears beside it. Rows are focusable for the
 * keyboard (Tab or Full Keyboard Access, Space or Return to select) and `onKey` receives ArrowUp and ArrowDown from the
 * shell's native key view.
 * VoiceOver reads each row as a button that is "selected" when it shows in the detail.
 */
export function SettingsNav({
  scheme,
  label,
  items,
  selected,
  onSelect,
  onKey,
  grouped,
}: {
  scheme: Scheme;
  /** Names the list for VoiceOver ("Account sections"). */
  label: string;
  items: readonly SettingsNavItem[];
  selected: string | undefined;
  onSelect(id: string): void;
  onKey?(key: string): void;
  /** An inset grouped list with disclosure chevrons, for the list that comes first in a compact window. */
  grouped?: boolean;
}) {
  const keys = useRef<{ focus(): Promise<void> }>(null);
  if (grouped) {
    return (
      <SettingsSection scheme={scheme}>
        {items.map((item) => (
          <SettingsRow
            key={item.id}
            scheme={scheme}
            symbol={item.symbol}
            label={item.label}
            // Without it VoiceOver reads the symbol's name and the chevron as well.
            accessibilityLabel={item.label}
            onPress={() => onSelect(item.id)}
          />
        ))}
      </SettingsSection>
    );
  }
  return (
    <View accessibilityRole="list" accessibilityLabel={label} style={styles.list}>
      {/* The arrow keys come from the shell's native key view, as in the task list: React Native delivers key-down events to a View on Android only. */}
      {onKey && (
        <NativeTaskKeys
          ref={keys}
          arrowsOnly
          style={styles.keys}
          accessible={false}
          pointerEvents="none"
          onLayout={() => void keys.current?.focus()}
          onTaskKey={({ nativeEvent }) => {
            if (nativeEvent.key === "previous") onKey("ArrowUp");
            else if (nativeEvent.key === "next") onKey("ArrowDown");
          }}
        />
      )}
      {items.map((item) => (
        <NavRow
          key={item.id}
          scheme={scheme}
          item={item}
          selected={item.id === selected}
          onSelect={() => {
            onSelect(item.id);
            void keys.current?.focus();
          }}
        />
      ))}
    </View>
  );
}

function NavRow({ scheme, item, selected, onSelect }: { scheme: Scheme; item: SettingsNavItem; selected: boolean; onSelect(): void }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      accessibilityState={{ selected }}
      focusable
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onSelect}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? colors.fillPressed[scheme] : selected ? colors.fillSelected[scheme] : hovered ? colors.fillHover[scheme] : "transparent",
          borderColor: focused ? colors.focusRing[scheme] : "transparent",
        },
      ]}
    >
      <NativeShellSymbol name={item.symbol} color={colors.tint[scheme]} style={styles.symbol} />
      <Text
        dynamicTypeRamp={typography.sidebarRow.textStyle}
        style={[
          styles.label,
          { color: colors.labelPrimary[scheme], fontWeight: selected ? typography.sidebarRowSelected.weight : typography.sidebarRow.weight },
        ]}
      >
        {item.label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { gap: space[0.5], padding: space[3] },
  keys: { height: 1, width: 1, position: "absolute" },
  row: {
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[3],
    paddingHorizontal: space[3],
    paddingVertical: space[2],
    borderRadius: radius.row,
    borderWidth: 2,
  },
  symbol: { width: 24, height: 24 },
  label: { flex: 1, fontSize: typography.sidebarRow.size, lineHeight: typography.sidebarRow.lineHeight },
});
