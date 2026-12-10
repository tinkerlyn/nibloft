import { Pressable, StyleSheet, Text, View } from "react-native";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { useAccountPresentation } from "./AccountProvider";

export function SettingsHeader({ title, goBack }: { title: string; goBack: () => void }) {
  const { scheme, t } = useAccountPresentation();
  const back = t("common.back");
  return (
    <View style={[styles.toolbar, { borderBottomColor: colors.separator[scheme] }]}>
      <Pressable onPress={goBack} accessibilityRole="button" style={styles.back} accessibilityLabel={back}>
        <Text dynamicTypeRamp={typography.sidebarRowSelected.textStyle} style={[styles.backText, { color: colors.tint[scheme] }]}>{`‹  ${back}`}</Text>
      </Pressable>
      <Text accessibilityRole="header" dynamicTypeRamp={typography.toolbarTitle.textStyle} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
        {title}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[4],
    minHeight: hitTarget.min,
    paddingHorizontal: space[5],
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { flexShrink: 1, fontSize: typography.toolbarTitle.size, fontWeight: typography.toolbarTitle.weight },
  back: { justifyContent: "center", minHeight: hitTarget.min, minWidth: hitTarget.min },
  backText: { fontSize: typography.sidebarRowSelected.size, fontWeight: typography.sidebarRowSelected.weight },
});
