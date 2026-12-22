import type { AccountRecoveryReason, DeletionIntent } from "./types";
import { ConnectionError, record } from "./errors";
import { controlResponseLimit, defaultTimeoutMs, exchangeHttp, json, responseError, successful, type WireResponse, type WireTransport } from "./http";
import { MOBILE_CLIENT_ID, type AccountIdentity, type ServerProfile } from "./types";

export type ClockReading = { elapsedMs: number; wallMs: number; bootId: string | null };
export type RefreshAttempt = {
  requestId: string;
  started: ClockReading;
  retry?: { received: ClockReading; delayMs: number; definitelyUnspent: boolean };
};
export type Credentials = {
  accessToken: string;
  refreshToken: string;
  tokenUrl: string;
  revokeUrl?: string;
  pendingRefresh?: RefreshAttempt;
  authorizationId?: string;
  rotatedAt?: ClockReading;
  /**
   * The session has ended, and this credential never signs a request for the account again. It is kept only until it is
   * settled whether the whole account was permanently deleted (`ConnectionClient.settleAccountDeletion`): `reported` by
   * a route that isn't taken at its word, or `confirmed` by the server and not yet recorded in the catalog. `disproved`
   * is the opposite: a later sign-in found the account, and the catalog could not drop an older confirmation yet.
   */
  deletion?: "reported" | "confirmed" | "disproved";
};

export type Catalog = {
  version?: 1;
  profiles: { profile: ServerProfile; retired: boolean }[];
  accounts: {
    identity: AccountIdentity;
    status: "active" | "signed_out" | "needs_sign_in";
    displayName?: string;
    recoveryPending?: AccountRecoveryReason;
    deletionIntent?: DeletionIntent;
    deletionProbeAfter?: number;
    deletionDiscardReviewed?: true;
    /**
     * The server told this account's own credential that the whole account was permanently deleted, without a deletion
     * requested here. Only the session endpoint and the token endpoint can say so. An active account never has it.
     */
    deletedElsewhere?: true;
    /**
     * A later sign-in found the account on the server, so what an ended session's credential still says about a deletion
     * no longer counts. It lasts until a sign-in is complete, whose own session can then report a new deletion. With
     * `deletionIntent: "confirmed"` it ends only the confirmation and the reviewed discard: the cleanup stays journaled,
     * and sign-in stays locked until recovery has settled.
     */
    deletionDisproved?: true;
  }[];
  pendingAuthorization?: { id: string; identity: AccountIdentity; displayName?: string };
};

export type OwedRevocation = {
  issuer: string;
  instanceId: string;
  url: string;
  token: string;
  expiresAt: number;
  retryAt?: number;
};

export interface CredentialVault {
  loadCatalog(): Promise<Catalog>;
  saveCatalog(catalog: Catalog): Promise<void>;
  read(key: string): Promise<Credentials | null>;
  write(key: string, credentials: Credentials): Promise<void>;
  remove(key: string): Promise<void>;
  loadRevocations(): Promise<OwedRevocation[]>;
  saveRevocations(entries: OwedRevocation[]): Promise<void>;
  recoverCatalog?(): Promise<void>;
}

export type TokenPair = { accessToken: string; refreshToken: string; expiresIn: number };

export const recoveryWindowMs = 30_000;

/** An uncertain continuity reading cannot authorize replay of a possibly consumed refresh token. */
export function recoveryRemaining(started: ClockReading, now: ClockReading): number {
  const elapsed = now.elapsedMs - started.elapsedMs;
  if (elapsed < 0 || now.bootId !== started.bootId) return 0;
  if (now.bootId !== null) return Math.max(0, recoveryWindowMs - elapsed);
  const wallElapsed = now.wallMs - started.wallMs;
  if (wallElapsed < 0 || Math.abs(wallElapsed - elapsed) > 2_000) return 0;
  return Math.max(0, recoveryWindowMs - Math.max(elapsed, wallElapsed));
}

export function refreshWait(retry: NonNullable<RefreshAttempt["retry"]>, now: ClockReading) {
  const elapsed = now.bootId === retry.received.bootId && now.bootId !== null ? now.elapsedMs - retry.received.elapsedMs : now.wallMs - retry.received.wallMs;
  return Math.max(0, retry.delayMs - Math.max(0, elapsed));
}

export function formRequest(transport: WireTransport, url: string, body: Record<string, string>, timeoutMs = defaultTimeoutMs): Promise<WireResponse> {
  return exchangeHttp(transport, {
    url,
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    timeoutMs,
    maxResponseBytes: controlResponseLimit,
  });
}

export async function exchangeTokens(transport: WireTransport, url: string, form: Record<string, string>, timeoutMs?: number): Promise<TokenPair> {
  const response = await formRequest(transport, url, { ...form, client_id: MOBILE_CLIENT_ID }, timeoutMs);
  if (!successful(response.status)) throw responseError(response, true);
  return parseTokenPair(json(response));
}

export function parseTokenPair(value: unknown): TokenPair {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, token_type: tokenType } = record(value);
  if (
    tokenType !== "Bearer" ||
    typeof accessToken !== "string" ||
    !/^[A-Za-z0-9._~-]{1,256}$/.test(accessToken) ||
    typeof refreshToken !== "string" ||
    !/^[A-Za-z0-9._~-]{1,256}$/.test(refreshToken) ||
    typeof expiresIn !== "number" ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn < 0
  )
    throw new ConnectionError("malformed");
  return { accessToken, refreshToken, expiresIn: Math.max(1, expiresIn) };
}
