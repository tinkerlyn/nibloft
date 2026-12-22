import type { MobileDiscovery } from "../reuse/contracts";
import type { PluginCatalog } from "../plugins/fallback/catalog";
import { ConnectionError, type ConnectionErrorCode } from "./errors";
import { normalizeServerUrl } from "./urls";

export const HOSTED_ISSUER = "https://app.nibloft.com";
export const DEFAULT_REDIRECT_URI = "nibloft://oauth/callback";
export const MOBILE_CLIENT_ID = "nibloft-ipad";

export type ServerProfile = Readonly<{
  issuer: string;
  instanceId: string;
  contractVersion: number;
  descriptor: MobileDiscovery;
  spaceTour?: true;
  plugins?: PluginCatalog;
}>;

export type AccountIdentity = Readonly<{
  issuer: string;
  instanceId: string;
  userId: string;
}>;

export const profileKey = ({ issuer, instanceId }: Pick<ServerProfile, "issuer" | "instanceId">) => JSON.stringify([issuer, instanceId]);
export const validUserId = (value: unknown): value is string => typeof value === "string" && /^[!-~]{1,128}$/.test(value);
export const validInstanceId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
export function validIssuer(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return value === normalizeServerUrl(value, true);
  } catch {
    return false;
  }
}

/** The issuer, instance ID and user ID in serialization order. */
export function canonicalAccountTuple({ issuer, instanceId, userId }: AccountIdentity): readonly [string, string, string] {
  if (!validIssuer(issuer) || !validInstanceId(instanceId) || !validUserId(userId)) throw new ConnectionError("malformed");
  return [issuer, instanceId, userId];
}

/** Credential lookup key. Use partitionId for file paths. */
export const accountKey = (identity: AccountIdentity) => JSON.stringify(canonicalAccountTuple(identity));

export type DeletedAccountRecoveryReason = "account_deleted" | "account_deleted_recovered";
export type AccountRecoveryReason = DeletedAccountRecoveryReason | "sign_out" | "session_revoked" | "session_expired" | "needs_sign_in";
export const isAccountRecoveryReason = (value: unknown): value is AccountRecoveryReason =>
  value === "account_deleted" ||
  value === "account_deleted_recovered" ||
  value === "sign_out" ||
  value === "session_revoked" ||
  value === "session_expired" ||
  value === "needs_sign_in";

export const isReauthentication = (reason: unknown) => reason === "session_expired" || reason === "needs_sign_in";

export type ConnectionState = "signed_out" | "connecting" | "online" | "offline" | "needs_sign_in" | "upgrade_required" | "server_identity_changed";
export type DeletionIntent = "pending" | "confirmed";
export type AccountConnection = Readonly<{
  deletionIntent?: DeletionIntent;
  deletionProbeAfter?: number;
  /** The server confirmed that the whole account was permanently deleted, and this iPad did not ask for it. */
  deletedElsewhere?: true;
  /** A later sign-in found the account on the server again, so the deletion it still lists allows no erase. */
  deletionDisproved?: true;
  /** The session has ended, and it is still open whether the server deleted the account (`settleAccountDeletion`). */
  deletionUnsettled?: true;
  identity: AccountIdentity;
  state: ConnectionState;
  displayName?: string;
  recoveryPending?: AccountRecoveryReason;
}>;
export type ProfileConnection = Readonly<{ profile: ServerProfile; state: ConnectionState; sharedInstanceId?: boolean }>;
export type ConnectionSnapshot = Readonly<{
  ready: boolean;
  startupError?: ConnectionErrorCode;
  profiles: readonly ProfileConnection[];
  accounts: readonly AccountConnection[];
}>;

export type AuthorizationOptions = { redirectUri?: string; deviceName?: string; appVersion?: string; expectedAccount?: AccountIdentity };
declare const pendingAuthorization: unique symbol;
export type PendingAuthorization = { readonly [pendingAuthorization]: true };
export type AuthorizationStart = { authorizeUrl: string; handle: PendingAuthorization };
