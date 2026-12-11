import { useEffect, useState } from "react";
import { useLinkTo, useNavigation } from "@react-navigation/native";
import { ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsHeader } from "../account/preferences/SettingsHeader";
import { SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { accountKey } from "../connection/types";
import { colors, layout, space } from "../design/tokens";
import type { t } from "../reuse/i18n";
import { eventKey } from "./delivery";
import { useNotificationNotice } from "./navigation";
import type { PendingEvent } from "./protocol";
import { categoryLabels, notificationList, openNotification } from "./runtime";

const failureLabels = {
  wrongAccount: "mobilePush.wrongAccount",
  wrongServer: "mobilePush.wrongServer",
  sessionEnded: "mobilePush.sessionEnded",
  missing: "mobilePush.missing",
  retry: "mobilePush.retry",
} as const;

function occurredTime(occurredAt: number, translate: typeof t) {
  const age = Math.max(0, Math.floor(Date.now() / 1000) - occurredAt);
  if (age < 60) return translate("reminders.due");
  if (age < 3600) return translate("mobilePush.minuteAgo", { count: Math.floor(age / 60) });
  if (age < 86400) return translate("mobilePush.hourAgo", { count: Math.floor(age / 3600) });
  return translate("mobilePush.dayAgo", { count: Math.floor(age / 86400) });
}

export function NotificationInbox() {
  const { t, scheme } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const navigation = useNavigation();
  const go = useLinkTo();
  const notice = useNotificationNotice();
  const [view, setView] = useState<{ key: string; events: PendingEvent[] }>();
  const identity =
    account && ["online", "offline", "connecting"].includes(account.state) && !account.recoveryPending && !account.deletionIntent
      ? account.identity
      : undefined;
  const key = identity && (!notice || (notice.account && accountKey(notice.account) === accountKey(identity))) ? accountKey(identity) : undefined;
  useEffect(() => {
    if (!identity || !key) return;
    let active = true;
    void notificationList(identity).then(
      (events) => {
        if (active) setView({ key, events });
      },
      () => {
        if (active) setView({ key, events: [] });
      },
    );
    return () => {
      active = false;
    };
  }, [identity, key, notice]);
  const events = key && view?.key === key ? view.events : undefined;
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <SettingsHeader title={t("mobilePush.title")} goBack={() => (navigation.canGoBack() ? navigation.goBack() : go("/"))} />
      <ScrollView contentContainerStyle={styles.content}>
        {notice && <SettingsText kind="detail">{t(failureLabels[notice.failure])}</SettingsText>}
        {key && (
          <SettingsGroup title={t("mobilePush.inbox")}>
            {!events?.length && <SettingsText kind="detail">{t(events ? "mobilePush.empty" : "common.loading")}</SettingsText>}
            {events?.map((event) => {
              const label = t(categoryLabels[event.kind]);
              const time = occurredTime(event.occurredAt, t);
              const reason = event.eventHandle ? undefined : t("mobilePush.destinationPending");
              return (
                <View key={eventKey(event)} style={styles.row}>
                  <SettingsButton
                    label={label}
                    accessibilityLabel={[label, time, reason].filter(Boolean).join(". ")}
                    disabled={!!reason}
                    onPress={() => {
                      if (identity && event.eventHandle) openNotification(identity, event.eventHandle);
                    }}
                  />
                  <SettingsText kind="detail">
                    {time}
                    {reason ? " · " + reason : ""}
                  </SettingsText>
                </View>
              );
            })}
          </SettingsGroup>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  row: { gap: space[2] },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[4], padding: space[5] },
});
