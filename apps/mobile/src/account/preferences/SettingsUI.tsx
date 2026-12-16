import { isValidElement, useState, type ElementType, type ReactNode } from "react";
import { Pressable, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions, type TextInputProps } from "react-native";
import { MenuButton, SegmentedControl } from "../../../modules/controls";
import { NativeShellSymbol } from "../../../modules/shell";
import { SettingsCell, SettingsSection, rowKey, rows } from "../../design/SettingsList";
import { colors, hitTarget, radius, space, typeScale, typography } from "../../design/tokens";
import { useAccountPresentation } from "./AccountProvider";

type TextStyle = "body" | "detail" | "header" | "title";
const ramps = { body: typography.sidebarRow, detail: typography.propertyValue, header: typography.heading3, title: typography.heading1 };

export function SettingsText({ children, kind = "body" }: { children: ReactNode; kind?: TextStyle }) {
  const { scheme } = useAccountPresentation();
  const token = ramps[kind];
  return (
    <Text
      accessibilityRole={kind === "header" || kind === "title" ? "header" : undefined}
      dynamicTypeRamp={token.textStyle}
      style={{ fontSize: token.size, fontWeight: token.weight, color: (kind === "detail" ? colors.labelSecondary : colors.labelPrimary)[scheme] }}
    >
      {children}
    </Text>
  );
}

/** A titled section of an inset-grouped list; each child is one row. */
export function SettingsGroup({
  title,
  footer,
  switchRow = SettingsSwitch,
  children,
}: {
  title?: string;
  footer?: string;
  switchRow?: ElementType;
  children: ReactNode;
}) {
  const { scheme } = useAccountPresentation();
  return (
    <SettingsSection scheme={scheme} header={title} footer={footer}>
      {rows(children).map((child, index) => (
        <SettingsCell key={rowKey(child, index)} style={isValidElement(child) && (child.type === Choices || child.type === switchRow) && styles.controlCell}>
          {child}
        </SettingsCell>
      ))}
    </SettingsSection>
  );
}

