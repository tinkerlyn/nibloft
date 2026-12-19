import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Alert, Button, Modal, Text, View, useColorScheme } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, space, typography } from "../../design/tokens";
import { ExpiredAccountSignIn } from "../../auth/mobileAuth";
import { connection } from "../../connection/runtime";
import { accountKey } from "../../connection/types";
import { currentLocale, t } from "../../reuse/i18n";
import { getRecoverySnapshot, recoveryAction, startAccountSync, subscribeRecovery } from "../../sync/native";
import { isDeletionSheetPresented, presentRecoveredDeletion, startDeletionRecovery, subscribeDeletionSheet } from "../deletion/native";
import type { AccountRecovery } from "./flow";
import { recoveryAccountLabel } from "./label";
import { recoveryMessages } from "./messages";
import { shareWork } from "./native";

export function RecoveryPresenter({ children }: { children: ReactNode }) {
  useEffect(startAccountSync, []);
  useEffect(startDeletionRecovery, []);
  const notices = useSyncExternalStore(subscribeRecovery, getRecoverySnapshot);
  const sheetPresented = useSyncExternalStore(subscribeDeletionSheet, isDeletionSheetPresented);
  const notice = sheetPresented ? undefined : notices.find((entry) => entry.phase !== "deferred");
  const deferred = notices.find((entry) => entry.phase === "deferred");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = recoveryMessages[currentLocale()];
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const { accounts, profiles } = useSyncExternalStore(connection.subscribe, connection.getSnapshot);

  function run(action: (flow: AccountRecovery) => Promise<unknown>) {
    if (!notice || busy) return;
    setBusy(true);
    setFailed(false);
    void recoveryAction(notice.identity, action)
      .then((deleted) => {
        if (deleted) presentRecoveredDeletion();
      })
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  }

  return (
    <View style={{ flex: 1 }}>
      {!notice && deferred && (
        <SafeAreaView edges={["top"]} style={{ backgroundColor: colors.background[scheme] }}>
          <Button title={copy.title} onPress={() => void recoveryAction(deferred.identity, (flow) => flow.decideLater(false)).catch(() => undefined)} />
        </SafeAreaView>
      )}
      {children}
      {notice?.phase === "reauth" ? (
        <Modal visible animationType="slide" presentationStyle="fullScreen">
          <ExpiredAccountSignIn
            key={accountKey(notice.identity)}
            identity={notice.identity}
            signOutTitle={copy.signOut}
            signOutDisabled={busy}
            onSignOut={() => {
              const end = () =>
                run(async (flow) => {
                  await connection.signOut(notice.identity);
                  await flow.finish();
                });
              if (!notice.unfinishedImports) return end();
              Alert.alert(copy.signOut, t("mobileImport.discardOnAccountEnd", { count: notice.unfinishedImports }), [
                { text: copy.cancel, style: "cancel" },
                { text: copy.signOut, style: "destructive", onPress: end },
              ]);
            }}
          />
        </Modal>
      ) : (
        notice && (
          <Modal
            visible
            animationType="slide"
            presentationStyle="formSheet"
            onRequestClose={() => {
              if (notice.phase === "confirm") run((flow) => flow.confirmation(false));
              else run((flow) => flow.decideLater());
            }}
          >
            <View style={{ flex: 1, backgroundColor: colors.background[scheme], padding: space[6], gap: space[4] }}>
              <Text
                accessibilityRole="header"
                style={{ color: colors.labelPrimary[scheme], fontSize: typography.heading2.size, fontWeight: typography.heading2.weight }}
              >
                {notice.phase === "confirm" ? copy.confirm : copy.title}
              </Text>
              <Text style={{ color: colors.labelSecondary[scheme], fontSize: typography.contentBody.size }}>
                {notice.phase === "confirm" ? copy.warning : copy.body}
              </Text>
              <Text style={{ color: colors.labelSecondary[scheme] }}>{recoveryAccountLabel(notice.identity, accounts, profiles)}</Text>
              {!!notice.unfinishedImports && (
                <Text style={{ color: colors.labelSecondary[scheme] }}>{t("mobileImport.discardOnAccountEnd", { count: notice.unfinishedImports })}</Text>
              )}
              {failed && (
                <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
                  {copy.failed}
                </Text>
              )}
              {notice.phase === "confirm" ? (
                <>
                  <Button title={copy.cancel} disabled={busy} onPress={() => run((flow) => flow.confirmation(false))} />
                  <Button title={copy.discard} color="#b42318" disabled={busy} onPress={() => run((flow) => flow.discard())} />
                </>
              ) : (
                <>
                  <Button
                    title={copy.export}
                    disabled={busy}
                    onPress={() =>
                      run((flow) =>
                        flow.export(
                          shareWork,
                          (count) =>
                            copy.summary +
                            " (" +
                            count +
                            ")" +
                            (notice.unfinishedImports ? "\n" + t("mobileImport.discardOnAccountEnd", { count: notice.unfinishedImports }) : ""),
                        ),
                      )
                    }
                  />
                  <Button title={copy.discard} color="#b42318" disabled={busy} onPress={() => run((flow) => flow.confirmation(true))} />
                  <Button title={copy.later} disabled={busy} onPress={() => run((flow) => flow.decideLater())} />
                </>
              )}
            </View>
          </Modal>
        )
      )}
    </View>
  );
}
