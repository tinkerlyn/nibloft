import { useLinkTo } from "@react-navigation/native";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { AccessibilityInfo, Alert, findNodeHandle, KeyboardAvoidingView, Modal, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ConnectionError } from "../../connection/errors";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountConnection, type AccountIdentity, type ServerProfile } from "../../connection/types";
import { SettingsRow, SettingsSection } from "../../design/SettingsList";
import { colors, layout, space } from "../../design/tokens";
import { currentLocale } from "../../reuse/i18n";
import { deletionWorkCounts, exportDeletionWork, getRecoverySnapshot, subscribeDeletionWork, subscribeRecovery } from "../../sync/native";
import { useAccountPreferences, useAccountPresentation } from "../preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsSwitch, SettingsText, styles as controlStyles } from "../preferences/SettingsUI";
import type { ExportResult } from "../recovery/flow";
import { recoveryMessages } from "../recovery/messages";
import { shareWork } from "../recovery/native";
import { deletionAuthentication } from "./authentication";
import { matchesEmail, type AccountDeletion, type DeletionResult } from "./flow";
import { accountDeletion, canDeleteOnline, getDeletionNetwork, hasRemainingAccount, holdDeletionSheet, subscribeDeletionNetwork } from "./native";
import { removalMessage } from "./outcome";

type Target = { identity: AccountIdentity; profile: ServerProfile };
type Review = Awaited<ReturnType<AccountDeletion["open"]>>;
type Counts = Awaited<ReturnType<typeof deletionWorkCounts>>;

function unexportedKey(counts: Counts) {
  return counts.pendingUploads || counts.stagedFiles || counts.otherWork || counts.unfinishedImports
    ? JSON.stringify([counts.pendingUploads, counts.stagedFiles, counts.otherWork, counts.unfinishedImports])
    : undefined;
}

/** A sign-in can find a deleted account again while its data still goes from this iPad. Then only that is said. */
function progressMessage(
  { deletionIntent, deletionDisproved }: Pick<AccountConnection, "deletionIntent" | "deletionDisproved">,
  t: ReturnType<typeof useAccountPresentation>["t"],
) {
  if (deletionIntent === "confirmed") return deletionDisproved ? recoveryMessages[currentLocale()].removing : t("mobileDeletion.removing");
  return deletionIntent && t("mobileDeletion.pending");
}

export function AccountDeletionRow() {
  const { t, scheme } = useAccountPresentation();
  const { account, profile } = useAccountPreferences();
  const go = useLinkTo();
  const path = useSyncExternalStore(subscribeDeletionNetwork, getDeletionNetwork);
  const { accounts } = useSyncExternalStore(connection.subscribe, connection.getSnapshot);
  const [target, setTarget] = useState<Target>();
  const current = useRef(account?.identity);
  useLayoutEffect(() => {
    current.current = account?.identity;
  }, [account?.identity]);

  const supported = profile?.profile.descriptor.operations.accountAdmin?.deletion;
  const online = path && account?.state === "online";
  const reason =
    account?.state === "upgrade_required"
      ? t("mobileAuth.appUpdate")
      : !supported
        ? t("mobileDeletion.unavailable")
        : !online
          ? t("mobileDeletion.offline")
          : undefined;

  function done(result: DeletionResult) {
    setTarget(undefined);
    if (result === "deleted" || result === "removed") {
      if (!hasRemainingAccount()) go("/sign-in");
      Alert.alert(removalMessage(result));
    } else if (result === "unconfirmed") {
      Alert.alert(t("mobileDeletion.unconfirmed"));
    }
  }

  return (
    <>
      {account && profile && (
        <SettingsSection scheme={scheme} footer={progressMessage(account, t) ?? reason}>
          <SettingsRow
            scheme={scheme}
            chevron={false}
            destructive
            accessibilityHint={t("mobileDeletion.reviewHint")}
            label={t("mobileDeletion.title")}
            disabled={!!reason && !account.deletionIntent}
            onPress={() => setTarget({ identity: account.identity, profile: profile.profile })}
          />
        </SettingsSection>
      )}
      {target && (
        <DeletionSheet
          target={target}
          selected={() => current.current}
          online={path && account?.state === "online" && accountKey(account.identity) === accountKey(target.identity)}
          upgrade={profile?.state === "upgrade_required"}
          entry={accounts.find(({ identity }) => accountKey(identity) === accountKey(target.identity))}
          close={() => setTarget(undefined)}
          done={done}
        />
      )}
    </>
  );
}

