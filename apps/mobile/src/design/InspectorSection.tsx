import { ScrollView, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, layout, space, typography } from "./tokens";

const row = layout.sidebarRow;

/** Use inside the panel's scroll content so long localized headings never displace the list. */
/** `label`: what VoiceOver says instead of the title. */
export function InspectorHeader({ title, label, symbol }: { title: string; label?: string; symbol: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.heading}>
      <NativeShellSymbol name={symbol} color={colors.labelSecondary[scheme]} style={styles.icon} />
      <Text
        accessibilityRole="header"
        accessibilityLabel={label}
        dynamicTypeRamp={typography.treeHeader.textStyle}
        style={[styles.title, { color: colors.labelPrimary[scheme] }]}
      >
        {title}
      </Text>
    </View>
  );
}

export function InspectorMessage({ message }: { message: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <Text dynamicTypeRamp={typography.treeTitle.textStyle} style={[styles.message, { color: colors.labelSecondary[scheme] }]}>
      {message}
    </Text>
  );
}

export function UnavailableInspector({ title, symbol }: { title: string; symbol: string }) {
  const { t } = useAccountPresentation();
  return (
    <ScrollView style={styles.scroll}>
      <InspectorHeader title={title} symbol={symbol} />
      <InspectorMessage message={t("mobileSidebar.notAvailable")} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  heading: {
    minHeight: row.minHeight,
    paddingHorizontal: row.horizontalPadding,
    paddingVertical: space[2],
    flexDirection: "row",
    alignItems: "center",
    gap: row.iconGap,
  },
  icon: { width: row.iconSize, height: row.iconSize },
  title: { flexShrink: 1, fontSize: typography.treeHeader.size, fontWeight: typography.treeHeader.weight },
  message: { paddingHorizontal: row.horizontalPadding, paddingVertical: space[2], fontSize: typography.treeTitle.size },
});
