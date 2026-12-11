import { useState, type ReactNode } from "react";
import { PlatformColor, Pressable, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions, type TextInputProps } from "react-native";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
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

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={[styles.group, { borderColor: colors.separator[scheme], backgroundColor: colors.background[scheme] }]}>
      <SettingsText kind="header">{title}</SettingsText>
      {children}
    </View>
  );
}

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
        {
          borderColor: (focused || checked ? colors.focusRing : colors.separator)[scheme],
          backgroundColor: (pressed ? colors.fillPressed : hovered ? colors.fillHover : checked ? colors.fillSelected : colors.background)[scheme],
        },
      ]}
    >
      <Text
        allowFontScaling={textScale === undefined}
        dynamicTypeRamp={typography.button.textStyle}
        style={{
          fontSize: typography.button.size * (textScale ?? 1),
          fontWeight: checked ? typography.button.weight : typography.sidebarRow.weight,
          color: disabled ? colors.labelSecondary[scheme] : destructive ? PlatformColor("systemRed") : colors.tint[scheme],
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function Choices<T>({
  label,
  choices,
  value,
  onChange,
  disabled,
  hideLabel,
}: {
  label: string;
  choices: readonly { label: string; value: T }[];
  value: T | undefined;
  hideLabel?: boolean;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.field}>
      {!hideLabel && <SettingsText>{label}</SettingsText>}
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.actions}>
        {choices.map((choice) => (
          <SettingsButton
            key={String(choice.value)}
            label={choice.label}
            checked={value === choice.value}
            onPress={() => {
              if (value !== choice.value) onChange(choice.value);
            }}
            disabled={disabled}
          />
        ))}
      </View>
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
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.toggle}>
      <View style={styles.toggleLabel} accessible={false} accessibilityElementsHidden>
        <SettingsText>{label}</SettingsText>
      </View>
      <Switch
        hitSlop={8}
        accessibilityLabel={label}
        accessibilityRole="switch"
        accessibilityState={{ checked: value, disabled }}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ true: colors.tint[scheme] }}
      />
    </View>
  );
}

export function SettingsInput({ label, ...props }: TextInputProps & { label: string }) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const minHeight = Math.max(hitTarget.min, Math.ceil(typography.sidebarRow.lineHeight * fontScale) + 2 * space[2]);
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <SettingsText>{label}</SettingsText>
      <TextInput
        {...props}
        accessibilityLabel={label}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          setFocused(false);
          props.onBlur?.(event);
        }}
        placeholderTextColor={colors.labelSecondary[scheme]}
        style={[styles.input, { minHeight, color: colors.labelPrimary[scheme], borderColor: (focused ? colors.focusRing : colors.separatorStrong)[scheme] }]}
      />
    </View>
  );
}

export const styles = StyleSheet.create({
  group: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, padding: space[4], gap: space[3] },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] },
  field: { gap: space[1.5] },
  button: {
    minHeight: hitTarget.min,
    minWidth: hitTarget.min,
    maxWidth: "100%",
    justifyContent: "center",
    alignItems: "flex-start",
    paddingVertical: space[2],
    paddingHorizontal: space[3],
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fullWidth: { width: "100%", alignItems: "center" },
  input: { borderWidth: 1, borderRadius: radius.control, padding: space[2], fontSize: typography.sidebarRow.size },
  toggle: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[3] },
  toggleLabel: { flex: 1 },
});
