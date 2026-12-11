import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space, typography } from "../../../design/tokens";

export function EditorButton({
  label,
  detail,
  hint,
  disabled,
  selected,
  action,
  onPress,
}: {
  label: string;
  detail?: string;
  hint?: string;
  disabled?: boolean;
  selected?: boolean;
  action?: string;
  onPress: () => void;
}) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      accessibilityLabel={action ? [action, detail].filter(Boolean).join(", ") : undefined}
      accessibilityHint={hint}
      disabled={disabled}
      style={({ pressed }) => [styles.button, (selected || pressed) && { backgroundColor: colors.fillSelected[scheme] }]}
      onPress={onPress}
    >
      <EditorText tone={disabled ? "secondary" : "accent"}>{label}</EditorText>
      {detail && <EditorText tone="secondary">{detail}</EditorText>}
    </Pressable>
  );
}

export function EditorText({ children, tone = "primary" }: { children: ReactNode; tone?: "primary" | "secondary" | "accent" | "error" }) {
  const { scheme } = useAccountPresentation();
  const color =
    tone === "accent"
      ? colors.tint[scheme]
      : tone === "error"
        ? colors.danger[scheme]
        : tone === "secondary"
          ? colors.labelSecondary[scheme]
          : colors.labelPrimary[scheme];
  return (
    <Text maxFontSizeMultiplier={2} style={{ color, fontSize: typography.contentBody.size }}>
      {children}
    </Text>
  );
}

export function ChoiceRow({ children }: { children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return <View style={[styles.row, { borderColor: colors.separator[scheme] }]}>{children}</View>;
}

export function EditorInput({
  label,
  value,
  onChange,
  onFocus,
  onBlur,
  submit,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  submit: () => void;
}) {
  const { scheme } = useAccountPresentation();
  return (
    <TextInput
      accessibilityLabel={label}
      maxFontSizeMultiplier={2}
      placeholder={label}
      placeholderTextColor={colors.labelSecondary[scheme]}
      style={[styles.search, { color: colors.labelPrimary[scheme], borderColor: colors.separator[scheme] }]}
      clearButtonMode="while-editing"
      autoCapitalize="none"
      autoCorrect={false}
      value={value}
      onChangeText={onChange}
      onFocus={onFocus}
      onBlur={onBlur}
      returnKeyType="done"
      onSubmitEditing={submit}
    />
  );
}

const styles = StyleSheet.create({
  row: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: space[1],
  },
  button: {
    flexShrink: 1,
    minHeight: hitTarget.min,
    justifyContent: "center",
    paddingHorizontal: space[2],
    paddingVertical: space[1],
    borderRadius: radius.control,
  },
  search: {
    minHeight: hitTarget.min,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.control,
    fontSize: typography.contentBody.size,
    paddingHorizontal: space[2],
    paddingVertical: space[1],
  },
});
