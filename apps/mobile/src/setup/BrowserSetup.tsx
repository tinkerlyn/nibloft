import { useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { space } from "../design/tokens";
import { browserActionEnabled, setupBrowserUrl } from "./browser";

export function BrowserSetup({ address, disabled }: { address: string; disabled?: boolean }) {
  const { t } = useAccountPresentation();
  const url = setupBrowserUrl(address, "setup", __DEV__);
  return (
    <View style={styles.group}>
      <SettingsText kind="detail">{t("mobileSetup.firstOwner")}</SettingsText>
      <BrowserButton label={t("mobileSetup.openSetup")} url={url} disabled={disabled} />
    </View>
  );
}

export function BrowserSetupAssistant({ issuer }: { issuer: string }) {
  const { t } = useAccountPresentation();
  return <BrowserButton label={t("mobileSetup.openAssistant")} url={issuer + "/admin/setup"} />;
}

export function BrowserTourRow({ issuer, online }: { issuer: string; online: boolean }) {
  const { t } = useAccountPresentation();
  return (
    <View style={styles.group}>
      <SettingsText kind="detail">{t("mobileSetup.tour")}</SettingsText>
      <BrowserButton label={t("mobileSetup.openTour")} url={setupBrowserUrl(issuer, "tour", __DEV__)} disabled={!online} />
      {!online && <SettingsText kind="detail">{t("mobileAuth.offline")}</SettingsText>}
    </View>
  );
}

function BrowserButton({ label, url, disabled }: { label: string; url?: string; disabled?: boolean }) {
  const { t } = useAccountPresentation();
  const [failedUrl, setFailedUrl] = useState<string>();
  const enabled = browserActionEnabled(url, !!disabled);
  return (
    <>
      <SettingsButton
        label={label}
        disabled={!enabled}
        onPress={() => {
          if (!enabled || !url) return;
          setFailedUrl(undefined);
          void Linking.openURL(url).catch(() => setFailedUrl(url));
        }}
      />
      {failedUrl && failedUrl === url && <SettingsText kind="detail">{t("credits.linkError")}</SettingsText>}
    </>
  );
}

const styles = StyleSheet.create({ group: { gap: space[2] } });
