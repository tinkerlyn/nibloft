import { Alert, Linking, Pressable, StyleSheet, Text } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { validIssuer } from "../connection/types";
import { colors, hitTarget, typography } from "../design/tokens";

/** Leads to the same place on the web. `path` is made by the app, never from what a plugin or a page says. */
export function OpenInBrowser({ issuer, path }: { issuer: string; path: string }) {
  const { scheme, t } = useAccountPresentation();
  if (!validIssuer(issuer)) return null;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={t("mobileSpaces.openBrowser")}
      style={styles.link}
      onPress={() => void Linking.openURL(issuer + path).catch(() => Alert.alert(t("mobileSidebar.loadFailed")))}
    >
      <Text dynamicTypeRamp={typography.contentBody.textStyle} style={{ color: colors.tint[scheme], fontSize: typography.contentBody.size }}>
        {t("mobileSpaces.openBrowser")}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({ link: { minHeight: hitTarget.min, justifyContent: "center", alignSelf: "flex-start" } });
