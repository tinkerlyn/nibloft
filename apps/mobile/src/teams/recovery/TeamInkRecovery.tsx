import { useLayoutEffect, useRef, useState } from "react";
import { Share, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { ConnectionError } from "../../connection/errors";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { useRetryWait } from "../../spaces/useSpaceAdmin";
import type { Replica } from "../../storage";
import { expoReplicaFiles } from "../../storage/expo";
import { child } from "../../storage/layout";
import { actOnStroke, type RecoveryResult, type StageStroke } from "./actions";
import { recoveryClient, recoveryUnavailable } from "./client";
import { listLockedInk, type LockedStroke } from "./journal";
import { onlineRecovery, openRecoveryReplica } from "./live";
import { TeamTimerRecovery } from "./TeamTimerRecovery";

const stageStroke: StageStroke = async (svg) => {
  const root = await expoReplicaFiles.root();
  const directory = child(root, "team-ink-" + expoReplicaFiles.randomId());
  const file = child(directory, "Nibloft-stroke.svg");
  const remove = () => expoReplicaFiles.remove(directory);
  await expoReplicaFiles.mkdir(directory, true);
  try {
    await expoReplicaFiles.writeText(file, svg, true);
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    release: async () => (await Share.share({ url: "file://" + encodeURI(file) })).action === Share.sharedAction,
    remove,
  };
};

export function TeamInkRecovery(props: { identity: AccountIdentity; visible: boolean; online: boolean }) {
  return (
    <>
      <InkRecovery {...props} />
      <TeamTimerRecovery {...props} />
    </>
  );
}

function InkRecovery({ identity, visible, online }: { identity: AccountIdentity; visible: boolean; online: boolean }) {
  const { t } = useAccountPresentation();
  const key = accountKey(identity);
  const [state, setState] = useState<{ key: string; replica: Replica; drafts: LockedStroke[] }>();
  const [notice, setNotice] = useState<{ ref: string; result: RecoveryResult | "unavailable" }>();
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState<number>();
  const cooling = useRetryWait(retryAt) > 0;
  const action = useRef<AbortController | null>(null);
  const onlineUi = useRef(false);

  useLayoutEffect(() => {
    onlineUi.current = visible && online;
    if (!onlineUi.current) {
      action.current?.abort();
      setNotice(undefined);
    }
    return () => {
      onlineUi.current = false;
      action.current?.abort();
    };
  }, [key, visible, online]);

  useLayoutEffect(() => {
    if (!visible) return;
    let active = true;
    let detach: (() => void) | undefined;
    let generation = 0;
    setState(undefined);
    void openRecoveryReplica(identity)
      .then((replica) => {
        if (!active) return;
        const refresh = () => {
          const version = ++generation;
          void replica
            .readSnapshot((tx) => listLockedInk(tx, replica, identity.instanceId))
            .then(
              (drafts) => active && version === generation && setState({ key, replica, drafts }),
              () => active && version === generation && setState(undefined),
            );
        };
        detach = replica.subscribe(({ changes }) => {
          if (
            changes.some(({ table }) =>
              ["team_ink_drafts", "ink_recovery", "ink_access", "sync_catalog", "sync_frames", "surface_ink_ops", "file_ink_commands"].includes(table),
            )
          )
            refresh();
        });
        refresh();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      detach?.();
    };
  }, [key, visible]);

  if (!visible || state?.key !== key || !state.drafts.length) return null;
  const { replica, drafts } = state;
  function run(draft: LockedStroke, operation: "request" | "check" | "save") {
    if (!onlineUi.current || action.current || cooling) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    setNotice(undefined);
    const stop = () => {
      controller.abort();
      setNotice(undefined);
    };
    const live = onlineRecovery(identity, stop);
    const current = () => {
      if (!onlineUi.current || controller.signal.aborted) throw recoveryUnavailable();
      live.check();
    };
    void connection
      .pinAccount(identity)
      .then(({ request }) => actOnStroke(replica, recoveryClient(request, identity, controller.signal, current), draft, operation, current, stageStroke))
      .then(
        (result) => {
          if (!controller.signal.aborted) setNotice({ ref: draft.binding.draftRef, result });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof ConnectionError && error.code === "throttled") setRetryAt(Date.now() + (error.details.retryAfterMs ?? 60_000));
          setNotice({ ref: draft.binding.draftRef, result: "unavailable" });
        },
      )
      .finally(() => {
        live.close();
        if (action.current === controller) {
          action.current = null;
          setBusy(false);
        }
      });
  }
  return (
    <SettingsGroup title={t("teamDraft.title")} footer={online ? t("teamDraft.mobileHelp") : t("teamDraft.online")}>
      {drafts.map((draft, index) => {
        const ref = draft.binding.draftRef;
        const result = notice?.ref === ref ? notice.result : undefined;
        return (
          <View key={ref}>
            <SettingsText>{t(draft.kind === "file" ? "teamDraft.pdfStroke" : "teamDraft.stroke", { number: index + 1 })}</SettingsText>
            {result && <SettingsText kind="detail">{t(result === "saved" ? "teamDraft.mobileSaved" : `teamDraft.${result}`)}</SettingsText>}
            <View style={styles.actions}>
              <SettingsButton label={t("teamDraft.request")} onPress={() => run(draft, "request")} disabled={!online || busy || cooling} />
              <SettingsButton label={t("teamDraft.check")} onPress={() => run(draft, "check")} disabled={!online || busy || cooling} />
              {result === "approved" && <SettingsButton label={t("teamDraft.save")} onPress={() => run(draft, "save")} disabled={!online || busy || cooling} />}
            </View>
          </View>
        );
      })}
    </SettingsGroup>
  );
}