/** A secondary action: the iPadOS gray button (UIButton.Configuration.gray), or red text when destructive. */
export function SettingsButton({
  label,
  accessibilityLabel,
  accessibilityHint,
  accessibilityValue,
  onPress,
  disabled,
  checked,
  destructive,
  fullWidth,
  textScale,
}: {
  label: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityValue?: string;
  onPress: () => void;
  disabled?: boolean;
  checked?: boolean;
  destructive?: boolean;
  fullWidth?: boolean;
  textScale?: number;
}) {
  const { scheme } = useAccountPresentation();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityValue={accessibilityValue ? { text: accessibilityValue } : undefined}
      accessibilityRole={checked === undefined ? "button" : "radio"}
      accessibilityState={{ disabled, checked }}
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        fullWidth && styles.fullWidth,
        focused && { borderColor: colors.focusRing[scheme] },
        {
          backgroundColor: (pressed ? colors.fillPressed : hovered ? colors.fillHover : checked ? colors.selectionFill : colors.fillSecondary)[scheme],
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Text
        allowFontScaling={textScale === undefined}
        dynamicTypeRamp={typography.cardBody.textStyle}
        style={{
          fontSize: typography.cardBody.size * (textScale ?? 1),
          fontWeight: "600",
          textAlign: fullWidth ? "center" : undefined,
          color: disabled ? colors.labelSecondary[scheme] : destructive ? colors.danger[scheme] : colors.tint[scheme],
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Inline segments are opt-in. Let UIKit measure translated segment titles and Yoga wrap the
 * label independently. A menu keeps the complete selected value visible when segments won't fit. */
export function Choices<T extends string | number | boolean | null>({
  label,
  choices,
  value,
  onChange,
  disabled,
  hideLabel,
  segmented,
}: {
  label: string;
  choices: readonly { label: string; value: T; swatch?: string }[];
  value: T | undefined;
  hideLabel?: boolean;
  segmented?: boolean;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [available, setAvailable] = useState(0);
  const [measurement, setMeasurement] = useState<{ key: string; width: number }>();
  const key = JSON.stringify([fontScale, ...choices.map((choice) => choice.label)]);
  const selected = choices.find((choice) => choice.value === value);
  const showSegments = segmented && fontScale < typeScale.accessibility && (measurement?.key !== key || !available || measurement.width <= available);
  // In a wrapping toolbar the host takes its child's width. Keep the measured width
  // across remounts, and let the menu track the entire row when the pane grows.
  const standaloneWidth = showSegments && measurement?.key === key ? measurement.width : "100%";
  const title = !hideLabel && (
    <View style={styles.choiceLabel} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <SettingsText>{label}</SettingsText>
    </View>
  );
  return (
    <View
      style={hideLabel && segmented && { width: standaloneWidth, maxWidth: "100%" }}
      onLayout={segmented ? ({ nativeEvent }) => setAvailable(nativeEvent.layout.width) : undefined}
    >
      {showSegments ? (
        <View style={styles.choiceLine}>
          {title}
          <SegmentedControl
            key={key}
            label={label}
            choices={choices}
            value={value}
            disabled={disabled}
            style={styles.segments}
            onMeasure={({ width }) => setMeasurement({ key, width })}
            onChange={(next) => {
              if (!disabled && next !== undefined) onChange(next);
            }}
          />
        </View>
      ) : (
        <>
          {/* The text sizes the row. The real UIButton covers it and is the only accessibility element. */}
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.choiceLine}>
            {title}
            <View style={[styles.choiceValue, hideLabel && styles.fullWidthValue]}>
              {selected?.swatch && <View style={[styles.swatch, { backgroundColor: selected.swatch }]} />}
              <Text
                dynamicTypeRamp={typography.sidebarRow.textStyle}
                style={[styles.value, { color: (disabled ? colors.labelSecondary : colors.tint)[scheme] }]}
              >
                {selected?.label ?? "—"}
              </Text>
              <NativeShellSymbol name="chevron.up.chevron.down" color={(disabled ? colors.labelSecondary : colors.tint)[scheme]} style={styles.indicator} />
            </View>
          </View>
          <MenuButton
            variant="plain"
            indicator={false}
            accessibilityLabel={label}
            accessibilityValue={selected?.label}
            disabled={disabled || !choices.length}
            style={styles.menu}
            items={choices.map((choice) => ({ id: JSON.stringify(choice.value), title: choice.label, checked: choice === selected }))}
            onPick={(id) => {
              // Accounts and other live options can change order while the menu is open.
              const choice = choices.find((item) => JSON.stringify(item.value) === id);
              if (!disabled && choice && choice !== selected) onChange(choice.value);
            }}
          />
        </>
      )}
    </View>
  );
}

export function SettingsSwitch({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.toggle}>
      <View style={styles.toggleLabel} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <SettingsText>{label}</SettingsText>
      </View>
      <Switch
        style={styles.switch}
        hitSlop={8}
        accessibilityLabel={label}
        accessibilityRole="switch"
        accessibilityState={{ checked: value, disabled }}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
      />
    </View>
  );
}

export function SettingsInput({ label, swatch, ...props }: TextInputProps & { label: string; swatch?: string }) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const minHeight = Math.max(hitTarget.min, Math.ceil(typography.sidebarRow.lineHeight * fontScale) + 2 * space[2]);
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <View style={styles.fieldLabel} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {swatch && <View style={[styles.swatch, { backgroundColor: swatch }]} />}
        <View style={styles.toggleLabel}>
          <SettingsText>{label}</SettingsText>
        </View>
      </View>
      <TextInput
        {...props}
        accessibilityLabel={label}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          setFocused(false);
          props.onBlur?.(event);
        }}
        placeholderTextColor={colors.labelSecondary[scheme]}
        style={[
          styles.input,
          {
            minHeight,
            color: colors.labelPrimary[scheme],
            backgroundColor: colors.fillSecondary[scheme],
            borderColor: focused ? colors.focusRing[scheme] : "transparent",
          },
        ]}
      />
    </View>
  );
}

export const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] },
  field: { gap: space[1.5] },
  fieldLabel: { flexDirection: "row", alignItems: "center", gap: space[2] },
  button: {
    minHeight: hitTarget.min,
    minWidth: hitTarget.min,
    maxWidth: "100%",
    justifyContent: "center",
    alignItems: "center",
    paddingVertical: space[1.5],
    paddingHorizontal: space[4],
    borderRadius: radius.capsule,
    borderWidth: 1,
    borderColor: "transparent",
  },
  fullWidth: { width: "100%", alignItems: "center" },
  input: { borderWidth: 1, borderRadius: radius.row, paddingHorizontal: space[3], paddingVertical: space[2], fontSize: typography.sidebarRow.size },
  controlCell: { paddingVertical: 0 },
  switch: { alignSelf: "center" },
  choiceLine: {
    minHeight: hitTarget.min,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    alignContent: "center",
    justifyContent: "space-between",
    columnGap: space[3],
    rowGap: space[1],
    paddingVertical: space[1.5],
  },
  choiceLabel: { maxWidth: "100%" },
  choiceValue: { flexDirection: "row", alignItems: "center", maxWidth: "100%", gap: space[1.5] },
  fullWidthValue: { flex: 1, justifyContent: "space-between" },
  value: { flexShrink: 1, fontSize: typography.sidebarRow.size },
  indicator: { width: 14, height: 18 },
  swatch: { width: 16, height: 16, borderRadius: radius.capsule },
  menu: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%" },
  segments: { maxWidth: "100%", minHeight: hitTarget.min },
  toggle: { minHeight: hitTarget.min, paddingVertical: space[2], flexDirection: "row", alignItems: "center", gap: space[3] },
  toggleLabel: { flex: 1 },
});
