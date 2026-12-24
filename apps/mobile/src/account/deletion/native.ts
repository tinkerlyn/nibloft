import { Alert, AppState } from "react-native";
import { connection, onConnectionPathChanged } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { t } from "../../reuse/i18n";
import { finishDeletedAccount } from "../../sync/native";
import { clearAccountSelection } from "../preferences/runtime";
import { AccountDeletion } from "./flow";
import { removalMessage, type RemovalOutcome } from "./outcome";

export const accountDeletion = new AccountDeletion(connection, async (identity, reason) => {
  await clearAccountSelection(identity);
  return finishDeletedAccount(identity, reason);
});

const sheetListeners = new Set<() => void>();
let sheetPresented = false;
export const isDeletionSheetPresented = () => sheetPresented;
export function subscribeDeletionSheet(listener: () => void) {
  sheetListeners.add(listener);
  return () => sheetListeners.delete(listener);
}

// UIKit can present the recovery sheet once the deletion sheet has dismissed.
export function holdDeletionSheet() {
  const set = (presented: boolean) => {
    sheetPresented = presented;
    for (const listener of sheetListeners) listener();
  };
  set(true);
  return () => set(false);
}

const listeners = new Set<() => void>();
let available = true;
export const getDeletionNetwork = () => available;
export function subscribeDeletionNetwork(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function canDeleteOnline(identity: AccountIdentity) {
  return available && connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(identity) && entry.state === "online");
}

const signInListeners = new Set<() => void>();
export function subscribeDeletionSignIn(listener: () => void) {
  signInListeners.add(listener);
  return () => {
    signInListeners.delete(listener);
  };
}

export function hasRemainingAccount() {
  return connection.getSnapshot().accounts.some(({ state }) => state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed");
}

export function presentRecoveredDeletion(outcome: RemovalOutcome) {
  if (!hasRemainingAccount()) for (const listener of signInListeners) listener();
  Alert.alert(removalMessage(outcome));
}

export function startDeletionRecovery() {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempted = new Map<string, number>();
  const check = () => {
    if (stopped || AppState.currentState === "background") return;
    for (const { identity, deletionIntent } of connection.getSnapshot().accounts) {
      if (!deletionIntent || (!available && deletionIntent === "pending")) continue;
      void accountDeletion
        .resume(identity)
        .then((result) => {
          if (stopped) return;
          if (result === "deleted" || result === "removed") presentRecoveredDeletion(result);
          if (result === "unconfirmed") Alert.alert(t("mobileDeletion.unconfirmed"));
          if (result === "kept") Alert.alert(t("mobileDeletion.kept"));
        })
        .catch(() => undefined);
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    if (stopped || !available || AppState.currentState === "background") return;
    const now = Date.now();
    const waiting = connection.getSnapshot().accounts.flatMap(({ identity, deletionProbeAfter }) => {
      const key = accountKey(identity);
      return deletionProbeAfter !== undefined && attempted.get(key) !== deletionProbeAfter ? [{ key, due: deletionProbeAfter }] : [];
    });
    if (waiting.length)
      timer = setTimeout(
        () => {
          for (const { key, due } of waiting) {
            if (due <= Date.now()) attempted.set(key, due);
          }
          check();
          schedule();
        },
        Math.min(2_147_483_647, Math.max(0, Math.min(...waiting.map(({ due }) => due)) - now)),
      );
  };
  const unsubscribe = connection.subscribe(schedule);
  const path = onConnectionPathChanged((connected) => {
    available = connected;
    for (const listener of listeners) listener();
    if (connected) check();
    schedule();
  });
  const app = AppState.addEventListener("change", (state) => {
    if (state === "active") check();
    schedule();
  });
  void connection
    .initialize()
    .then(() => {
      check();
      schedule();
    })
    .catch(() => undefined);
  return () => {
    stopped = true;
    path.remove();
    app.remove();
    unsubscribe();
    clearTimeout(timer);
  };
}
