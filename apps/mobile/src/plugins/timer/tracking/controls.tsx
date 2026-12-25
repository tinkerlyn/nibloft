import { useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { ConnectionError } from "../../../connection/errors";
import { colors, hitTarget, radius, space, typography } from "../../../design/tokens";
import type { MessageKey } from "../../../reuse/i18n";

export function trackingError(error: unknown): MessageKey {
  if (error instanceof ConnectionError) {
    if (error.code === "offline" || error.code === "timeout") return "mobileTracker.offline";
    if (error.details.serverCode === "plugins_off") return "policy.pluginsOff";
    if (error.details.serverCode === "timer_columns") return "mobileTracker.wrongColumn";
    if (error.details.status === 403) return "error.forbidden";
    if (error.details.status === 404) return "error.notFound";
    if (error.details.status === 423 || error.code === "locked") return "error.pageLocked";
  }
  return "mobileTimer.saveError";
}

export function useTrackerResource<T>(load: (() => Promise<T>) | undefined) {
  const [result, setResult] = useState<{ load: () => Promise<T>; data?: T; error?: MessageKey }>();
  useEffect(() => {
    if (!load) return;
    let active = true;
    void load().then(
      (data) => {
        if (active) setResult({ load, data });
      },
      (error: unknown) => {
        if (active) setResult({ load, error: trackingError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [load]);
  return result?.load === load ? result : undefined;
}

export function TrackerText({ children, heading, status }: { children: ReactNode; heading?: boolean; status?: boolean }) {
  const { scheme } = useAccountPresentation();
  useEffect(() => {
    if (status && typeof children === "string" && children) AccessibilityInfo.announceForAccessibility(children);
  }, [children, status]);
  return (
    <Text
      accessibilityRole={heading ? "header" : undefined}
      accessibilityLiveRegion={status ? "polite" : undefined}
      style={{ color: colors.labelPrimary[scheme], fontSize: typography.contentBody.size, fontWeight: heading ? "600" : "400" }}
    >
      {children}
    </Text>
  );
}

export function TrackerButton({
  title,
  onPress,
  disabled,
  selected,
  accessibilityLabel,
  accessibilityHint,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
}) {
  const { scheme } = useAccountPresentation();
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      focusable={!disabled}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setFocused(true)}
      onHoverOut={() => setFocused(false)}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityRole={selected === undefined ? "button" : "radio"}
      accessibilityState={{ disabled, checked: selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        controlStyles.control,
        {
          backgroundColor: (pressed ? colors.fillPressed : focused || selected ? colors.fillHover : colors.fillSecondary)[scheme],
          borderColor: (focused || selected ? colors.tint : colors.fillSecondary)[scheme],
        },
      ]}
    >
      <Text style={{ color: (disabled ? colors.labelTertiary : colors.labelPrimary)[scheme], fontSize: typography.button.size }}>{title}</Text>
    </Pressable>
  );
}

export function TrackerInput({ label, ...props }: TextInputProps & { label: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={controlStyles.stack}>
      <TrackerText>{label}</TrackerText>
      <TextInput
        {...props}
        accessibilityLabel={label}
        style={[
          controlStyles.control,
          {
            color: colors.labelPrimary[scheme],
            backgroundColor: colors.fillSecondary[scheme],
            borderColor: colors.separatorStrong[scheme],
            fontSize: typography.contentBody.size,
          },
        ]}
      />
    </View>
  );
}

export type Choice = readonly [id: string, title: string];
export function TrackerChoice({
  label,
  choices,
  value,
  select,
  disabled,
}: {
  label: string;
  choices: readonly Choice[];
  value: string;
  select: (id: string) => void;
  disabled?: boolean;
}) {
  const { t } = useAccountPresentation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const current = choices.find(([id]) => id === value)?.[1];
  const title = open && !disabled ? t("mobileTimer.done") : current || t("mobileTracker.choose");
  return (
    <View style={controlStyles.stack}>
      <TrackerText>{label}</TrackerText>
      <TrackerButton
        title={title}
        accessibilityLabel={label + ", " + title}
        disabled={disabled || choices.length === 0}
        onPress={() => {
          setOpen(!open);
          setQuery("");
        }}
      />
      {open && !disabled && (
        <>
          {choices.length > 12 && <TrackerInput label={t("mobileTracker.search")} value={query} onChangeText={setQuery} />}
          {choices
            .filter(([, title]) => title.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
            .map(([id, title]) => (
              <TrackerButton
                key={id}
                title={title}
                selected={id === value}
                onPress={() => {
                  select(id);
                  setOpen(false);
                }}
              />
            ))}
        </>
      )}
    </View>
  );
}

export const controlStyles = StyleSheet.create({
  stack: { gap: space[2] },
  section: { gap: space[3], marginTop: space[3], paddingVertical: space[2] },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] },
  control: { borderWidth: 1, borderRadius: radius.control, minHeight: hitTarget.min, padding: space[2], maxWidth: "100%", justifyContent: "center" },
});
