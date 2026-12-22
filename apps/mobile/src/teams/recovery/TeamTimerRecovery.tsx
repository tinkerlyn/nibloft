import { useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { copyShellText } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { ConnectionError } from "../../connection/errors";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { pendingAccessChange } from "../../policy/pending";
import { MINUTE } from "../../plugins/timer/core/clock";
import { formatTimerMinutes } from "../../reuse/timer";
import { useRetryWait } from "../../spaces/useSpaceAdmin";
import type { Replica } from "../../storage";
import { recoveryClient, recoveryUnavailable } from "./client";
import { onlineRecovery, openRecoveryReplica } from "./live";
import { actOnTimerDraft, listLockedTimerDrafts, type LockedTimer } from "./timer";

type Result = Awaited<ReturnType<typeof actOnTimerDraft>> | "unavailable";

export function TeamTimerRecovery({ identity, visible, online }: { identity: AccountIdentity; visible: boolean; online: boolean }) {
  const { t, locale } = useAccountPresentation();
  const key = accountKey(identity);
  const { issuer, instanceId, userId } = identity;
  const [state, setState] = useState<{ key: string; replica: Replica; drafts: LockedTimer[] }>();
  const [result, setResult] = useState<{ ref: string; status: Result }>();
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState<number>();
  const cooling = useRetryWait(retryAt) > 0;
  const operation = useRef<AbortController | undefined>(undefined);
  const ready = useRef(false);

  useLayoutEffect(() => {
    ready.current = visible && online;
    if (!ready.current) setResult(undefined);
    return () => {
      ready.current = false;
      operation.current?.abort();
    };
  }, [key, visible, online]);

  useLayoutEffect(() => {
    if (!visible) return;
    let active = true;
    let detach: (() => void) | undefined;
    let revision = 0;
    const identity = { issuer, instanceId, userId };
    setState(undefined);
    void openRecoveryReplica(identity)
      .then((replica) => {
        if (!active) return;
        const read = () => {
          const latest = ++revision;
          void replica
            .readSnapshot((tx) => listLockedTimerDrafts(tx, replica, identity))
            .then(
              (drafts) => active && latest === revision && setState({ key, replica, drafts }),
              () => active && latest === revision && setState(undefined),
            );
        };
        detach = replica.subscribe(({ changes }) => {
          if (changes.some(({ table }) => ["sync_outbox", "sync_catalog", "sync_frames", "sync_recovery", pendingAccessChange].includes(table))) read();
        });
        read();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      detach?.();
    };
  }, [key, visible, issuer, instanceId, userId]);

  if (!visible || state?.key !== key || (!state.drafts.length && result?.status !== "copied")) return null;
  const { drafts, replica } = state;
  function run(draft: LockedTimer, action: "request" | "release") {
    if (!ready.current || operation.current || cooling) return;
    const attempt = new AbortController();
    operation.current = attempt;
    setBusy(true);
    setResult(undefined);
    const stop = () => {
      attempt.abort();
      setResult(undefined);
    };
    const live = onlineRecovery(identity, stop);
    const current = () => {
      if (!ready.current || attempt.signal.aborted) throw recoveryUnavailable();
      live.check();
    };
    void connection
      .pinAccount(identity)
      .then(({ request }) =>
        actOnTimerDraft(replica, recoveryClient(request, identity, attempt.signal, current), identity, draft, action, current, (focusMs) =>
          copyShellText(formatTimerMinutes(focusMs / MINUTE, locale)),
        ),
      )
      .then(
        (status) => {
          if (!attempt.signal.aborted) setResult({ ref: draft.ref, status });
        },
        (error: unknown) => {
          if (attempt.signal.aborted) return;
          if (error instanceof ConnectionError && error.code === "throttled") setRetryAt(Date.now() + (error.details.retryAfterMs ?? 60_000));
          setResult({ ref: draft.ref, status: "unavailable" });
        },
      )
      .finally(() => {
        live.close();
        if (operation.current === attempt) {
          operation.current = undefined;
          setBusy(false);
        }
      });
  }
  return (
    <SettingsGroup title={t("teamDraft.timerTitle")} footer={online ? t("teamDraft.timerHelp") : t("teamDraft.online")}>
      {result?.status === "copied" && <SettingsText kind="detail">{t("teamDraft.timerCopied")}</SettingsText>}
      {drafts.map((draft, index) => (
        <View key={draft.ref}>
          <SettingsText>{t("teamDraft.timerEntry", { number: index + 1 })}</SettingsText>
          {result?.ref === draft.ref && result.status !== "copied" && <SettingsText kind="detail">{t(`teamDraft.${result.status}`)}</SettingsText>}
          <View style={styles.actions}>
            <SettingsButton label={t("teamDraft.request")} onPress={() => run(draft, "request")} disabled={!online || busy || cooling} />
            <SettingsButton label={t("teamDraft.timerCopy")} onPress={() => run(draft, "release")} disabled={!online || busy || cooling} />
          </View>
        </View>
      ))}
    </SettingsGroup>
  );
}
