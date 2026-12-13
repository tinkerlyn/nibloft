import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { connection, onConnectionPathChanged } from "./runtime";
import { accountKey, type AccountIdentity, type AuthorizationOptions, type AuthorizationStart, type PendingAuthorization, type ServerProfile } from "./types";

export { ConnectionError, type ConnectionErrorCode } from "./errors";
export { dispatchLink, type LinkDispatch } from "./links";
export { accountKey, canonicalAccountTuple, HOSTED_ISSUER, profileKey } from "./types";
export type {
  AccountConnection,
  AccountIdentity,
  AuthorizationOptions,
  AuthorizationStart,
  ConnectionState,
  PendingAuthorization,
  ServerProfile,
} from "./types";
export type { PasswordChallenge, PasswordSignInInput, PasswordSignInResult, RequestOptions, RequestResult } from "./client";
export { connection };
export { partitionId } from "./runtime";
export const forgetServer = connection.forgetServer.bind(connection);
export const retryConnectionInitialization = connection.initialize.bind(connection);
export const recoverConnectionCatalog = connection.recoverCatalog.bind(connection);

/** Probe a server without credentials. A redirect or canonical address requires a new call with the confirmed target. */
export const connectServer = connection.connectServer.bind(connection);

/** Prepare a single-use PKCE flow for a discovered profile. Pass expectedAccount when reconnecting an existing account. */
export function beginAuthorization(profile: ServerProfile, options?: AuthorizationOptions): Promise<AuthorizationStart> {
  return connection.beginAuthorization(profile, options);
}

/** Consume the pending flow, validate the callback and durably sign in. A different account is rejected before local storage. */
export function completeAuthorization(handle: PendingAuthorization, callbackUrl: string | null): Promise<AccountIdentity> {
  return connection.completeAuthorization(handle, callbackUrl);
}

export const supportsPasswordSignIn = connection.supportsPasswordSignIn.bind(connection);
export const passwordSignIn = connection.passwordSignIn.bind(connection);
export const passwordSignInCode = connection.passwordSignInCode.bind(connection);

export function useConnectionSnapshot() {
  const snapshot = useSyncExternalStore(connection.subscribe, connection.getSnapshot);
  useEffect(() => {
    void connection.initialize().catch(() => undefined);
    const retry = () =>
      void connection
        .initialize()
        .then(() => connection.retryPendingRevocations())
        .catch(() => undefined);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") retry();
    });
    const network = onConnectionPathChanged((available) => {
      if (available) retry();
    });
    return () => {
      appState.remove();
      network.remove();
    };
  }, []);
  return snapshot;
}

export function useAccountConnection(identity: AccountIdentity) {
  const key = accountKey(identity);
  return useConnectionSnapshot().accounts.find((entry) => accountKey(entry.identity) === key);
}
