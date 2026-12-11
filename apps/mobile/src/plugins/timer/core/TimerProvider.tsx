import { createContext, useContext, useEffect, useEffectEvent, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { connectionKeychain } from "../../../../modules/connection-keychain";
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
import { observeTimerCapability, refreshAccountTimer } from "./remote";
import { TrackingRemote } from "../tracking/remote";
import { emptyTimer, type TimerNotice } from "./store";

type Feedback = { id: string; message: string; expiresAt: number };
const TimerContext = createContext<{ controller?: TimerController; tracking?: TrackingRemote; feedback?: Feedback }>({});
const noSubscribe = () => () => undefined;
const noSnapshot = () => emptyTimer;
const noClock = () => "";

export function TimerProvider({ children }: { children: ReactNode }) {
  const { account } = useAccountPreferences();
  const { t } = useAccountPresentation();
  const publishFeedback = useEffectEvent((account: string, id: string, notice: TimerNotice | TimerAlert | "shortLog") => {
    const feedbackKey = notice === "shortLog" ? "mobileTracker.shortLog" : typeof notice === "string" ? timerFeedbackKey(notice) : "mobileTimer.phaseEnded";
    if (!feedbackKey) return;
    const message = t(feedbackKey, typeof notice === "string" ? undefined : { phase: t(phaseKey[notice.kind]) });
    setToast({ key: account, feedback: { id, message, expiresAt: Date.now() + motion.toast } });
    AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
  });
  const identity =
    account && !account.recoveryPending && !["upgrade_required", "signed_out", "needs_sign_in", "server_identity_changed"].includes(account.state)
      ? account.identity
      : undefined;
  const key = identity && accountKey(identity);
  const { issuer, instanceId, userId } = identity ?? {};
  const [runtime, setRuntime] = useState<{ key: string; controller: TimerController; tracking: TrackingRemote }>();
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
      let shortLog: string | undefined;
      let shortLogSignal: string | undefined;
      const timer = new TimerController(replica, engine, {
        alerts: scopeTimerAlerts(partition, foregroundTimerAlerts()),
        readClock: () => connectionKeychain.clock(),
        checkBeforeCompletion: () => engine.sync(),
        wakeSync: () => {
          if (AppState.currentState === "active") void engine.sync();
        },
        phaseEnded: (alert) => {
          if (timer.getSnapshot().prefs.sound) timerNative.playTimerChime();
          if (shortLogSignal !== alert.id) publishFeedback(key, alert.id, alert);
        },
      });
      const tracking = new TrackingRemote(replica, connection, account, engine);
      const stopTrackerRefresh = tracking.watchPendingLogs();
      setRuntime({ key, controller: timer, tracking });
      let active = AppState.currentState === "active";
      let checking: Promise<void> | undefined;
      const check = () => {
        if (!active || checking) return;
        checking = refreshAccountTimer(timer, connection, account, life.signal, async () => {
          await tracking.refresh().catch(() => undefined);
          await engine.sync();
          if (!life.signal.aborted && !(await tracking.read()).list) await tracking.refresh().catch(() => undefined);
        })
          .catch(() => undefined)
          .finally(() => {
            checking = undefined;
          });
      };
      let lastNotice: TimerNotice | undefined;
      let notices = 0;
      const timerStatus = timer.subscribe(() => {
        const current = timer.getSnapshot();
        if (current.shortLog && shortLog !== current.shortLog) {
          shortLog = current.shortLog;
          shortLogSignal = current.signal?.id;
          publishFeedback(key, shortLog, "shortLog");
          return;
        }
        const { notice } = current;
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
      const unsubscribe = observeTimerCapability(timer, connection, account, check);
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
        stopTrackerRefresh();
        tracking.dispose();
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
        tracking: runtime?.key === key ? runtime?.tracking : undefined,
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
