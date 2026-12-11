import { accountKey, isReauthentication, type AccountConnection } from "../connection/types";

export function signedIn({ state }: AccountConnection) {
  return state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed";
}

export function retainsScene(account: AccountConnection) {
  return (signedIn(account) || account.state === "needs_sign_in") && !account.deletionIntent && (!account.recoveryPending || isReauthentication(account.recoveryPending));
}

export function canRestoreScene(account: AccountConnection) {
  return signedIn(account) && !account.deletionIntent && !account.recoveryPending;
}

export function sceneAccounts(accounts: readonly AccountConnection[]) {
  return accounts.filter(retainsScene).map(({ identity }) => accountKey(identity));
}

export function windowAccount(accounts: readonly AccountConnection[], selected: string | null, restoredAccount?: string) {
  if (restoredAccount !== undefined) {
    return accounts.find((account) => canRestoreScene(account) && accountKey(account.identity) === restoredAccount);
  }
  const available = accounts.filter(signedIn);
  return available.find(({ identity }) => accountKey(identity) === selected) ?? available[0];
}
