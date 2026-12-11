import { createContext, useContext, useEffect, useId, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native";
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
});
