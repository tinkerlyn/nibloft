import { Alert, Linking, Pressable, StyleSheet, Text } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, typography } from "../../design/tokens";
import { pluginPageBrowserUrl } from "./browser";

export function BrowserHandoff({ pageId, compact }: { pageId: string; compact?: boolean }) {
  const { account } = useAccountPreferences();
  const { scheme, t } = useAccountPresentation();
  const url = pluginPageBrowserUrl(account?.identity.issuer, pageId);
  if (!url) return null;
  const label = t("mobileSpaces.openBrowser");
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={label}
      style={[styles.button, compact && styles.compact]}
      onPress={() => void Linking.openURL(url).catch(() => Alert.alert(t("mobileSidebar.loadFailed")))}
    >
      <Text style={{ color: colors.tint[scheme], fontSize: typography.contentBody.size }}>{compact ? "↗" : label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: hitTarget.min, justifyContent: "center", alignSelf: "flex-start" },
  compact: { minWidth: hitTarget.min, alignItems: "center", alignSelf: "center" },
});
