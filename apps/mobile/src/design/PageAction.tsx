import { useState, type ComponentRef, type Ref } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeMenuButton } from "../../modules/popover";
import { NativeShellSymbol } from "../../modules/shell";
import { colors, hitTarget, radius, space, typography, type Scheme } from "./tokens";

type Appearance = {
  scheme: Scheme;
  label: string;
  title?: string;
  symbol?: string;
};

type Command = Appearance & {
  onPress(): void;
  disabled?: boolean;
  hint?: string;
  selected?: boolean;
  role?: "button" | "tab";
  value?: string;
  ref?: Ref<ComponentRef<typeof Pressable>>;
};

/** Routine page commands use the sidebar's quiet foreground. Keep links and primary actions separate. */
export function PageAction({ scheme, label, title, symbol, onPress, disabled, hint, selected, role = "button", value, ref }: Command) {
  const [hovered, setHovered] = useState(false);
  const color = (disabled ? colors.labelTertiary : selected ? colors.labelPrimary : colors.labelSecondary)[scheme];
  return (
    <Pressable
      ref={ref}
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityShowsLargeContentViewer={!title}
      accessibilityLargeContentTitle={label}
      accessibilityState={{ disabled, selected }}
      accessibilityHint={hint}
      accessibilityValue={value ? { text: value } : undefined}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [
        styles.target,
        title ? styles.titled : styles.icon,
        {
          backgroundColor: pressed
            ? colors.fillPressed[scheme]
            : selected
              ? colors.fillSelected[scheme]
              : hovered && !disabled
                ? colors.fillHover[scheme]
                : undefined,
        },
      ]}
    >
      {symbol && <NativeShellSymbol name={symbol} color={color} style={styles.glyph} />}
      {title && (
        <Text dynamicTypeRamp={typography.treeTitle.textStyle} style={[styles.text, { color }]}>
          {title}
        </Text>
      )}
    </Pressable>
  );
}

type Menu = Appearance & { symbol: string; menu: string; onPick(id: string): void };

/** Let UIKit own the whole hit area, menu, pointer interaction and accessibility element. */
export function PageMenu({ scheme, label, title, symbol, menu, onPick }: Menu) {
  const button = (
    <NativeMenuButton
      label={label}
      title={title}
      symbol={symbol}
      color={colors.labelSecondary[scheme]}
      menu={menu}
      onMenuAction={({ nativeEvent }) => onPick(nativeEvent.id)}
      style={title ? StyleSheet.absoluteFill : [styles.target, styles.icon]}
    />
  );
  if (!title) return button;
  // The Expo host has no Yoga intrinsic size. Reserve the scaled title and glyph in-flow,
  // even on the first frame, without a second spoken label or a native size-event dependency.
  return (
    <View style={[styles.target, styles.titled]}>
      <View style={symbol === "chevron.down" ? styles.nativeGlyph : styles.nativeWideGlyph} />
      <Text
        accessible={false}
        accessibilityElementsHidden
        dynamicTypeRamp={typography.treeTitle.textStyle}
        numberOfLines={symbol === "chevron.down" ? 1 : undefined}
        style={[styles.text, { opacity: 0 }]}
      >
        {title}
      </Text>
      {button}
    </View>
  );
}

const styles = StyleSheet.create({
  target: { minWidth: hitTarget.min, minHeight: hitTarget.min, maxWidth: "100%", borderRadius: radius.row, justifyContent: "center", alignItems: "center" },
  icon: { width: hitTarget.min },
  titled: { flexDirection: "row", flexShrink: 1, paddingHorizontal: space[2], paddingVertical: space[1], gap: space[1] },
  glyph: { width: 18, height: 18 },
  // UIKit's own button takes up to 3 points more than its title, symbol and insets add up to, at every text size: without
  // them it cuts the title.
  nativeGlyph: { width: 22, height: 18 },
  /** A clock is wider than a chevron or a plus. */
  nativeWideGlyph: { width: 25, height: 18 },
  text: { fontSize: typography.treeTitle.size, flexShrink: 1 },
});
