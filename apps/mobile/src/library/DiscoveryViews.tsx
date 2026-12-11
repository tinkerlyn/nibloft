import { type ComponentRef, type ReactNode, useRef } from "react";
import { ActionSheetIOS, findNodeHandle, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { NativeSearchField, NativeSearchGlyph } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, pageTypeGlyph, radius, space, typography } from "../design/tokens";
import { resolvePageType } from "../reuse/sidebar";
import type { DiscoveryPage } from "./replica";

export function DiscoveryText({ children, heading = false }: { children: ReactNode; heading?: boolean }) {
  const { scheme } = useAccountPresentation();
  return (
    <Text
      accessibilityRole={heading ? "header" : undefined}
      style={[heading ? styles.heading : styles.detail, { color: heading ? colors.labelPrimary[scheme] : colors.labelSecondary[scheme] }]}
    >
      {children}
    </Text>
  );
}

export function DiscoveryField({
  label,
  onChange,
  onCommand,
}: {
  label: string;
  onChange(query: string): void;
  onCommand?(command: "previous" | "next" | "open" | "close"): void;
}) {
  const { fontScale } = useWindowDimensions();
  return (
    <NativeSearchField
      style={{ minHeight: Math.max(hitTarget.min, 28 * fontScale) }}
      prompt={label}
      autoFocus={false}
      onInput={({ nativeEvent }) => onChange(nativeEvent.text)}
      onCommand={({ nativeEvent }) => onCommand?.(nativeEvent.command)}
    />
  );
}

export function DiscoveryButton({
  title,
  onPress,
  selected,
  disabled,
  label,
}: {
  title: string;
  label?: string;
  onPress(): void;
  selected?: boolean;
  disabled?: boolean;
}) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.chip, { backgroundColor: pressed || selected ? colors.fillSelected[scheme] : colors.fillSecondary[scheme] }]}
    >
      <Text style={{ color: disabled ? colors.labelSecondary[scheme] : colors.tint[scheme], fontSize: typography.button.size }}>{title}</Text>
    </Pressable>
  );
}

export function DiscoveryPicker<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange(value: T): void;
}) {
  const anchor = useRef<ComponentRef<typeof Pressable>>(null);
  const { scheme, t } = useAccountPresentation();
  const title = options.find(([key]) => key === value)?.[1] ?? options[0]?.[1] ?? label;
  return (
    <Pressable
      ref={anchor}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: title }}
      style={({ pressed }) => [styles.chip, { backgroundColor: pressed ? colors.fillSelected[scheme] : colors.fillSecondary[scheme] }]}
      onPress={() => {
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: label,
            options: [...options.map(([, title]) => title), t("common.cancel")],
            cancelButtonIndex: options.length,
            anchor: findNodeHandle(anchor.current) ?? undefined,
            userInterfaceStyle: scheme,
          },
          (index) => {
            if (options[index]) onChange(options[index][0]);
          },
        );
      }}
    >
      <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{title}</Text>
    </Pressable>
  );
}

export function DiscoveryRow({
  page,
  onPress,
  details = [],
  column,
  selected,
}: {
  page: DiscoveryPage;
  onPress(): void;
  details?: readonly string[];
  column?: { value: string; label: string };
  selected?: boolean;
}) {
  const { scheme, t } = useAccountPresentation();
  const title = page.unresolvedRow ? t("search.kind.row") : page.title.trim() || t("common.untitled");
  const type = resolvePageType(page.kind, page.pageType);
  const glyph = page.kind === "row" ? "rectangle.split.3x1" : (pageTypeGlyph[type as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown).sfSymbol;
  const typeLabel =
    type === "database"
      ? t("common.database")
      : t(type === "document" || type === "notebook" || type === "file" || type === "whiteboard" ? `pageType.${type}` : "pageType.unknown");
  const lines = [...details, ...(!page.downloaded ? [t("mobileSidebar.notDownloaded")] : [])].filter(Boolean);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, typeLabel, column?.label, ...lines].filter(Boolean).join(", ")}
      accessibilityHint={page.unresolvedRow ? t("mobileDiscovery.rowSourceUnavailable") : undefined}
      accessibilityState={{ selected, disabled: !!page.unresolvedRow }}
      disabled={!!page.unresolvedRow}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed || selected ? colors.fillSelected[scheme] : colors.background[scheme],
          borderColor: colors.separator[scheme],
        },
      ]}
    >
      <NativeSearchGlyph symbol={glyph} style={styles.glyph} />
      <View style={styles.details}>
        <Text style={[styles.title, { color: colors.labelPrimary[scheme] }]}>{title}</Text>
        {lines.map((line, index) => (
          <DiscoveryText key={index}>{line}</DiscoveryText>
        ))}
      </View>
      {column && (
        <View style={styles.column}>
          <DiscoveryText>{column.value}</DiscoveryText>
        </View>
      )}
    </Pressable>
  );
}

export const discoveryStyles = StyleSheet.create({
  content: { padding: space[4], gap: space[2] },
  group: { gap: space[2], marginBottom: space[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] },
});

const styles = StyleSheet.create({
  heading: { fontSize: typography.stateTitle.size, fontWeight: "600" },
  detail: { fontSize: typography.stateMessage.size },
  title: { fontSize: typography.sidebarRow.size, fontWeight: "500" },
  chip: {
    maxWidth: "100%",
    justifyContent: "center",
    alignSelf: "flex-start",
    paddingHorizontal: space[3],
    paddingVertical: space[1],
    minHeight: hitTarget.min,
    borderRadius: radius.row,
  },
  row: { minHeight: hitTarget.min, flexDirection: "row", gap: space[2], padding: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  column: { width: "25%", maxWidth: 200 },
  details: { flex: 1, gap: space[1] },
  glyph: { width: 20, height: 20, marginTop: 2 },
});

export function LinkNotice({ notice, retry }: { notice?: "updating" | "failed"; retry?: () => void }) {
  const { t } = useAccountPresentation();
  if (!notice) return null;
  if (notice === "updating") return <DiscoveryText>{t("mobileDiscovery.updatingLinks")}</DiscoveryText>;
  return (
    <View style={discoveryStyles.group}>
      <DiscoveryText>{t("mobileDiscovery.linksFailed")}</DiscoveryText>
      {retry && <DiscoveryButton title={t("mobileDiscovery.retryLinks")} onPress={retry} />}
    </View>
  );
}
