import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Linking } from "react-native";
import { useLinkTo } from "@react-navigation/native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsRow, SettingsSection, SettingsToggleRow } from "../design/SettingsList";
import { accountKey, type AccountIdentity } from "../connection/types";
import { pushConfig } from "./config";
import { setNotificationNotice } from "./navigation";
import { categoryLabels, changeCategory, loadNotificationSettings, readSettings, subscribeSettings, switchNotifications } from "./runtime";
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

/** In the order of the e-mails in the browser's settings. */
const order = ["assigned", "mention", "comment_reply", "watched", "reminder_due"] as const;

export function NotificationSettings({ identity }: { identity: AccountIdentity }) {
  const { t, scheme } = useAccountPresentation();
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
  const localOnly = !pushConfig || view.status === "relayMismatch";
  const on = view.categories.length > 0;
  const kinds = localOnly ? (["reminder_due"] as const) : on ? order : [];
  const footer = [t("mobilePush.help"), status, view.quiet && t("mobilePush.quiet"), !localOnly && view.notYet && t("account.pushesLater")];
  return (
    <SettingsSection scheme={scheme} header={title} footer={footer.filter(Boolean).join("\n")}>
      {!localOnly && (
        <SettingsToggleRow
          scheme={scheme}
          label={t("mobilePush.all")}
          value={on}
          disabled={view.loading}
          onChange={(enabled) => {
            setFailed(false);
            void switchNotifications(identity, enabled).catch(() => setFailed(true));
          }}
        />
      )}
      {kinds.map((kind) => (
        <SettingsToggleRow
          scheme={scheme}
          key={kind}
          label={t(categoryLabels[kind])}
          value={view.categories.includes(kind)}
          disabled={view.loading}
          onChange={(enabled) => {
            setFailed(false);
            void changeCategory(identity, kind, enabled).catch(() => setFailed(true));
          }}
        />
      ))}

      {view.status === "denied" && (
        <SettingsRow
          scheme={scheme}
          tinted
          chevron={false}
          label={t("mobilePush.openSettings")}
          onPress={() => void Linking.openSettings().catch(() => setFailed(true))}
        />
      )}
      <SettingsRow
        scheme={scheme}
        label={t("mobilePush.inbox")}
        onPress={() => {
          setNotificationNotice();
          go("/notifications");
        }}
      />
    </SettingsSection>
  );
}
