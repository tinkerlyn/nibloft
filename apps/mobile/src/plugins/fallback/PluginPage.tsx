import { StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, space, typography } from "../../design/tokens";
import { plainPluginValue } from "../registry";
import { BrowserHandoff } from "./BrowserHandoff";

export function PluginPage({ type, pageId }: { type: string; pageId: string }) {
  const { scheme, t } = useAccountPresentation();
  return (
    <View style={styles.page}>
      <Text accessibilityRole="header" style={[styles.type, { color: colors.labelPrimary[scheme] }]}>
        {plainPluginValue(type) ?? t("pageType.unknown")}
      </Text>
      <Text style={{ color: colors.labelSecondary[scheme], fontSize: typography.contentBody.size }}>{t("mobilePlugins.pageOnWeb")}</Text>
      <BrowserHandoff pageId={pageId} />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { gap: space[2] },
  type: { fontSize: typography.stateTitle.size, fontWeight: "600" },
});
