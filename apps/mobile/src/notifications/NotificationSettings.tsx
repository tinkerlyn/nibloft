import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Linking, View } from "react-native";
import { useLinkTo } from "@react-navigation/native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsSwitch, SettingsText, styles } from "../account/preferences/SettingsUI";
import { accountKey, type AccountIdentity } from "../connection/types";
import { pushConfig } from "./config";
import { categories } from "./protocol";
import { setNotificationNotice } from "./navigation";
import { categoryLabels, changeCategory, loadNotificationSettings, readSettings, subscribeSettings } from "./runtime";
import type { PushStatus } from "./enrollment";
import type { MessageKey } from "../reuse/i18n";

const statusKeys: Record<PushStatus, MessageKey> = {
  off: "mobilePush.off",
  active: "mobilePush.active",
  finishing: "mobilePush.finishing",
  paused: "mobilePush.paused",
  denied: "mobilePush.denied",
  quiet: "mobilePush.quiet",
  serverUnavailable: "mobilePush.serverUnavailable",
  versionUnavailable: "mobilePush.versionUnavailable",
  buildUnavailable: "mobilePush.buildUnavailable",
  relayMismatch: "mobilePush.relayMismatch",
  deviceLimit: "mobilePush.deviceLimit",
  installationLimit: "mobilePush.deviceLimit",
  attention: "mobilePush.attention",
  consentAgain: "mobilePush.consentAgain",
  setupFailed: "mobilePush.setupFailed",
};

export function NotificationSettings({ identity }: { identity: AccountIdentity }) {
  const { t } = useAccountPresentation();
  const go = useLinkTo();
  const { accounts } = useAccountPreferences();
  const selected = accounts.find((account) => accountKey(account.identity) === accountKey(identity));
  const title = accounts.length > 1 ? t("mobilePush.accountTitle", { account: selected?.displayName ?? identity.userId }) : t("mobilePush.title");
  const view = useSyncExternalStore(subscribeSettings, () => readSettings(identity));
  const [failed, setFailed] = useState(false);
  const status = t(failed ? "mobilePush.setupFailed" : view.loading ? "common.loading" : statusKeys[view.status]);
  const lastAnnouncement = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = lastAnnouncement.current;
    lastAnnouncement.current = status;
    if (previous !== undefined && previous !== status && !view.loading) AccessibilityInfo.announceForAccessibility(status);
  }, [status, view.loading]);
  useEffect(() => {
    let current = true;
    void loadNotificationSettings(identity).catch(() => {
      if (current) setFailed(true);
    });
    return () => {
      current = false;
    };
  }, [identity]);
  if (!pushConfig)
    return (
      <SettingsGroup title={title}>
        <SettingsText kind="detail">{t("mobilePush.buildUnavailable")}</SettingsText>
      </SettingsGroup>
    );
  return (
    <SettingsGroup title={title}>
      <SettingsText kind="detail">{t("mobilePush.help")}</SettingsText>
      {categories.map((kind) => (
        <SettingsSwitch
          key={kind}
          label={t(categoryLabels[kind])}
          value={view.categories.includes(kind)}
          disabled={view.loading || view.status === "relayMismatch"}
          onChange={(enabled) => {
            setFailed(false);
            void changeCategory(identity, kind, enabled).catch(() => setFailed(true));
          }}
        />
      ))}
      <View>
        <SettingsText kind="detail">{status}</SettingsText>
        {view.quiet && <SettingsText kind="detail">{t("mobilePush.quiet")}</SettingsText>}
      </View>
      <View style={styles.actions}>
        {view.status === "denied" && (
          <SettingsButton label={t("mobilePush.openSettings")} onPress={() => void Linking.openSettings().catch(() => setFailed(true))} />
        )}
        <SettingsButton
          label={t("mobilePush.inbox")}
          onPress={() => {
            setNotificationNotice();
            go("/notifications");
          }}
        />
      </View>
    </SettingsGroup>
  );
}
