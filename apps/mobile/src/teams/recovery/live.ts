import { AppState } from "react-native";
import { connection, onConnectionPathChanged } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { replicaStorage } from "../../storage/expo";
import { recoveryUnavailable } from "./client";

export const openRecoveryReplica = ({ issuer: canonicalOrigin, instanceId, userId: accountId }: AccountIdentity) =>
  replicaStorage.open({ canonicalOrigin, instanceId, accountId });

export function onlineRecovery(identity: AccountIdentity, stop: () => void, pause = stop) {
  const key = accountKey(identity);
  let path = true;
  const status = () => {
    const account = connection.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === key);
    if (
      !account ||
      account.recoveryPending ||
      account.deletionIntent ||
      (account.state !== "online" && account.state !== "offline") ||
      (AppState.currentState != null && AppState.currentState !== "active")
    )
      throw recoveryUnavailable();
    return path && account.state === "online";
  };
  const check = () => {
    if (!status()) throw recoveryUnavailable();
  };
  const disconnect = connection.subscribe(() => {
    try {
      if (!status()) pause();
    } catch {
      stop();
    }
  });
  const authorize = connection.subscribeAuthorization((account) => {
    if (accountKey(account) === key) stop();
  });
  const network = onConnectionPathChanged((available) => {
    path = available;
    if (!available) pause();
  });
  const state = AppState.addEventListener("change", (status) => {
    if (status !== "active") stop();
  });
  return {
    check,
    status,
    close() {
      disconnect();
      authorize();
      network.remove();
      state.remove();
    },
  };
}
