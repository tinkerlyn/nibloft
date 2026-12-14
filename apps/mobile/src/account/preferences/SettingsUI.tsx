import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions, type TextInputProps } from "react-native";
import { PopUpButton, SegmentedControl } from "../../../modules/controls";
import { SettingsCell, SettingsSection, rowKey, rows } from "../../design/SettingsList";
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

/** A titled section of an inset-grouped list; each child is one row. */
export function SettingsGroup({ title, footer, children }: { title: string; footer?: string; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <SettingsSection scheme={scheme} header={title} footer={footer}>
      {rows(children).map((child, index) => (
        <SettingsCell key={rowKey(child, index)}>{child}</SettingsCell>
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
      hitSlop={4}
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

/** Up to three short choices: a segmented control. More, or longer: a pop-up button (Language, Date order). */
export function prefersSegments(labels: readonly string[]) {
  return labels.length <= 3 && labels.every((label) => label.length <= 14);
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
  const labels = choices.map((choice) => choice.label);
  const index = choices.findIndex((choice) => choice.value === value);
  const control = prefersSegments(labels) ? (
    <SegmentedControl
      label={label}
      choices={choices.map((choice, position) => ({ label: choice.label, value: position }))}
      value={index}
      disabled={disabled}
      onChange={(position) => {
        const choice = choices[position];
        if (choice) onChange(choice.value);
      }}
    />
  ) : (
    <PopUpButton
      label={label}
      options={choices.map((choice, position) => ({ value: String(position), label: choice.label }))}
      value={String(index)}
      disabled={disabled}
      onChange={(position) => {
        const choice = choices[Number(position)];
        if (choice) onChange(choice.value);
      }}
    />
  );
  if (hideLabel) return <View style={styles.choiceAlone}>{control}</View>;
  return (
    <View style={styles.toggle}>
      <View style={styles.toggleLabel} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <SettingsText>{label}</SettingsText>
      </View>
      {control}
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
  button: {
    minHeight: 36,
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
  choiceAlone: { alignItems: "flex-start" },
  toggle: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[3] },
  toggleLabel: { flex: 1 },
});
