import { Children, Fragment, cloneElement, isValidElement, type Key, type ReactNode } from "react";
import { Pressable, StyleSheet, Switch, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { colors, hitTarget, layout, radius, space, typography, type Scheme } from "./tokens";

/**
 * An inset-grouped settings list, as iPadOS Settings draws it: sections of rows on the grouped background, a small
 * header above each section and an optional footer below, rows divided by hairlines. Use it on settings screens and
 * inside a Sheet (`grouped`).
 */
export function SettingsList({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.list, style]}>{children}</View>;
}

/** The screen background a SettingsList sits on. */
export const groupedBackground = colors.sidebarBackground;

/**
 * Flattens fragments and drops empty children, so each real child becomes one row. Every row keeps a stable key (its
 * place in the source, not in the filtered list), so a conditional row appearing above doesn't remount the rows below.
 */
export function rows(children: ReactNode, prefix = ""): ReactNode[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return [child];
    const key = prefix + String(child.key);
    return child.type === Fragment ? rows(child.props.children, key + "/") : [cloneElement(child, { key })];
  });
}

/** The key a row was given by `rows`, for the element that wraps it. */
export function rowKey(row: ReactNode, index: number): Key {
  return isValidElement(row) && row.key !== null ? row.key : index;
}

export function SettingsSection({ scheme, header, footer, children }: { scheme: Scheme; header?: string; footer?: ReactNode; children: ReactNode }) {
  const items = rows(children);
  return (
    <View style={styles.section}>
      {header && (
        <Text
          accessibilityRole="header"
          dynamicTypeRamp={typography.sidebarSection.textStyle}
          style={[styles.header, { color: colors.labelSecondary[scheme] }]}
        >
          {header}
        </Text>
      )}
      {items.length > 0 && (
        <View style={[styles.box, { backgroundColor: colors.background[scheme] }]}>
          {items.map((item, index) => (
            <View key={rowKey(item, index)}>
              {index > 0 && <View style={[styles.separator, { backgroundColor: colors.separator[scheme] }]} />}
              {item}
            </View>
          ))}
        </View>
      )}
      {footer !== undefined && (
        <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.footer, { color: colors.labelSecondary[scheme] }]}>
          {footer}
        </Text>
      )}
    </View>
  );
}

/** A row's own padding, for free-form content (a text, a control on its own line). */
export function SettingsCell({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.cell, style]}>{children}</View>;
}

export function SettingsRow({
  scheme,
  label,
  value,
  detail,
  symbol,
  onPress,
  chevron = !!onPress,
  destructive,
  tinted,
  disabled,
  accessory,
  accessibilityLabel,
  accessibilityHint,
}: {
  scheme: Scheme;
  label: string;
  /** Trailing, secondary: the current value. */
  value?: string;
  /** A second line under the label. */
  detail?: string;
  /** SF Symbol before the label. */
  symbol?: string;
  onPress?(): void;
  chevron?: boolean;
  /** Red label: a destructive action, at the end of its section. */
  destructive?: boolean;
  /** Tint label: an action row (Sign in, Add). */
  tinted?: boolean;
  disabled?: boolean;
  /** A trailing control: a Switch, a PopUpButton, a Stepper. */
  accessory?: ReactNode;
  accessibilityLabel?: string;
  accessibilityHint?: string;
}) {
  const labelColor = disabled ? colors.labelTertiary : destructive ? colors.danger : tinted ? colors.tint : colors.labelPrimary;
  const body = (
    <>
      {symbol && <NativeShellSymbol name={symbol} color={(destructive ? colors.danger : colors.tint)[scheme]} style={styles.symbol} />}
      <View style={styles.labels}>
        <Text dynamicTypeRamp={typography.sidebarRow.textStyle} style={[styles.label, { color: labelColor[scheme] }]}>
          {label}
        </Text>
        {detail && (
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.detail, { color: colors.labelSecondary[scheme] }]}>
            {detail}
          </Text>
        )}
      </View>
      {value !== undefined && (
        <Text numberOfLines={1} dynamicTypeRamp={typography.sidebarRow.textStyle} style={[styles.value, { color: colors.labelSecondary[scheme] }]}>
          {value}
        </Text>
      )}
      {accessory}
      {chevron && <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={styles.chevron} />}
    </>
  );
  if (!onPress) return <View style={styles.row}>{body}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? (value ? `${label}, ${value}` : undefined)}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      {body}
    </Pressable>
  );
}

/** A row with a system switch (default tint, as iPadOS Settings). */
export function SettingsToggleRow({
  scheme,
  label,
  detail,
  value,
  onChange,
  disabled,
}: {
  scheme: Scheme;
  label: string;
  detail?: string;
  value: boolean;
  onChange(value: boolean): void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.labels} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Text
          dynamicTypeRamp={typography.sidebarRow.textStyle}
          style={[styles.label, { color: (disabled ? colors.labelTertiary : colors.labelPrimary)[scheme] }]}
        >
          {label}
        </Text>
        {detail && (
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.detail, { color: colors.labelSecondary[scheme] }]}>
            {detail}
          </Text>
        )}
      </View>
      <Switch
        style={styles.switch}
        hitSlop={8}
        accessibilityLabel={label}
        accessibilityHint={detail}
        accessibilityRole="switch"
        accessibilityState={{ checked: value, disabled }}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  list: { width: "100%", maxWidth: layout.sheet.formWidth, alignSelf: "center", gap: space[6] },
  section: { gap: space[1.5] },
  header: {
    paddingHorizontal: space[4],
    fontSize: typography.sidebarSection.size,
    lineHeight: typography.sidebarSection.lineHeight,
    fontWeight: typography.sidebarSection.weight,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  footer: { paddingHorizontal: space[4], fontSize: typography.cardMeta.size, lineHeight: typography.cardMeta.lineHeight },
  box: { borderRadius: radius.card, overflow: "hidden" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space[4] },
  cell: { minHeight: hitTarget.min, justifyContent: "center", paddingHorizontal: space[4], paddingVertical: space[2], gap: space[2] },
  row: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[3], paddingHorizontal: space[4], paddingVertical: space[2] },
  switch: { alignSelf: "center" },
  symbol: { width: 22, height: 22 },
  labels: { flex: 1, gap: space[0.5] },
  label: { fontSize: typography.sidebarRow.size, lineHeight: typography.sidebarRow.lineHeight },
  detail: { fontSize: typography.cardMeta.size, lineHeight: typography.cardMeta.lineHeight },
  value: { flexShrink: 1, maxWidth: "50%", fontSize: typography.sidebarRow.size, textAlign: "right" },
  chevron: { width: 12, height: 12 },
});
