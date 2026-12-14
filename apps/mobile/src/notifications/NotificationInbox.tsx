import { useLinkTo, useNavigation } from "@react-navigation/native";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsHeader } from "../account/preferences/SettingsHeader";
import { SettingsText } from "../account/preferences/SettingsUI";
import { connection } from "../connection/runtime";
import { accountKey } from "../connection/types";
import { colors, layout, space } from "../design/tokens";
import { ReminderInbox } from "../reminders/ReminderInbox";
import { reminderAccountAvailable } from "./reminder-source";
import { acceptsNotificationLink, queueNotificationTarget, setNotificationNotice, useNotificationNotice } from "./navigation";

const failureLabels = {
  wrongAccount: "mobilePush.wrongAccount",
  wrongServer: "mobilePush.wrongServer",
  sessionEnded: "mobilePush.sessionEnded",
  missing: "mobilePush.missing",
  retry: "mobilePush.retry",
} as const;

export function NotificationInbox() {
  const { t, scheme } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const navigation = useNavigation();
  const go = useLinkTo();
  const notice = useNotificationNotice();
  const identity = account?.identity;
  const showInbox = !!identity && reminderAccountAvailable(identity) && (!notice || (notice.account && accountKey(notice.account) === accountKey(identity)));

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <SettingsHeader title={t("reminders.title")} goBack={() => (navigation.canGoBack() ? navigation.goBack() : go("/"))} />
      {notice && (
        <View style={styles.content}>
          <SettingsText kind="detail">{t(failureLabels[notice.failure])}</SettingsText>
        </View>
      )}
      {showInbox && identity && (
        <ReminderInbox
          account={identity}
          heading={false}
          contentStyle={styles.content}
          open={(pageId) => {
            const destination = { pageId };
            if (!acceptsNotificationLink(identity, destination, connection.getSnapshot())) {
              setNotificationNotice({ failure: "wrongServer" });
              return;
            }
            queueNotificationTarget({ account: identity, destination });
            go("/");
          }}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[4], padding: space[5] },
});
