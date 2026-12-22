import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Button, Modal, Text, View, useColorScheme } from "react-native";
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
import { LockedWork } from "./LockedWork";
import { recoveryMessages } from "./messages";
import { shareWork } from "./native";

/**
 * Work can lock after its choice was offered, and the export and the discard then do nothing. Asking for the discard
 * confirmation makes recovery look again and mark the choice as locked. The confirmation never stays open.
 */
async function checkLocked(flow: AccountRecovery) {
  await flow.confirmation(false);
  await flow.confirmation(true);
  await flow.confirmation(false);
}

export function RecoveryPresenter({ children }: { children: ReactNode }) {
  useEffect(startAccountSync, []);
  useEffect(startDeletionRecovery, []);
  const notices = useSyncExternalStore(subscribeRecovery, getRecoverySnapshot);
  const sheetPresented = useSyncExternalStore(subscribeDeletionSheet, isDeletionSheetPresented);
  const notice = sheetPresented ? undefined : notices.find((entry) => entry.phase !== "deferred");
  const deferred = notices.filter((entry) => entry.phase === "deferred");
  const [busy, setBusy] = useState(false);
  const [failedAccount, setFailedAccount] = useState<string>();
  const failed = !!notice && failedAccount === accountKey(notice.identity);
  const copy = recoveryMessages[currentLocale()];
  const shortfalls = { incomplete: copy.exportIncomplete, withheld: copy.exportWithheld };
  const [lacking, setLacking] = useState<{ account: string; result: keyof typeof shortfalls }>();
  const shortfall = notice?.phase === "choice" && lacking?.account === accountKey(notice.identity) ? shortfalls[lacking.result] : undefined;
  // The answer was about this recovery, not about a later one of the same account.
  if (lacking && !notices.some(({ identity }) => accountKey(identity) === lacking.account)) setLacking(undefined);
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const { accounts, profiles } = useSyncExternalStore(connection.subscribe, connection.getSnapshot);

  function run(action: (flow: AccountRecovery) => Promise<unknown>) {
    if (!notice || busy) return;
    setBusy(true);
    setFailedAccount(undefined);
    setLacking(undefined);
    void recoveryAction(notice.identity, action)
      .then((removed) => {
        if (removed) presentRecoveredDeletion(removed);
      })
      .catch(() => {
        setFailedAccount(accountKey(notice.identity));
        AccessibilityInfo.announceForAccessibility(copy.failed);
      })
      .finally(() => setBusy(false));
  }

  const importNotice = notice?.unfinishedImports ? t("mobileImport.discardOnAccountEnd", { count: notice.unfinishedImports }) : undefined;
  const exportWork = () =>
    run(async (flow) => {
      const shared = await flow.export(
        shareWork,
        (count) => copy.summary + " (" + count + ")" + (importNotice ? "\n" + importNotice : ""),
        (result) => {
          if ((result !== "incomplete" && result !== "withheld") || !notice) return;
          setLacking({ account: accountKey(notice.identity), result });
          AccessibilityInfo.announceForAccessibility(shortfalls[result]);
        },
      );
      if (!shared && !notice?.locked) await checkLocked(flow);
    });
  // The connection's record of the deletion decides, and one that a later sign-in disproved offers no erase.
  // `reviewErase` and storage check it again before anything goes.
  const deletedWithLockedWork =
    notice?.phase === "choice" &&
    notice.locked &&
    accounts.some(
      ({ identity, deletionIntent, deletedElsewhere, deletionDisproved }) =>
        (deletionIntent === "confirmed" || deletedElsewhere) && !deletionDisproved && accountKey(identity) === accountKey(notice.identity),
    );
  // Without that confirmation, locked work can only stay locked, also when an older discard confirmation was left open.
  const locked = !!notice?.locked;
  // Until the locks and the exportable work can be read, there is nothing to export or discard, and nothing to claim.
  const unchecked = !!notice?.unchecked;
  const confirming = notice?.phase === "confirm" && !locked && !unchecked;
  const later = () =>
    run(async (flow) => {
      if (notice?.phase === "confirm") await flow.confirmation(false);
      await flow.decideLater();
    });

  return (
    <View style={{ flex: 1 }}>
      {!notice && !!deferred.length && (
        <SafeAreaView edges={["top"]} style={{ backgroundColor: colors.background[scheme] }}>
          {/* Locked work can wait for long. It must not hide what another account still has to decide. */}
          {deferred.map((entry) => (
            <Button
              key={accountKey(entry.identity)}
              title={
                (entry.locked ? copy.lockedTitle : copy.title) +
                (deferred.length > 1 ? " (" + recoveryAccountLabel(entry.identity, accounts, profiles) + ")" : "")
              }
              onPress={() => void recoveryAction(entry.identity, (flow) => flow.decideLater(false)).catch(() => undefined)}
            />
          ))}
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
      ) : notice && deletedWithLockedWork ? (
        <LockedWork
          key={accountKey(notice.identity)}
          account={recoveryAccountLabel(notice.identity, accounts, profiles)}
          importNotice={importNotice}
          copy={unchecked ? { ...copy, nothingToExport: copy.failed } : copy}
          scheme={scheme}
          busy={busy}
          failed={failed && !unchecked}
          shortfall={shortfall}
          run={run}
          onExport={notice.nothingToExport || unchecked ? undefined : exportWork}
        />
      ) : (
        notice && (
          <Modal
            visible
            animationType="slide"
            presentationStyle="formSheet"
            onRequestClose={() => {
              if (confirming) run((flow) => flow.confirmation(false));
              else later();
            }}
          >
            <View style={{ flex: 1, backgroundColor: colors.background[scheme], padding: space[6], gap: space[4] }}>
              <Text
                accessibilityRole="header"
                style={{ color: colors.labelPrimary[scheme], fontSize: typography.heading2.size, fontWeight: typography.heading2.weight }}
              >
                {locked ? copy.lockedTitle : confirming ? copy.confirm : copy.title}
              </Text>
              {(locked || !unchecked) && (
                <Text style={{ color: colors.labelSecondary[scheme], fontSize: typography.contentBody.size }}>
                  {locked ? copy.noAccessBody : confirming ? copy.warning : copy.body}
                </Text>
              )}
              <Text style={{ color: colors.labelSecondary[scheme] }}>{recoveryAccountLabel(notice.identity, accounts, profiles)}</Text>
              {locked && notice.nothingToExport && <Text style={{ color: colors.labelSecondary[scheme] }}>{copy.nothingToExport}</Text>}
              {!!importNotice && <Text style={{ color: colors.labelSecondary[scheme] }}>{importNotice}</Text>}
              {!!shortfall && (
                <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
                  {shortfall}
                </Text>
              )}
              {(failed || unchecked) && (
                <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
                  {copy.failed}
                </Text>
              )}
              {unchecked ? (
                <>
                  <Button title={t("mobileDiscussion.retry")} disabled={busy} onPress={() => run((flow) => flow.finish())} />
                  <Button title={locked ? copy.keepLocked : copy.later} disabled={busy} onPress={later} />
                </>
              ) : locked ? (
                <>
                  <Button title={copy.keepLocked} disabled={busy} onPress={later} />
                  {notice.phase === "choice" && !notice.nothingToExport && <Button title={copy.exportOther} disabled={busy} onPress={exportWork} />}
                </>
              ) : confirming ? (
                <>
                  <Button title={copy.cancel} disabled={busy} onPress={() => run((flow) => flow.confirmation(false))} />
                  <Button
                    title={copy.discard}
                    color="#b42318"
                    disabled={busy}
                    onPress={() =>
                      run(async (flow) => {
                        if (!(await flow.discard())) await checkLocked(flow);
                      })
                    }
                  />
                </>
              ) : (
                <>
                  <Button title={copy.export} disabled={busy} onPress={exportWork} />
                  <Button title={copy.discard} color="#b42318" disabled={busy} onPress={() => run((flow) => flow.confirmation(true))} />
                  <Button title={copy.later} disabled={busy} onPress={later} />
                </>
              )}
            </View>
          </Modal>
        )
      )}
    </View>
  );
}