function DeletionSheet({
  target: { identity, profile },
  selected,
  online,
  upgrade,
  entry,
  close,
  done,
}: {
  target: Target;
  selected: () => AccountIdentity | undefined;
  online: boolean;
  upgrade: boolean;
  entry?: AccountConnection;
  close: () => void;
  done: (result: DeletionResult) => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const operation = useRef<AbortController | null>(null);
  const [review, setReview] = useState<Review>();
  const [counts, setCounts] = useState<Counts>();
  const [confirmedFiles, setConfirmedFiles] = useState<string>();
  const [exportResult, setExportResult] = useState<ExportResult | "failed">();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<DeletionResult>();
  const [finished, setFinished] = useState<"deleted" | "removed" | "unconfirmed" | "recovery" | "closed">();
  const [retryAt, setRetryAt] = useState<number>();
  const intent = entry?.deletionIntent;
  const pending = !!intent;
  const [openedPending] = useState(() => !!intent);
  const recoveries = useSyncExternalStore(subscribeRecovery, getRecoverySnapshot);
  const awaitingRecovery = intent === "confirmed" && recoveries.some((entry) => accountKey(entry.identity) === accountKey(identity));
  useLayoutEffect(holdDeletionSheet, []);
  useEffect(() => {
    if (awaitingRecovery) setFinished("recovery");
  }, [awaitingRecovery]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(undefined), Math.min(2_147_483_647, Math.max(0, retryAt - Date.now())));
    return () => clearTimeout(timer);
  }, [retryAt]);

  useEffect(() => {
    const controller = new AbortController();
    if (!openedPending) {
      void accountDeletion.open(identity, controller.signal).then(
        (session) => {
          if (!controller.signal.aborted) setReview(session);
        },
        (failure: unknown) => {
          if (!controller.signal.aborted) setError(failure);
        },
      );
    }
    return () => controller.abort();
  }, [identity, openedPending]);

  useEffect(() => {
    let current = true;
    let unsubscribe: (() => void) | undefined;
    const update = () =>
      deletionWorkCounts(identity).then((value) => {
        if (current) setCounts(value);
      });
    void subscribeDeletionWork(identity, () => void update().catch(() => undefined))
      .then(async (detach) => {
        if (!current) return detach();
        unsubscribe = detach;
        await update();
      })
      .catch((failure: unknown) => {
        if (current) setError(failure);
      });
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [identity]);

  useEffect(() => () => operation.current?.abort(), []);

  function run(work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(undefined);
    void work(controller.signal)
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ConnectionError && failure.code === "throttled" && failure.details.retryAfterMs !== undefined) {
          setRetryAt(Date.now() + Math.min(failure.details.retryAfterMs, 2_147_483_647));
        }
        setError(failure ?? new Error());
      })
      .finally(() => {
        operation.current = null;
        if (!controller.signal.aborted) setBusy(false);
      });
  }

  function showResult(next: DeletionResult) {
    setResult(next);
    if (next === "kept") {
      setTyped("");
      if (openedPending) setFinished("closed");
    }
    if (next === "deleted" || next === "removed" || next === "unconfirmed" || next === "recovery") setFinished(next);
  }

  const filesKey = counts && unexportedKey(counts);
  const disabled =
    busy || !online || !!retryAt || pending || !counts || (!!filesKey && filesKey !== confirmedFiles) || !review || !matchesEmail(typed, review.email);
  function confirm() {
    const tag = findNodeHandle(anchor.current);
    if (disabled || !review || tag === null || tag === undefined) return;
    run(async (signal) => {
      const currentCounts = await deletionWorkCounts(identity);
      setCounts(currentCounts);
      const currentFiles = unexportedKey(currentCounts);
      if (currentFiles && currentFiles !== confirmedFiles) return;
      showResult(
        await review.submit({
          typed,
          selected,
          online: () => canDeleteOnline(identity),
          authenticate: async (request, requestSignal) => {
            await deletionAuthentication(profile, tag)(request, requestSignal);
            const latest = await deletionWorkCounts(identity);
            setCounts(latest);
            const remaining = unexportedKey(latest);
            if (remaining && remaining !== confirmedFiles) throw new ConnectionError("invalid_request");
          },
          signal,
        }),
      );
    });
  }

  const refusal = error instanceof ConnectionError ? error.details.deletionRefusal : undefined;
  const message =
    entry && pending
      ? progressMessage(entry, t)
      : upgrade
        ? t("mobileAuth.appUpdate")
        : error
          ? errorMessage(error, t)
          : result === "kept"
            ? t("mobileDeletion.kept")
            : !online
              ? t("mobileDeletion.offline")
              : undefined;

  const copy = recoveryMessages[currentLocale()];
  const exportFeedback =
    exportResult &&
    {
      exported: t("mobileDeletion.exported"),
      incomplete: copy.exportIncomplete,
      withheld: copy.exportWithheld,
      empty: copy.nothingToExport,
      failed: copy.failed,
    }[exportResult];
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  useEffect(() => {
    if (exportFeedback) AccessibilityInfo.announceForAccessibility(exportFeedback);
  }, [exportFeedback]);

  const closeIfIdle = () => {
    if (!operation.current) setFinished("closed");
  };
  return (
    <Modal
      visible={!finished}
      animationType="slide"
      presentationStyle="formSheet"
      onRequestClose={closeIfIdle}
      onDismiss={() => {
        if (finished === "closed") close();
        else if (finished) done(finished);
      }}
    >
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.background[scheme] }]} accessibilityViewIsModal>
        <KeyboardAvoidingView style={styles.screen} behavior="padding">
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <View ref={anchor} collapsable={false} style={styles.row}>
              <SettingsText kind="title">{t("mobileDeletion.title")}</SettingsText>
              <SettingsText>{t("mobileDeletion.serverData")}</SettingsText>
              <SettingsText>{t("mobileDeletion.deviceData")}</SettingsText>
              <SettingsText>{t("mobileDeletion.irreversible")}</SettingsText>
              {counts && (
                <>
                  <SettingsText>{t("mobileDeletion.queued", { count: counts.queued })}</SettingsText>
                  <SettingsText>{t("mobileDeletion.notSent", { count: counts.notSent })}</SettingsText>
                  <SettingsText>{t("mobileDeletion.documentUpdates", { count: counts.documentUpdates })}</SettingsText>
                  {filesKey && (
                    <>
                      <SettingsText>{t("mobileDeletion.nonExportable")}</SettingsText>
                      <SettingsText>{t("mobileDeletion.pendingUploads", { count: counts.pendingUploads })}</SettingsText>
                      <SettingsText>{t("mobileDeletion.stagedFiles", { count: counts.stagedFiles })}</SettingsText>
                      {!!counts.unfinishedImports && <SettingsText>{t("mobileImport.discardOnAccountEnd", { count: counts.unfinishedImports })}</SettingsText>}
                      {counts.otherWork && <SettingsText>{t("mobileDeletion.otherWork")}</SettingsText>}
                      {!pending && (
                        <SettingsSwitch
                          label={t("mobileDeletion.confirmFiles")}
                          value={confirmedFiles === filesKey}
                          disabled={busy}
                          onChange={(checked) => setConfirmedFiles(checked ? filesKey : undefined)}
                        />
                      )}
                    </>
                  )}
                </>
              )}
              {intent !== "confirmed" && (
                <SettingsButton
                  label={t("mobileDeletion.export")}
                  disabled={busy}
                  onPress={() => {
                    setExportResult(undefined);
                    run(async () => {
                      // Closing the share sheet says nothing: the work is still there to export.
                      await exportDeletionWork(
                        identity,
                        shareWork,
                        (count) =>
                          t("mobileDeletion.exportSummary", { count }) +
                          (counts?.unfinishedImports ? "\n" + t("mobileImport.discardOnAccountEnd", { count: counts.unfinishedImports }) : ""),
                        setExportResult,
                        // Nothing was asked of the server, so this failure isn't one of the deletion.
                      ).catch(() => setExportResult("failed"));
                    });
                  }}
                />
              )}
              {exportFeedback && <SettingsText>{exportFeedback}</SettingsText>}
              {review && !pending && (
                <>
                  <SettingsText>{review.email}</SettingsText>
                  <SettingsInput
                    label={t("mobileDeletion.email")}
                    value={typed}
                    onChangeText={setTyped}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="off"
                    keyboardType="email-address"
                    returnKeyType="done"
                  />
                  <SettingsText kind="detail">{t("oauth.mobile.stepUpAccountDeletion")}</SettingsText>
                </>
              )}
              {(!review || !counts) && !error && !pending && !openedPending && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
              {message && <SettingsText>{message}</SettingsText>}
              {refusal && refusal.spaces.length > 0 && (
                <View accessibilityRole="list" style={styles.row}>
                  {refusal.spaces.map(({ id, name }) => (
                    <SettingsText key={id}>{name}</SettingsText>
                  ))}
                </View>
              )}
              {retryAt && <SettingsText>{t("mobileDeletion.retryAt", { time: new Date(retryAt).toLocaleTimeString() })}</SettingsText>}
              <View style={controlStyles.actions}>
                <SettingsButton label={t("common.cancel")} disabled={busy} onPress={closeIfIdle} />
                {pending ? (
                  <SettingsButton
                    label={t("mobileAuth.tryAgain")}
                    disabled={busy || (!getDeletionNetwork() && intent !== "confirmed")}
                    onPress={() => run(async () => showResult(await accountDeletion.resume(identity)))}
                  />
                ) : (
                  <SettingsButton
                    destructive
                    accessibilityHint={t("oauth.mobile.stepUpAccountDeletion")}
                    label={t("account.deleteAccountButton")}
                    disabled={disabled}
                    onPress={confirm}
                  />
                )}
              </View>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

function errorMessage(error: unknown, t: ReturnType<typeof useAccountPresentation>["t"]) {
  if (error instanceof ConnectionError) {
    if (error.details.deletionRefusal) {
      if (error.details.deletionRefusal.spaces.length) return t("mobileDeletion.ownership") + " " + t("mobileDeletion.nothingDeleted");
      return error.details.deletionRefusal.message ?? t(error.details.serverCode === "last_admin" ? "error.lastAdminDelete" : "mobileDeletion.ownership");
    }
    if (error.details.serverCode === "step_up_required" || error.details.serverCode === "invalid_step_up") return t("mobileDeletion.authenticate");
    if (error.code === "cancelled") return t("mobileDeletion.cancelled");
    if (error.code === "offline" || error.code === "tls") return t("mobileDeletion.offline");
    if (error.code === "timeout") return t("mobileDeletion.timeout");
    if (error.code === "upgrade_required") return t("mobileAuth.appUpdate");
    if (error.code === "throttled") return t("error.tooManyRequests");
    if (error.code === "identity_mismatch") return t("mobileDeletion.accountChanged");
    if (error.code === "invalid_request") return t("mobileDeletion.reviewChanged");
  }
  return t("mobileDeletion.failed");
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  row: { gap: space[3] },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, padding: space[5] },
});
