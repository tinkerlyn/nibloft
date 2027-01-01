import { useSyncExternalStore } from "react";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { getRecoverySnapshot, subscribeRecovery } from "../../sync/native";

/**
 * Whether somebody still has to decide what happens to the unsent work of an account that ended here. Its data stays locked
 * until then, also when they have signed in to it again.
 */
export function useUndecided(identity: AccountIdentity | undefined): boolean {
  return useSyncExternalStore(
    subscribeRecovery,
    () => !!identity && getRecoverySnapshot().some((entry) => entry.phase !== "reauth" && accountKey(entry.identity) === accountKey(identity)),
  );
}
