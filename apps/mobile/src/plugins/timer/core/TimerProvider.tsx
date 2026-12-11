import { createContext, useContext, useEffect, useEffectEvent, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { connection, onConnectionPathChanged, partitionId } from "../../../connection/runtime";
import { motion } from "../../../design/tokens";
import { accountKey } from "../../../connection/types";
import { replicaStorage } from "../../../storage/expo";
import { openAccountSync } from "../../../sync/native";
import { foregroundTimerAlerts, scopeTimerAlerts } from "./alerts";
import type { TimerAlert } from "./clock";
import { TimerController } from "./controller";
import { phaseKey, timerFeedbackKey } from "./labels";
import { timerNative } from "./native";
import { hasTimer, refreshAccountTimer } from "./remote";
import { emptyTimer, type TimerNotice } from "./store";

type Feedback = { id: string; message: string; expiresAt: number };
const TimerContext = createContext<{ controller?: TimerController; feedback?: Feedback }>({});
const noSubscribe = () => () => undefined;
const noSnapshot = () => emptyTimer;
const noClock = () => "";

export function TimerProvider({ children }: { children: ReactNode }) {
  const { account } = useAccountPreferences();
  const { t } = useAccountPresentation();
  const publishFeedback = useEffectEvent((account: string, id: string, notice: TimerNotice | TimerAlert) => {
    const feedbackKey = typeof notice === "string" ? timerFeedbackKey(notice) : "mobileTimer.phaseEnded";
    if (!feedbackKey) return;
    const message = t(feedbackKey, typeof notice === "string" ? undefined : { phase: t(phaseKey[notice.kind]) });
    setToast({ key: account, feedback: { id, message, expiresAt: Date.now() + motion.toast } });
    AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
  });
  const identity = account && !account.recoveryPending && account.state !== "upgrade_required" ? account.identity : undefined;
  const key = identity && accountKey(identity);
  const { issuer, instanceId, userId } = identity ?? {};
  const [runtime, setRuntime] = useState<{ key: string; controller: TimerController }>();
  const [toast, setToast] = useState<{ key: string; feedback: Feedback }>();
  useEffect(() => {
    if (!key || !issuer || !instanceId || !userId) return;
    const account = { issuer, instanceId, userId };
    const life = new AbortController();
    let dispose: (() => void) | undefined;

    void (async () => {
      const engine = await openAccountSync(account);
      const replica = await replicaStorage.open({ canonicalOrigin: account.issuer, instanceId: account.instanceId, accountId: account.userId });
      const partition = await partitionId(account);
      if (life.signal.aborted) return;
      const timer = new TimerController(replica, engine, {
        alerts: scopeTimerAlerts(partition, foregroundTimerAlerts()),
        wakeSync: () => {
          if (AppState.currentState === "active") void engine.sync();
        },
        phaseEnded: (alert) => {
          if (timer.getSnapshot().prefs.sound) timerNative.playTimerChime();
          publishFeedback(key, alert.id, alert);
        },
      });
      setRuntime({ key, controller: timer });
      let active = AppState.currentState === "active";
      let checking: Promise<void> | undefined;
      const check = () => {
        if (!active || checking) return;
        checking = refreshAccountTimer(timer, connection, account, life.signal)
          .catch(() => undefined)
          .finally(() => {
            checking = undefined;
          });
      };
      let lastNotice: TimerNotice | undefined;
      let notices = 0;
      const timerStatus = timer.subscribe(() => {
        const { notice } = timer.getSnapshot();
        if (notice === lastNotice) return;
        lastNotice = notice;
        if (notice === "permissionRefused") check();
        else if (notice) publishFeedback(key, `notice:${++notices}`, notice);
      });
      const path = onConnectionPathChanged((available) => {
        if (available) check();
      });
      const time = timerNative.addListener("timerClockChanged", () => {
        void timer.refresh().catch(() => undefined);
      });
      const app = AppState.addEventListener("change", (status) => {
        active = status === "active";
        void timer.setForeground(active).catch(() => undefined);
        if (active) check();
      });
      // R02 checks discovery during its periodic account requests. Respect a live capability change
      // even while the trial screen is closed.
      const unsubscribe = connection.subscribe(() => {
        const profile = connection.getSnapshot().profiles.find(({ profile }) => profile.issuer === account.issuer && profile.instanceId === account.instanceId);
        if (profile?.state !== "online" || hasTimer(profile.profile) === timer.getSnapshot().enabled) return;
        if (hasTimer(profile.profile)) check();
        else void timer.setEnabled(false).catch(() => undefined);
      });
      let retrying = false;
      const syncStatus = engine.subscribe(() => {
        const { phase } = engine.getSnapshot();
        if (phase === "retry") retrying = true;
        if (phase === "idle" && retrying) {
          retrying = false;
          check();
        }
      });
      dispose = () => {
        unsubscribe();
        syncStatus();
        timerStatus();
        path.remove();
        time.remove();
        app.remove();
        timer.dispose();
      };
      void timer.setForeground(active).catch(() => undefined);
      check();
    })().catch(() => undefined);

    return () => {
      life.abort();
      dispose?.();
    };
  }, [key, issuer, instanceId, userId]);

  return (
    <TimerContext.Provider
      value={{
        controller: runtime?.key === key ? runtime?.controller : undefined,
        feedback: toast?.key === key ? toast?.feedback : undefined,
      }}
    >
      {children}
    </TimerContext.Provider>
  );
}

export function useTimer() {
  const context = useContext(TimerContext);
  const snapshot = useSyncExternalStore(context.controller?.subscribe ?? noSubscribe, context.controller?.getSnapshot ?? noSnapshot);
  return { ...context, snapshot };
}

export function useTimerClock(controller?: TimerController) {
  return useSyncExternalStore(controller?.subscribeClock ?? noSubscribe, controller?.getClock ?? noClock);
}
