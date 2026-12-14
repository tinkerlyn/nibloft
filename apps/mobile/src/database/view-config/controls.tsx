import { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space } from "../../design/tokens";

export const InputValidity = createContext<(id: string, invalid: boolean) => void>(() => undefined);

export type Choice = { id: string; label: string };
export type OpenPicker = (label: string, value: string, options: readonly Choice[], change: (value: string) => void) => void;

export function Action({ label, press, disabled, selected }: { label: string; press: () => void; disabled?: boolean; selected?: boolean }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole={selected === undefined ? "button" : "radio"}
      accessibilityState={selected === undefined ? { disabled } : { disabled, checked: selected }}
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [
        styles.control,
        {
          backgroundColor: pressed || selected ? colors.fillSelected[scheme] : colors.fillSecondary[scheme],
        },
      ]}
    >
      <Text style={{ color: disabled ? colors.labelSecondary[scheme] : colors.tint[scheme], flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

/** An inset-grouped section, as in Settings. Until the shared settings list (WP3) lands. */
export function SettingsGroup({ title, children }: { title?: string; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.groupBlock}>
      {title && (
        <Text accessibilityRole="header" style={[styles.groupTitle, { color: colors.labelSecondary[scheme] }]}>
          {title}
        </Text>
      )}
      <View style={[styles.group, { backgroundColor: colors.fillSecondary[scheme] }]}>{children}</View>
    </View>
  );
}

/** A settings row: label, current value and a chevron when it opens more settings. */
export function SettingsRow({
  label,
  value,
  press,
  disabled,
  destructive,
  chevron = !!press,
  last,
}: {
  label: string;
  value?: string;
  press?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  chevron?: boolean;
  last?: boolean;
}) {
  const { scheme } = useAccountPresentation();
  const tone = disabled
    ? colors.labelSecondary[scheme]
    : destructive
      ? colors.danger[scheme]
      : press && !chevron
        ? colors.tint[scheme]
        : colors.labelPrimary[scheme];
  return (
    <Pressable
      accessibilityRole={press ? "button" : "text"}
      accessibilityLabel={value ? label + ", " + value : label}
      accessibilityState={press ? { disabled } : undefined}
      disabled={disabled || !press}
      onPress={press}
      style={({ pressed }) => [
        styles.settingsRow,
        pressed && { backgroundColor: colors.fillPressed[scheme] },
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.separator[scheme] },
      ]}
    >
      <Text style={[styles.settingsLabel, { color: tone }]}>{label}</Text>
      {!!value && (
        <Text numberOfLines={1} style={[styles.settingsValue, { color: colors.labelSecondary[scheme] }]}>
          {value}
        </Text>
      )}
      {chevron && !disabled && <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={styles.chevron} />}
    </Pressable>
  );
}

export function Heading({ children }: { children: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <Text accessibilityRole="header" style={[styles.heading, { color: colors.labelPrimary[scheme] }]}>
      {children}
    </Text>
  );
}

export function Field({ label, ...input }: TextInputProps & { label: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.field}>
      <Text accessible={false} style={{ color: colors.labelSecondary[scheme] }}>
        {label}
      </Text>
      <TextInput
        {...input}
        accessibilityLabel={label}
        placeholderTextColor={colors.labelSecondary[scheme]}
        style={[styles.control, { backgroundColor: colors.fillSecondary[scheme], color: colors.labelPrimary[scheme] }]}
      />
    </View>
  );
}

export function ChoiceField({
  label,
  value,
  options,
  open,
  change,
}: {
  label: string;
  value: string;
  options: readonly Choice[];
  open: OpenPicker;
  change: (value: string) => void;
}) {
  const { scheme, t } = useAccountPresentation();
  const selected = options.find((option) => option.id === value)?.label ?? (value || t("common.choose"));
  return (
    <View style={styles.field}>
      <Text accessible={false} style={{ color: colors.labelSecondary[scheme] }}>
        {label}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={{ text: selected }}
        onPress={() => open(label, value, options, change)}
        style={[styles.control, { backgroundColor: colors.fillSecondary[scheme] }]}
      >
        <Text style={{ color: colors.tint[scheme] }}>{selected}</Text>
      </Pressable>
    </View>
  );
}

export function InputDraft({
  label,
  initial,
  valid,
  change,
  ...props
}: {
  label: string;
  initial: string;
  valid: (text: string) => boolean;
  change: (text: string) => void;
} & Pick<TextInputProps, "keyboardType" | "placeholder" | "maxLength">) {
  const { t, scheme } = useAccountPresentation();
  const [text, setText] = useState(initial);
  const accepted = valid(text);
  const mark = useContext(InputValidity);
  const id = useId();
  useEffect(() => {
    mark(id, !accepted);
    return () => mark(id, false);
  }, [accepted, id, mark]);
  return (
    <View style={styles.field}>
      <Field
        {...props}
        label={label}
        value={text}
        onChangeText={(value) => {
          setText(value);
          if (valid(value)) change(value);
        }}
      />
      {!accepted && (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.labelSecondary[scheme] }}>
          {t("mobileDatabase.invalidValue")}
        </Text>
      )}
    </View>
  );
}

export const styles = StyleSheet.create({
  sheet: { flex: 1, minWidth: 0 },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], padding: space[3] },
  heading: { fontWeight: "600", flexShrink: 1 },
  content: { padding: space[3], gap: space[3] },
  block: { paddingVertical: space[2], borderBottomWidth: StyleSheet.hairlineWidth, gap: space[2] },
  row: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
  field: { gap: space[1] },
  control: { minHeight: hitTarget.min, paddingHorizontal: space[3], paddingVertical: space[2], borderRadius: radius.control, justifyContent: "center" },
  groupBlock: { gap: space[1.5] },
  groupTitle: { paddingHorizontal: space[3], fontSize: 13 },
  group: { borderRadius: radius.row, overflow: "hidden" },
  settingsRow: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[3], paddingVertical: space[2] },
  settingsLabel: { flexShrink: 1, flexGrow: 1 },
  settingsValue: { flexShrink: 1, maxWidth: "55%", textAlign: "right" },
  chevron: { width: 10, height: 16 },
});
