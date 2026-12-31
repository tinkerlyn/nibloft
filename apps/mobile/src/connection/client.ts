import { coverUploadTimeoutMs, type CoverUpload, type StagedUpload } from "./assets";
import { emailSchema, setupInput, type SetupInput } from "../reuse/account";
import { mobileDeviceDetailsInput } from "../reuse/contracts";
import {
  accountAssetLimit,
  exchangeAsset,
  type AccountAsset,
  type AssetChunk,
  type AccountMultipart,
  type AssetOperation,
  type AssetResponse,
  type AssetTransport,
  type StagedImport,
} from "./assets";
import { Authorization, boundedText, type ConnectionCrypto } from "./authorization";
import {
  exchangeTokens,
  parseTokenPair,
  recoveryRemaining,
  recoveryWindowMs,
  refreshWait,
  type RefreshAttempt,
  type Catalog,
  type ClockReading,
  type Credentials,
  type CredentialVault,
  type TokenPair,
} from "./credentials";
import { Discovery, oauthMetadata, requireMobileSignIn, type AuthorizationMetadata } from "./discovery";
import { canRetry, ConnectionError, isTerminal, isUnreachable, record } from "./errors";
import {
  abortable,
  assertActive,
  controlResponseLimit,
  defaultTimeoutMs,
  exchangeHttp,
  json,
  responseError,
  successful,
  type WireResponse,
  type WireTransport,
} from "./http";
import {
  accountKey,
  MOBILE_CLIENT_ID,
  profileKey,
  validUserId,
  type AccountIdentity,
  type AccountRecoveryReason,
  type AuthorizationOptions,
  type ConnectionSnapshot,
  type ConnectionState,
  type DeletedAccountRecoveryReason,
  type PendingAuthorization,
  type ServerProfile,
} from "./types";
import { containsUrl, pinnedUrl, requestAddress } from "./urls";
import { gateForVault, type WithLock } from "./gate";
import type { Socket, SocketClosed, SocketTransport } from "./socket";
import { SessionRevocations } from "./revocations";
import type { DeadlineHeaders } from "../policy/deadline";

export const mobileApiPrefix = "/api/mobile/v1";
const currentSessionPath = `${mobileApiPrefix}/sessions/current`;
const profileLifetime = 60_000;
const profileRevalidateAfter = 45_000;
const rotationCooldown = 30_000;
const settleDelay = 5_000;
const longestSettleDelay = 10 * 60_000;

/** The explicit answer for a deleted account. Any other ended session, revoked ones included, says nothing about it. */
const reportsDeletedAccount = (error: ConnectionError) => error.code === "session_revoked" && error.details.endedBecause === "account_deleted";

function terminalReason(error: ConnectionError): AccountRecoveryReason {
  return error.code === "session_expired" || error.code === "session_revoked" ? error.code : "needs_sign_in";
}

type SmallAssetOptions = Pick<RequestOptions, "signal" | "timeoutMs">;

type DispatchGuard = <T>(start: () => Promise<T>) => Promise<T>;

export type RequestOptions = {
  method?: "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  /** Do not resend after any response or transport loss, including rejected credentials. */
  singleAttempt?: boolean;
  /** Background reads leave credential rotation and terminal recovery to foreground sync. */
  skipCredentialRefresh?: boolean;
  ifMatch?: string;
  ifNoneMatch?: string;
  idempotencyKey?: string;
  generation?: string;
  /** Surface writes and offline creates name the account and sync incarnation they act for (docs/SURFACE_SYNC.md). */
  surfaceAccount?: { accountId: string; incarnation?: string };
  contentWrite?: { generation: string; id: string };
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** An async check can guard the last step from its snapshot to transport dispatch. */
  beforeSend?: (() => void | Promise<void | DispatchGuard>) & { checkAtDispatch?: () => void };
  retryRead?: boolean;
  /** Read headers from the final successful response. */
  observeResponseHeaders?: (headers: Readonly<Record<string, string>>) => void;
  observeServerClock?: (date: number, reading: ClockReading) => void;
  observeOfflineDeadline?: (headers: DeadlineHeaders) => void;
};

/** A socket to the account's own server. The access token goes only to `hello`, which puts it in the first frame. */
export type SocketOptions = {
  hello: (accessToken: string) => Promise<Uint8Array>;
  message: (bytes: Uint8Array) => void;
  /** The socket ended by itself, or with the account's session on this iPad (`signed_out`); not after `close`. */
  closed: (event: SocketClosed) => void;
  /** The token the server refused last: it is renewed first, unless it was already. */
  rejected?: string;
  signal?: AbortSignal;
};

type InternalRequestOptions = RequestOptions & { pushWire?: { body?: string; signature?: string } };

export type RequestResult<T> = { status: 304; etag?: string; notModified: true } | { status: number; etag?: string; notModified: false; data: T | undefined };

export type DeviceSetupAttempt = {
  key: string;
  proof: string;
  owner: Omit<SetupInput, "password">;
  device: { deviceName: string; platform: string; appVersion?: string };
};

export type { AccountRecoveryReason } from "./types";

declare const passwordChallenge: unique symbol;
export type PasswordChallenge = { readonly [passwordChallenge]: true };
export type PasswordSignInInput = { email: string; password: string; appVersion?: string; expectedAccount?: AccountIdentity };
export type PasswordSignInResult = { kind: "signedIn"; account: AccountIdentity } | { kind: "twoFactor"; challenge: PasswordChallenge };
type PendingPasswordChallenge = {
  profile: ServerProfile;
  metadata: AuthorizationMetadata;
  challenge: string;
  device: { deviceName: string; platform?: string; appVersion?: string };
  expectedAccount?: AccountIdentity;
};

function passwordDevice(appVersion?: string) {
  const version = boundedText(appVersion, 40);
  return { deviceName: "iPad", platform: "iPadOS", ...(version && { appVersion: version }) };
}
type BeforeAccountEnds = (identity: AccountIdentity, reason: AccountRecoveryReason) => Promise<void>;
/**
 * Whether the cleanup of a deletion requested here has stopped at work it must keep locked, with nothing left to remove.
 * It runs inside the connection's queue, so it must not wait for work that uses the connection.
 */
type DeletionSettled = (identity: AccountIdentity) => Promise<boolean>;

export type ConnectionDependencies = {
  vault: CredentialVault;
  transport: WireTransport;
  assetTransport?: AssetTransport;
  socketTransport?: SocketTransport;
  crypto: ConnectionCrypto;
  clock: () => ClockReading;
  allowLoopbackHttp?: boolean;
  jitter?: () => number;
  delay?: (ms: number) => Promise<void>;
  withLock?: WithLock;
};

export class ConnectionClient {
  private catalog: Catalog = { profiles: [], accounts: [] };
  private snapshot: ConnectionSnapshot = { ready: false, profiles: [], accounts: [] };
  private readonly profileStates = new Map<string, ConnectionState>();
  private readonly accountStates = new Map<string, ConnectionState>();
  private readonly listeners = new Set<() => void>();
  private readonly authorizationListeners = new Set<(identity: AccountIdentity) => void>();
  private readonly checks = new Map<string, Promise<ServerProfile>>();
  private readonly passwordChallenges = new WeakMap<PasswordChallenge, PendingPasswordChallenge>();
  private readonly cachedProfiles = new Map<string, { profile: ServerProfile; checkedAt: number }>();
  private readonly probeAfter = new Map<string, number>();
  private readonly freshRejections = new Map<string, number>();
  private readonly withLock: WithLock;
  private readonly revocations: SessionRevocations;
  private readonly refreshes = new Map<string, Promise<Credentials>>();
  private readonly accessExpiry = new Map<string, { token: string; elapsed: number }>();
  private readonly bearerRevisions = new Map<string, number>();
  private readonly bearerListeners = new Set<(identity: AccountIdentity) => void>();
  private readonly revisions = new Map<string, number>();
  /** How to end each account's open sockets, with its session. */
  private readonly sockets = new Map<string, Set<() => void>>();
  /** Ended accounts whose kept credential still has to settle whether the server deleted them. */
  private readonly unsettled = new Map<string, { failures: number; notBefore: number }>();
  private readonly settlements = new Map<string, Promise<number | undefined>>();
  /** When this run last heard that an account was deleted, counted across accounts (`noteDeletion`). */
  private readonly deletionsHeard = new Map<string, number>();
  private deletionCount = 0;
  private readonly discovery: Discovery;
  private readonly authorization: Authorization;
  private readonly allowLoopbackHttp: boolean;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly jitter: () => number;
  private initialization?: Promise<void>;
  private beforeAccountEnds?: BeforeAccountEnds;
  private deletionSettled?: DeletionSettled;
  private mutations = Promise.resolve();

  constructor(private readonly deps: ConnectionDependencies) {
    this.allowLoopbackHttp = deps.allowLoopbackHttp === true;
    this.discovery = new Discovery(deps.transport, this.allowLoopbackHttp);
    this.authorization = new Authorization(deps.crypto, () => deps.clock().elapsedMs);
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.jitter = deps.jitter ?? Math.random;
    this.withLock = deps.withLock ?? gateForVault(deps.vault);
    this.revocations = new SessionRevocations(
      deps.vault,
      deps.transport,
      deps.clock,
      this.withLock,
      this.allowLoopbackHttp,
      async (entry) => {
        await this.probeProfile(entry);
      },
      (issuer, url) => this.assertScope(issuer, url),
    );
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeAuthorization = (listener: (identity: AccountIdentity) => void) => {
    this.authorizationListeners.add(listener);
    return () => this.authorizationListeners.delete(listener);
  };

  policyClock = () => this.deps.clock();
  bearerRevision = (identity: AccountIdentity) => this.bearerRevisions.get(accountKey(identity)) ?? 0;

  subscribeBearerRenewal(listener: (identity: AccountIdentity) => void) {
    this.bearerListeners.add(listener);
    return () => this.bearerListeners.delete(listener);
  }

  /** Without `deletionSettled`, an account deleted from here can't sign in again before its cleanup removed it. */
  configureAccountRecovery(beforeAccountEnds: BeforeAccountEnds, deletionSettled?: DeletionSettled) {
    this.beforeAccountEnds = beforeAccountEnds;
    this.deletionSettled = deletionSettled;
  }

  initialize(): Promise<void> {
    this.initialization ??= this.restore()
      .then(() => {
        for (const { identity, status } of this.catalog.accounts) {
          if (status === "active" && this.accountStates.get(accountKey(identity)) === "offline") this.revalidateInBackground(identity);
          if (this.unsettled.has(accountKey(identity))) void this.settleAccountDeletion(identity).catch(() => undefined);
        }
        void this.retryPendingRevocations().catch(() => undefined);
      })
      .catch((error: unknown) => {
        this.initialization = undefined;
        this.snapshot = { ...this.snapshot, ready: false, startupError: error instanceof ConnectionError ? error.code : "storage" };
        for (const listener of this.listeners) listener();
        throw error;
      });
    return this.initialization;
  }

  async recoverCatalog() {
    if (this.snapshot.startupError !== "catalog_corrupt" || !this.deps.vault.recoverCatalog) throw new ConnectionError("catalog_corrupt");
    await this.deps.vault.recoverCatalog();
    await this.initialize();
  }

  retryPendingRevocations() {
    return this.revocations.retry();
  }

  private async restore() {
    const { pendingAuthorization, ...catalog } = await this.deps.vault.loadCatalog();
    this.catalog = catalog;
    if (pendingAuthorization) {
      const { identity, id, displayName } = pendingAuthorization;
      const credentials = await this.deps.vault.read(accountKey(identity));
      if (credentials?.authorizationId === id) this.catalog = this.catalogWithStatus(identity, "active", displayName, undefined, true);
      await this.deps.vault.saveCatalog(this.catalog);
    }
    let needsRecoverySave = false;
    for (const entry of this.catalog.accounts) {
      const { identity, status } = entry;
      const key = accountKey(identity);
      const credentials = await this.deps.vault.read(key);
      const disproved = entry.deletionDisproved || credentials?.deletion === "disproved";
      if (entry.deletionIntent === "confirmed" && credentials?.deletion === "disproved") {
        // The cleanup goes on as journaled, but its confirmation no longer counts, even if the catalog could not say so.
        this.catalog = this.catalogWithoutDeletion(key);
        needsRecoverySave = true;
        this.unsettled.set(key, { failures: 0, notBefore: 0 });
      }
      if (credentials?.deletion && !entry.deletionIntent && (disproved || credentials.deletion === "confirmed" || status !== "signed_out")) {
        // The credential says that the session ended, even if the catalog could not be written then.
        const deleted = !disproved && credentials.deletion === "confirmed";
        if (disproved) this.catalog = this.catalogWithoutDeletion(key);
        const ended = status === "active" ? "needs_sign_in" : status;
        const pending = status === "active" && this.beforeAccountEnds ? (entry.recoveryPending ?? "session_revoked") : undefined;
        this.catalog = this.catalogWithStatus(identity, ended, undefined, pending, false, deleted);
        needsRecoverySave ||= status === "active" || deleted || disproved;
        this.unsettled.set(key, { failures: 0, notBefore: 0 });
        this.accountStates.set(key, ended);
        continue;
      }
      if (status !== "active" && credentials && entry.deletionIntent !== "confirmed") await this.queueRevocationAndRemove(identity, key, credentials);
      const hasCredentials = status === "active" && credentials !== null;
      if (status === "active" && !hasCredentials && this.beforeAccountEnds && !entry.deletionIntent) {
        this.catalog = this.catalogWithStatus(identity, "needs_sign_in", undefined, entry.recoveryPending ?? "needs_sign_in");
        needsRecoverySave = true;
      }
      this.accountStates.set(key, status === "signed_out" ? "signed_out" : hasCredentials || entry.deletionIntent ? "offline" : "needs_sign_in");
    }
    if (needsRecoverySave) await this.deps.vault.saveCatalog(this.catalog).catch(() => undefined);
    this.publish();
  }

  /** A redirect or canonical address is confirmed by an explicit new call with the proposed target. */
  async connectServer(input: string, options: { acceptReplacement?: string; signal?: AbortSignal } = {}): Promise<ServerProfile> {
    await this.initialize();
    const probed = await this.discovery.probe(input, options.signal);
    return this.mutate(async () => {
      assertActive(options.signal);
      const current = this.catalog.profiles.find((entry) => !entry.retired && entry.profile.issuer === probed.issuer)?.profile;
      const profile = current?.instanceId === probed.instanceId && probed.plugins === undefined ? { ...probed, plugins: current.plugins } : probed;
      if (current && current.instanceId !== profile.instanceId) {
        this.setProfileState(current, "server_identity_changed");
        if (options.acceptReplacement !== profile.instanceId) throw this.changed(profile);
      }
      requireMobileSignIn(profile);
      const profiles = this.catalog.profiles
        .filter((entry) => profileKey(entry.profile) !== profileKey(profile))
        .map((entry) => (entry.profile.issuer === profile.issuer ? { ...entry, retired: true } : entry));
      await this.save({ ...this.catalog, profiles: [...profiles, { profile, retired: false }] });
      this.cacheProfile(profile);
      if (current && current.instanceId !== profile.instanceId) this.cachedProfiles.delete(profileKey(current));
      this.setProfileState(profile, "online");
      return profile;
    });
  }

  async forgetServer(profile: ServerProfile) {
    await this.initialize();
    await this.mutate(async () => {
      const key = profileKey(profile);
      if (this.catalog.accounts.some(({ identity }) => profileKey(identity) === key)) throw new ConnectionError("profile_has_accounts");
      await this.save({ ...this.catalog, profiles: this.catalog.profiles.filter((entry) => profileKey(entry.profile) !== key) });
      this.cachedProfiles.delete(key);
      this.profileStates.delete(key);
      this.probeAfter.delete(key);
      this.publish();
    });
  }

  async beginAuthorization(profile: ServerProfile, options: AuthorizationOptions = {}) {
    const expectedAccount = options.expectedAccount && { ...options.expectedAccount };
    await this.initialize();
    const fresh = await this.profileForRequest(profile);
    const metadata = await oauthMetadata(this.deps.transport, fresh, this.allowLoopbackHttp);
    this.assertScope(fresh.issuer, new URL(metadata.authorizeUrl));
    return this.authorization.begin(fresh, metadata, { ...options, expectedAccount });
  }

  async completeAuthorization(handle: PendingAuthorization, callbackUrl: string | null): Promise<AccountIdentity> {
    const flow = this.authorization.consume(handle, callbackUrl);
    const profile = await this.probeProfile(flow.profile);
    if (profile.descriptor.issuer !== flow.profile.descriptor.issuer) throw new ConnectionError("issuer_mismatch");
    this.assertUsable(profile);
    this.assertScope(profile.issuer, new URL(flow.metadata.tokenUrl));
    const issued = this.deps.clock().elapsedMs;
    const tokens = await exchangeTokens(this.deps.transport, flow.metadata.tokenUrl, {
      grant_type: "authorization_code",
      code: flow.code,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.verifier,
    });
    return this.adoptSession(profile, flow.metadata, tokens, issued, { expectedAccount: flow.expectedAccount });
  }

  /** True when the server takes the iPad's password sign-in, so the app can show its own form. */
  supportsPasswordSignIn(profile: ServerProfile) {
    return profile.descriptor.operations.sessions?.password === true;
  }

  /**
   * Sign in with an email and password in the app's own form. The server answers with the same device session the
   * browser exchange produces, or asks for the authenticator code first. The password is never stored.
   */
  async passwordSignIn(profile: ServerProfile, input: PasswordSignInInput, signal?: AbortSignal): Promise<PasswordSignInResult> {
    const email = emailSchema.safeParse(input.email);
    const device = mobileDeviceDetailsInput.safeParse(passwordDevice(input.appVersion));
    if (!email.success || !input.password || input.password.length > 256 || !device.success) throw new ConnectionError("invalid_request");
    await this.initialize();
    const fresh = await this.probeProfile(profile, signal);
    if (!this.supportsPasswordSignIn(fresh)) throw new ConnectionError("mobile_sign_in_unavailable");
    requireMobileSignIn(fresh);
    const metadata = await oauthMetadata(this.deps.transport, fresh, this.allowLoopbackHttp, signal);
    const issued = this.deps.clock().elapsedMs;
    const result = await this.postPassword(fresh, "/sessions/password", { email: email.data, password: input.password, device: device.data }, signal);
    if (record(result).twoFactorRequired === true) {
      const { challenge } = record(result);
      if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new ConnectionError("malformed");
      const handle = Object.freeze({}) as PasswordChallenge;
      this.passwordChallenges.set(handle, { profile: fresh, metadata, challenge, device: device.data, expectedAccount: input.expectedAccount });
      return { kind: "twoFactor", challenge: handle };
    }
    const account = await this.adoptSession(fresh, metadata, parseTokenPair(result), issued, { expectedAccount: input.expectedAccount, signal });
    return { kind: "signedIn", account };
  }

  /** Send the authenticator or recovery code. A wrong code keeps the challenge; an expired one ends it. */
  async passwordSignInCode(handle: PasswordChallenge, code: string, signal?: AbortSignal): Promise<AccountIdentity> {
    const pending = this.passwordChallenges.get(handle);
    const typed = code.trim();
    if (!pending) throw new ConnectionError("api_error", { status: 401, serverCode: "challenge_expired" });
    if (!typed || typed.length > 32) throw new ConnectionError("invalid_request");
    const issued = this.deps.clock().elapsedMs;
    let result: unknown;
    try {
      result = await this.postPassword(pending.profile, "/sessions/password/two-factor", { challenge: pending.challenge, code: typed, device: pending.device }, signal);
    } catch (error) {
      if (!(error instanceof ConnectionError && error.details.serverCode === "bad_code")) this.passwordChallenges.delete(handle);
      throw error;
    }
    this.passwordChallenges.delete(handle);
    return this.adoptSession(pending.profile, pending.metadata, parseTokenPair(result), issued, { expectedAccount: pending.expectedAccount, signal });
  }

  private async postPassword(profile: ServerProfile, path: string, body: Record<string, unknown>, signal?: AbortSignal) {
    // Like first-run setup, a password only travels over HTTPS, even in development builds.
    const url = requestAddress(profile.issuer, mobileApiPrefix + path, false);
    this.assertUsable(profile);
    this.assertScope(profile.issuer, url);
    const response = await exchangeHttp(this.deps.transport, {
      url: url.href,
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ clientId: MOBILE_CLIENT_ID, ...body }),
      timeoutMs: defaultTimeoutMs,
      maxResponseBytes: controlResponseLimit,
      signal,
    });
    if (!successful(response.status)) throw responseError(response);
    return json(response);
  }

  async deviceSetupStatus(profile: ServerProfile, signal: AbortSignal) {
    if (profile.descriptor.operations.spaceAdmin?.bootstrap === undefined) return "browser";
    const url = requestAddress(profile.issuer, "/api/setup", this.allowLoopbackHttp);
    this.assertUsable(profile);
    this.assertScope(profile.issuer, url);
    const result = await exchangeHttp(this.deps.transport, {
      url: url.href,
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs: defaultTimeoutMs,
      maxResponseBytes: controlResponseLimit,
      signal,
    });
    if (!successful(result.status)) throw responseError(result);
    const { needsSetup } = record(json(result));
    if (typeof needsSetup !== "boolean") throw new ConnectionError("malformed");
    if (!needsSetup) return "signIn";
    return profile.descriptor.operations.spaceAdmin?.bootstrap && url.protocol === "https:" ? "native" : "browser";
  }

  async completeDeviceSetup(profile: ServerProfile, attempt: DeviceSetupAttempt, password: string, replay: boolean, signal: AbortSignal) {
    const url = requestAddress(profile.issuer, "/api/setup", false);
    const owner = setupInput.safeParse({ ...attempt.owner, password });
    const device = mobileDeviceDetailsInput.safeParse(attempt.device);
    if (!owner.success || !device.success) throw new ConnectionError("invalid_request");
    const fresh = await this.probeProfile(profile, signal);
    if (fresh.descriptor.operations.spaceAdmin?.bootstrap === undefined) throw new ConnectionError("mobile_sign_in_unavailable");
    if (!replay) {
      const state = await this.deviceSetupStatus(fresh, signal);
      if (state === "signIn") throw new ConnectionError("api_error", { status: 409, serverCode: "already_setup" });
      if (state !== "native") throw new ConnectionError("mobile_sign_in_unavailable");
    }
    const metadata = await oauthMetadata(this.deps.transport, fresh, false, signal);
    this.assertUsable(fresh);
    this.assertScope(fresh.issuer, url);
    const issued = this.deps.clock().elapsedMs;
    const response = await exchangeHttp(this.deps.transport, {
      url: url.href,
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-nibloft-setup": "device",
        "idempotency-key": attempt.key,
        "x-nibloft-setup-proof": attempt.proof,
      },
      body: JSON.stringify({ ...owner.data, device: device.data }),
      timeoutMs: defaultTimeoutMs,
      maxResponseBytes: controlResponseLimit,
      signal,
    });
    if (!successful(response.status)) throw responseError(response);
    const result = json(response);
    const tokens = parseTokenPair(result);
    return this.adoptSession(fresh, metadata, tokens, issued, {
      setupOwner: { email: owner.data.email, user: record(result).user },
      signal,
    });
  }

  private async adoptSession(
    profile: ServerProfile,
    metadata: AuthorizationMetadata,
    tokens: TokenPair,
    issued: number,
    {
      expectedAccount,
      setupOwner,
      signal,
    }: {
      expectedAccount?: AccountIdentity;
      setupOwner?: { email: string; user: unknown };
      signal?: AbortSignal;
    },
  ): Promise<AccountIdentity> {
    const issuedSession = this.revocations.entry(profile, tokens.refreshToken, metadata.revokeUrl);
    let uncertainCommit = false;
    const deletionsBefore = this.deletionCount;
    try {
      const setupUser = record(setupOwner?.user);
      if (setupOwner && (!validUserId(setupUser.id) || setupUser.role !== "admin" || emailSchema.safeParse(setupUser.email).data !== setupOwner.email)) {
        throw new ConnectionError("identity_mismatch");
      }
      const current = await this.send(profile, `${mobileApiPrefix}/sessions/current`, "GET", tokens.accessToken, {
        maxResponseBytes: controlResponseLimit,
        signal,
      });
      if (!successful(current.status)) throw responseError(current);
      const { user, session } = record(json(current));
      const { id: userId, name, email } = record(user);
      const sessionId = record(session).id;
      if (!validUserId(userId) || typeof sessionId !== "string" || !sessionId) throw new ConnectionError("malformed");
      const identity = Object.freeze({ issuer: profile.issuer, instanceId: profile.instanceId, userId });
      const key = accountKey(identity);
      const displayName = boundedText(name, 120);
      if (
        (expectedAccount && accountKey(expectedAccount) !== key) ||
        (setupOwner && (userId !== setupUser.id || emailSchema.safeParse(email).data !== setupOwner.email || record(user).role !== "admin"))
      ) {
        await this.withLock(key, () => this.mutate(() => this.disproveDeletion(profile, identity, tokens, metadata, deletionsBefore))).catch(() => undefined);
        const displayEmail = boundedText(email, 254);
        throw new ConnectionError("identity_mismatch", {
          account: { ...(displayName && { name: displayName }), ...(displayEmail && { email: displayEmail }) },
        });
      }
      const previous = await this.withLock(key, () =>
        this.mutate(async () => {
          // The server has answered, so this holds even if the sign-in goes no further, and no rollback can undo it.
          await this.disproveDeletion(profile, identity, tokens, metadata, deletionsBefore);
          // Asked only now that the confirmation has ended: from here on storage refuses an erase, and one it already
          // allowed shows as unsettled.
          const deleted = this.deletionEntry(key);
          if (
            deleted?.deletionIntent === "confirmed" &&
            (deleted.status !== "signed_out" || !(await this.deletionSettled?.(identity).catch(() => false)))
          )
            throw new ConnectionError("locked");
          assertActive(signal);
          this.assertUsable(profile);
          const existing = await this.deps.vault.read(key);
          const authorizationId = this.deps.crypto.randomToken();
          const next = this.catalogWithStatus(identity, "active", displayName, undefined, true);
          // The atomic Keychain write commits the sign-in. A matching intent can be reconciled on launch.
          await this.deps.vault.saveCatalog({ ...this.catalog, pendingAuthorization: { id: authorizationId, identity, ...(displayName && { displayName }) } });
          try {
            this.assertUsable(profile);
            assertActive(signal);
            await this.deps.vault.write(key, {
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              tokenUrl: metadata.tokenUrl,
              revokeUrl: metadata.revokeUrl,
              authorizationId,
            });
          } catch (error) {
            const stored = await this.deps.vault.read(key).catch(() => undefined);
            if (stored?.authorizationId !== authorizationId) {
              uncertainCommit = stored === undefined;
              if (!uncertainCommit) await this.deps.vault.saveCatalog(this.catalog).catch(() => undefined);
              throw error;
            }
          }
          this.catalog = next;
          this.bump(key);
          this.unsettled.delete(key);
          this.accessExpiry.set(key, { token: tokens.accessToken, elapsed: issued + tokens.expiresIn * 1000 });
          this.accountStates.set(key, "online");
          if (this.profileStates.get(profileKey(profile)) === "offline") this.profileStates.set(profileKey(profile), "online");
          await this.deps.vault.saveCatalog(next).catch(() => undefined);
          this.publish();
          for (const listener of this.authorizationListeners) listener(identity);
          return existing;
        }),
      );
      if (previous && previous.refreshToken !== tokens.refreshToken) {
        await this.retireSession(profile, previous).catch(() => undefined);
      }
      return identity;
    } catch (error) {
      // A failed exchange can abandon a session. An unreadable commit may already be live locally.
      const retrySetup = setupOwner && error instanceof ConnectionError && (error.code === "cancelled" || error.code === "timeout");
      if (!uncertainCommit && !retrySetup) await this.revocations.retire(issuedSession);
      throw error;
    }
  }

  /**
   * The session endpoint just named this account, so an older answer that it was deleted no longer counts, for example
   * after the server was restored from a backup. The catalog drops it here, before anything of the sign-in is stored.
   * If the catalog can't be written, the Keychain keeps that until it can (`settleDeletion`).
   *
   * A deletion requested here stays journaled as `confirmed`, because its cleanup may still be running, and the sign-in
   * stays locked until that is done or has stopped at locked work (`deletionSettled`). Its confirmation and the discard
   * reviewed for it end at once, so neither ever allows removing work again.
   *
   * `deletionsBefore` is the count from before the session endpoint was asked. A deletion heard since is newer than its
   * answer, so it stands, and the sign-in goes no further.
   */
  private async disproveDeletion(
    profile: ServerProfile,
    identity: AccountIdentity,
    tokens: TokenPair,
    metadata: AuthorizationMetadata,
    deletionsBefore: number,
  ) {
    this.assertUsable(profile);
    const key = accountKey(identity);
    const entry = this.deletionEntry(key);
    const requestedHere = entry?.deletionIntent === "confirmed";
    if ((this.deletionsHeard.get(key) ?? 0) > deletionsBefore) throw new ConnectionError(requestedHere ? "locked" : "session_revoked");
    if (!entry) return;
    const kept = await this.deps.vault.read(key).catch(() => undefined);
    if (!requestedHere && !entry.deletedElsewhere && !kept?.deletion) return;
    this.catalog = this.catalogWithoutDeletion(key);
    // Also ends a check that is still waiting for its answer about the old session. A cleanup is not such a check.
    if (!requestedHere) this.bump(key);
    this.unsettled.delete(key);
    try {
      await this.deps.vault.saveCatalog(this.catalog);
    } catch {
      this.unsettled.set(key, { failures: 0, notBefore: 0 });
      const { accessToken, refreshToken } = tokens;
      const credentials = kept ?? { accessToken, refreshToken, tokenUrl: metadata.tokenUrl, revokeUrl: metadata.revokeUrl };
      await this.deps.vault
        .write(key, { ...credentials, deletion: "disproved" })
        .catch(() => kept && this.queueRevocationAndRemove(identity, key, kept))
        .catch(() => undefined);
    }
    this.publish();
  }

  /**
   * The server just confirmed that this account was deleted, which is newer than every request sent before. Saving an
   * earlier confirmation again is not, and neither is a report that isn't taken at its word yet.
   */
  private noteDeletion(key: string) {
    this.deletionsHeard.set(key, ++this.deletionCount);
  }

  private catalogWithoutDeletion(key: string): Catalog {
    const accounts = this.catalog.accounts.map((entry) =>
      accountKey(entry.identity) === key
        ? { ...entry, deletionDiscardReviewed: undefined, deletedElsewhere: undefined, deletionDisproved: true as const }
        : entry,
    );
    return { ...this.catalog, accounts };
  }

  private async retireSession(profile: Pick<AccountIdentity, "issuer" | "instanceId">, credentials: Credentials) {
    await this.revocations.retire(this.revocations.entry(profile, credentials.refreshToken, credentials.revokeUrl));
  }

  private async queueRevocationAndRemove(identity: AccountIdentity, key: string, credentials: Credentials) {
    const entry = this.revocations.entry(identity, credentials.refreshToken, credentials.revokeUrl);
    // The catalog already disables the credential. Leave it available for startup recovery until the queue is durable.
    if (!(await this.revocations.remember(entry))) throw new ConnectionError("storage");
    await this.deps.vault.remove(key);
  }

  /** Partition-bound JSON transport. Relative paths start at the account's issuer, including its prefix. */
  forAccount(identity: AccountIdentity) {
    const account = { ...identity };
    return {
      request: <T>(path: string, options?: RequestOptions) => this.request<T>(account, path, options),
      getSmallAsset: async (path: string, options?: SmallAssetOptions) => {
        const result = await this.request<AccountAsset>(account, path, options, { kind: "binary" });
        if (result.notModified || !result.data) throw new ConnectionError("malformed", { status: result.status });
        return result.data;
      },
      postSmallAsset: <T>(path: string, upload: AccountMultipart, options?: SmallAssetOptions) =>
        this.request<T>(account, path, { ...options, method: "POST" }, { kind: "multipart", upload }),
    };
  }

  /** Refresh discovery for a registered instance, even when a feature's routes are unavailable. */
  async checkServerProfile(identity: AccountIdentity): Promise<ServerProfile> {
    await this.initialize();
    this.assertRegistered(identity);
    return this.checkedProfile(identity);
  }

  /** Keep a multi-request operation on one authorization, through token rotations. */
  async pinAccount(identity: AccountIdentity) {
    await this.initialize();
    const account = { ...identity };
    const revision = this.revisions.get(accountKey(account)) ?? 0;
    return {
      request: <T>(path: string, options?: RequestOptions) => this.request<T>(account, path, options, undefined, revision),
      openSocket: (path: string, options: SocketOptions) => this.openSocket(account, path, options, revision),
      /** Whether requests still go out for the sign-in this was made for. */
      isCurrent: () => this.revisionIs(accountKey(account), revision),
      postFilePage: (idempotencyKey: string, fields: Record<string, string>, file: StagedUpload, signal: AbortSignal, check?: () => void) =>
        this.request<unknown>(
          account,
          "/api/file-pages",
          { method: "POST", idempotencyKey, timeoutMs: coverUploadTimeoutMs(file.size), signal, beforeSend: check },
          { kind: "filePage", upload: file, fields },
          revision,
        ),
      postCoverImage: (query: string, file: CoverUpload, signal?: AbortSignal, beforeSend?: RequestOptions["beforeSend"]) =>
        this.request<unknown>(
          account,
          mobileApiPrefix + "/covers/upload" + query,
          { method: "POST", timeoutMs: coverUploadTimeoutMs(file.size), singleAttempt: true, signal, beforeSend },
          { kind: "cover", upload: file },
          revision,
        ),
      postStagedImport: <T>(upload: StagedImport, options: Pick<RequestOptions, "signal" | "contentWrite" | "timeoutMs">) =>
        this.request<T>(
          account,
          "/api/import/files",
          { ...options, method: "POST" },
          {
            kind: "import",
            upload: {
              ...upload,
              dispatch: async () => {
                this.assertRevision(accountKey(account), revision);
                await upload.dispatch();
                this.assertRevision(accountKey(account), revision);
              },
            },
          },
          revision,
        ),
      requestPush: async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: string, signature?: string) => {
        if (
          !/^\/(?:registration(?:\/(?:prepare|commit))?|pending|resolve)$/.test(path) ||
          (signature !== undefined && (path !== "/registration/commit" || !/^[A-Za-z0-9_-]{86}$/.test(signature)))
        ) {
          throw new ConnectionError("invalid_request");
        }
        const result = await this.request<WireResponse>(
          account,
          // Asks for the kinds of version 2 and what belongs to them. A server from before them answers as it did.
          `${mobileApiPrefix}/push${path}${/^\/(?:registration|pending|resolve)$/.test(path) ? "?v=2" : ""}`,
          {
            method,
            pushWire: { body, signature },
            maxResponseBytes: 128 * 1024,
          },
          undefined,
          revision,
        );
        if (result.notModified || !result.data) throw new ConnectionError("malformed");
        return result.data;
      },
      /** Appends one slice of a kept file to a resumable upload stage. Resending the same slice is harmless. */
      sendUploadChunk: (query: string, upload: { path: string; offset: number; length: number }, signal?: AbortSignal, beforeSend?: RequestOptions["beforeSend"]) =>
        this.request<unknown>(
          account,
          `${mobileApiPrefix}/assets/uploads?${query}`,
          { method: "PATCH", timeoutMs: 120_000, signal, beforeSend },
          { kind: "chunk", upload },
          revision,
        ),
      /** A picture's smaller copy, or a part of a file, of a comment. */
      readCommentFile: (id: string, part: { width: number } | { start: number; end: number }, signal?: AbortSignal) => {
        const range = "start" in part ? part : undefined;
        if (
          !/^[A-Za-z0-9-]{1,64}$/.test(id) ||
          !Object.values(part).every((value) => Number.isSafeInteger(value) && value >= 0) ||
          (range && (range.end < range.start || range.end - range.start >= accountAssetLimit))
        )
          throw new ConnectionError("invalid_request");
        const path = `${mobileApiPrefix}/personal/comments/file?id=${encodeURIComponent(id)}` + ("width" in part ? `&w=${part.width}` : "");
        return this.request<AssetChunk>(
          account,
          path,
          { signal, timeoutMs: 60_000 },
          { kind: "binary", ...(range && { range: { ...range, etag: `"${id}"` } }) },
          revision,
        );
      },
      readAssetChunk: (
        assetId: string,
        incarnation: string,
        start: number,
        end: number,
        hash: string,
        signal?: AbortSignal,
        beforeSend?: RequestOptions["beforeSend"],
      ) => {
        if (
          !/^[A-Za-z0-9-]{1,64}$/.test(assetId) ||
          !/^[a-f0-9]{32}$/.test(incarnation) ||
          !/^[a-f0-9]{64}$/.test(hash) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end < start ||
          end - start >= accountAssetLimit
        )
          throw new ConnectionError("invalid_request");
        const path = `${mobileApiPrefix}/assets/download?id=${encodeURIComponent(assetId)}&incarnation=${incarnation}`;
        return this.request<AssetChunk>(
          account,
          path,
          { signal, beforeSend, timeoutMs: 60_000 },
          {
            kind: "binary",
            range: { start, end, etag: `"sha256-${hash}"` },
          },
          revision,
        );
      },
    };
  }

  /** Keep deletion and its journal on the same local authorization, including through token rotation. */
  async pinAccountDeletion(identity: AccountIdentity) {
    await this.initialize();
    const account = { ...identity };
    const key = accountKey(account);
    const revision = this.revisions.get(key) ?? 0;
    const mutate = <T>(work: (entry: NonNullable<ReturnType<ConnectionClient["deletionEntry"]>>) => Promise<T>) =>
      this.mutate(async () => {
        this.assertRevision(key, revision);
        const entry = this.deletionEntry(key);
        if (!entry) throw new ConnectionError("signed_out");
        return work(entry);
      });
    return {
      request: <T>(path: string, options?: RequestOptions) => this.request<T>(account, path, options, undefined, revision),
      intent: () => mutate(async (entry) => entry.deletionIntent),
      begin: (deletionProbeAfter: number) =>
        mutate(async (entry) => {
          if (entry.deletionIntent) throw new ConnectionError("locked");
          if (entry.status !== "active") throw new ConnectionError("signed_out");
          await this.saveDeletionEntry(key, { ...entry, deletionIntent: "pending", deletionProbeAfter });
        }),
      probeAfter: () =>
        mutate(async (entry) => {
          if (entry.deletionIntent !== "pending") throw new ConnectionError("cancelled");
          if (entry.deletionProbeAfter !== undefined) return entry.deletionProbeAfter;
          // An older catalog may have journaled the request without a deadline.
          const deletionProbeAfter = this.deps.clock().wallMs + 2 * defaultTimeoutMs;
          await this.saveDeletionEntry(key, { ...entry, deletionProbeAfter });
          return deletionProbeAfter;
        }),
      clear: () =>
        mutate((entry) => {
          if (entry.deletionIntent !== "pending") throw new ConnectionError("cancelled");
          return this.saveDeletionEntry(key, { ...entry, deletionIntent: undefined, deletionProbeAfter: undefined });
        }),
      end: (outcome: "confirmed" | "unconfirmed" | ConnectionError, receivedDeleteReply = false) =>
        mutate(async (entry) => {
          if (!entry.deletionIntent) throw new ConnectionError("locked");
          const confirmed = outcome === "confirmed";
          const discardReviewed = confirmed && (entry.deletionIntent === "confirmed" ? entry.deletionDiscardReviewed === true : receivedDeleteReply);
          if (confirmed) {
            const recoveryReason: DeletedAccountRecoveryReason = discardReviewed ? "account_deleted" : "account_deleted_recovered";
            // Record how the deletion was confirmed before retiring credentials or starting recovery.
            if (entry.deletionIntent !== "confirmed") {
              this.noteDeletion(key);
              await this.saveDeletionEntry(key, {
                ...entry,
                deletionIntent: "confirmed",
                deletionDiscardReviewed: discardReviewed ? true : undefined,
                deletionProbeAfter: undefined,
              });
            }
            if (entry.status !== "signed_out") await this.endAccountStatus(account, "signed_out", recoveryReason);
          } else {
            await this.endAccountStatus(account, "needs_sign_in", outcome instanceof ConnectionError ? terminalReason(outcome) : "session_revoked");
          }
          this.bump(key);
          this.setAccountState(key, confirmed ? "signed_out" : "needs_sign_in");
          // The Keychain may hold the only record that a sign-in disproved this deletion. The catalog takes it over first.
          const onlyDisproof =
            entry.deletionDisproved &&
            (await this.deps.vault.read(key))?.deletion === "disproved" &&
            !(await this.save(this.catalog).then(
              () => true,
              () => false,
            ));
          if (!onlyDisproof) await this.deps.vault.remove(key);
          return discardReviewed;
        }),
    };
  }

  /**
   * Whether the server confirmed that this whole account was permanently deleted, as `end("confirmed")` recorded it
   * for a deletion requested here or `invalidate` for any other, with no credential left that could still sign in, and
   * no later sign-in found the account again. It takes no lock, so storage can ask while it holds its own.
   */
  async confirmsAccountDeletion(identity: AccountIdentity): Promise<boolean> {
    await this.initialize();
    const key = accountKey(identity);
    const recorded = () => {
      const entry = this.deletionEntry(key);
      if (entry?.deletionDisproved) return false;
      if (entry?.deletedElsewhere) return entry.status !== "active";
      return entry?.deletionIntent === "confirmed" && entry.status === "signed_out";
    };
    if (!recorded()) return false;
    const credentials = await this.deps.vault.read(key);
    return (credentials === null || credentials.deletion === "confirmed") && recorded();
  }

  /**
   * Called after recovery has removed the partition and its own journal. Resolves with whether the account is gone from
   * this iPad: one that isn't deleted, for example because it signed in again since, stays.
   */
  async finishAccountDeletion(identity: AccountIdentity): Promise<boolean> {
    await this.initialize();
    const key = accountKey(identity);
    return this.mutate(async () => {
      const entry = this.deletionEntry(key);
      if (!entry) return true;
      if (entry.deletionIntent !== "confirmed" && !entry.deletedElsewhere) return false;
      const credentials = await this.deps.vault.read(key);
      if (credentials) {
        const proof = entry.deletionDisproved ? "disproved" : entry.deletedElsewhere ? "confirmed" : undefined;
        if (!proof || credentials.deletion !== proof) throw new ConnectionError("storage");
        // Until now only this credential held the answer. The catalog takes it over before the credential goes.
        await this.save(this.catalog);
        await this.deps.vault.remove(key);
      }
      this.unsettled.delete(key);
      await this.saveDeletionEntry(key);
      this.accountStates.delete(key);
      return true;
    });
  }

  private deletionEntry(key: string) {
    return this.catalog.accounts.find(({ identity }) => accountKey(identity) === key);
  }

  private async saveDeletionEntry(key: string, entry?: Catalog["accounts"][number]) {
    const accounts = this.catalog.accounts.flatMap((previous) => (accountKey(previous.identity) === key ? (entry ? [entry] : []) : [previous]));
    await this.save({ ...this.catalog, accounts });
    this.publish();
  }

  async checkAccount(identity: AccountIdentity): Promise<void> {
    await this.initialize();
    const key = accountKey(identity);
    const revision = this.revisions.get(key) ?? 0;
    this.assertRegistered(identity);
    const result = await this.request<unknown>(identity, currentSessionPath, {
      maxResponseBytes: controlResponseLimit,
    });
    if (result.notModified) return;
    const { id, name } = record(record(result.data).user);
    const displayName = boundedText(name, 120);
    if (id !== identity.userId || !displayName) return;
    await this.mutate(async () => {
      const entry = this.catalog.accounts.find((account) => accountKey(account.identity) === key);
      if (!this.revisionIs(key, revision) || entry?.status !== "active" || entry.displayName === displayName) return;
      await this.save(this.catalogWithStatus(identity, "active", displayName));
      this.publish();
    });
  }

  /** Delete only a verified current device. Local sign-out also works without a server response. */
  async endCurrentSession(identity: AccountIdentity, id?: string, signal?: AbortSignal): Promise<void> {
    await this.initialize();
    const key = accountKey(identity);
    const revision = this.revisions.get(key) ?? 0;
    const path = `${mobileApiPrefix}/sessions`;
    if (id !== undefined) {
      const current = await this.request<{ session: { id: string } }>(identity, path + "/current", { signal }, undefined, revision).catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === "cancelled") throw error;
      });
      if (current) {
        if (current.notModified || current.data?.session?.id !== id) throw new ConnectionError("cancelled");
        await this.request(identity, `${path}/${encodeURIComponent(id)}`, { method: "DELETE", signal }, undefined, revision).catch((error: unknown) => {
          if (error instanceof ConnectionError && error.code === "cancelled") throw error;
        });
      }
    }
    await this.signOut(identity, { revision, signal });
  }

  async signOut(identity: AccountIdentity, expected?: { revision: number; signal?: AbortSignal }): Promise<void> {
    await this.initialize();
    const key = accountKey(identity);
    const queued = await this.mutate(async () => {
      if (expected) {
        assertActive(expected.signal);
        this.assertRevision(key, expected.revision);
      }
      const entry = this.deletionEntry(key);
      if (!entry || entry.deletionIntent === "confirmed") return false;
      const credentials = await this.deps.vault.read(key);
      const recorded = await this.endAccountStatus(identity, "signed_out", "sign_out");
      // What the catalog could not record stays with the credential: the server's confirmation, or that it was disproved.
      const onlyProof = !recorded && (credentials?.deletion === "disproved" || (credentials?.deletion === "confirmed" && !entry.deletionDisproved));
      this.bump(key);
      if (!onlyProof) this.unsettled.delete(key);
      this.setAccountState(key, "signed_out");
      if (!credentials || onlyProof) return false;
      await this.queueRevocationAndRemove(identity, key, credentials);
      return true;
    });
    if (queued) await this.retryPendingRevocations().catch(() => undefined);
  }

  private async request<T>(
    identity: AccountIdentity,
    path: string,
    options: InternalRequestOptions = {},
    asset?: AssetOperation,
    pinnedRevision?: number,
  ): Promise<RequestResult<T>> {
    await this.initialize();
    assertActive(options.signal);
    this.assertScope(identity.issuer, requestAddress(identity.issuer, path, this.allowLoopbackHttp));
    const key = accountKey(identity);
    const revision = pinnedRevision ?? this.revisions.get(key) ?? 0;
    let credentials = await this.readActive(key, revision);
    if (this.accountStates.get(key) === "offline") this.setAccountState(key, "connecting");
    const method = options.method ?? "GET";
    let response: AssetResponse;
    try {
      const profile = await abortable(this.profileForRequest(identity), options.signal);
      let refreshed = false;
      const needsRefresh = this.needsRefresh(key, credentials);
      if (options.skipCredentialRefresh && (needsRefresh || this.refreshes.has(`${key}:${revision}`))) throw new ConnectionError("cancelled");
      if (needsRefresh) {
        credentials = await abortable(this.refresh(identity, profile, credentials, revision), options.signal);
        refreshed = true;
      }
      response = await this.sendWithRetry(profile, key, revision, path, method, credentials.accessToken, options, asset);
      if (response.status === 401 && options.skipCredentialRefresh) throw responseError(response);
      if (response.status === 401) this.revalidateInBackground(identity, true);
      if (
        !options.singleAttempt &&
        response.status === 401 &&
        responseError(response).code === "credential_rejected" &&
        !refreshed &&
        !this.recentRotation(credentials)
      ) {
        credentials = await abortable(this.refresh(identity, profile, credentials, revision), options.signal);
        response = await this.sendWithRetry(profile, key, revision, path, method, credentials.accessToken, options, asset);
      }
      if (response.status !== 304 && !successful(response.status) && (!options.pushWire || response.status === 401)) {
        const error = responseError(response);
        if (isTerminal(error)) {
          // Only the session endpoint is taken at its word about a deleted account. The same answer from another route
          // ends the access just as fast, and is checked there afterwards. A deletion requested here has its own check
          // (`AccountDeletion`).
          const deletion = !reportsDeletedAccount(error) ? undefined : path === currentSessionPath ? "confirmed" : "reported";
          await this.invalidate(identity, key, revision, credentials.accessToken, terminalReason(error), { deletion });
          if (deletion === "reported") void this.settleAccountDeletion(identity).catch(() => undefined);
        }
        if (error.code === "credential_rejected" && (refreshed || this.recentRotation(credentials))) {
          const rejections = (this.freshRejections.get(key) ?? 0) + 1;
          this.freshRejections.set(key, rejections);
          if (rejections >= 3) await this.invalidate(identity, key, revision, credentials.accessToken, "needs_sign_in", { revoke: true });
        }
        throw error;
      }
    } catch (error) {
      if (this.revisionIs(key, revision) && error instanceof ConnectionError) {
        if (isUnreachable(error) || error.code === "tls") this.setAccountState(key, "offline");
        else if (error.code === "upgrade_required") {
          this.setProfileState(identity, "upgrade_required");
          this.cachedProfiles.delete(profileKey(identity));
          this.revalidateInBackground(identity, true);
        } else if (!["server_identity_changed", "cancelled"].includes(error.code)) this.setAccountState(key, "online");
        else if (error.code === "cancelled" && this.accountStates.get(key) === "connecting") this.setAccountState(key, "offline");
      }
      throw error;
    }
    this.assertRevision(key, revision);
    this.freshRejections.delete(key);
    if (this.accountStates.get(key) === "connecting" || this.accountStates.get(key) === "offline") {
      void this.retryPendingRevocations().catch(() => undefined);
    }
    this.setAccountState(key, "online");
    if (options.pushWire) return { status: response.status, data: response as T, notModified: false };
    const etag = response.headers.etag;
    if (response.status === 304) return { status: 304, etag, notModified: true };
    const data =
      asset?.kind === "binary" ? (response.asset as T) : method === "HEAD" || response.status === 204 || !response.body ? undefined : (json(response) as T);
    options.observeResponseHeaders?.(response.headers);
    if (options.observeServerClock) options.observeServerClock(Date.parse(response.headers.date ?? ""), this.deps.clock());
    if (options.observeOfflineDeadline) {
      assertActive(options.signal);
      this.assertRevision(key, revision);
      const current = this.accessExpiry.get(key);
      if (current && current.token !== credentials.accessToken) throw new ConnectionError("cancelled");
      options.observeOfflineDeadline({
        mode: response.headers["nibloft-offline-authorization"],
        serverTime: response.headers["nibloft-server-time"],
        authorizedUntil: response.headers["nibloft-offline-authorized-until"],
      });
    }
    return { status: response.status, etag, data, notModified: false };
  }

  /**
   * Settles whether the server deleted an ended account, with the credential `invalidate` kept for that, and then
   * removes the credential. Until it is settled the account stays ended and nothing counts as deleted. Resolves with
   * how long to wait before another try, or with nothing once nothing is left to settle.
   */
  settleAccountDeletion(identity: AccountIdentity): Promise<number | undefined> {
    const key = accountKey(identity);
    const running = this.settlements.get(key);
    if (running) return running;
    const operation = this.initialize()
      .then(() => this.settleDeletion(identity, key))
      .finally(() => this.settlements.delete(key));
    this.settlements.set(key, operation);
    return operation;
  }

  private async settleDeletion(identity: AccountIdentity, key: string) {
    const open = this.unsettled.get(key);
    if (!open) return undefined;
    const wait = open.notBefore - this.deps.clock().elapsedMs;
    if (wait > 0) return wait;
    const revision = this.revisions.get(key) ?? 0;
    try {
      const credentials = await this.deps.vault.read(key);
      const disproved = this.deletionEntry(key)?.deletionDisproved === true;
      const deleted =
        !disproved &&
        (credentials?.deletion === "confirmed" ||
          (!!credentials?.deletion && (await this.sessionSaysDeleted(identity, key, revision, credentials.accessToken))));
      await this.mutate(async () => {
        this.assertRevision(key, revision);
        const entry = this.deletionEntry(key);
        const current = await this.deps.vault.read(key);
        if (current?.accessToken !== credentials?.accessToken) throw new ConnectionError("cancelled");
        if (disproved) await this.save(this.catalog);
        if (current && entry && deleted) await this.recordDeletion(identity, key, entry.status, current);
        else if (current) await this.queueRevocationAndRemove(identity, key, current);
        this.unsettled.delete(key);
        this.publish();
      });
      if (!deleted) void this.retryPendingRevocations().catch(() => undefined);
      return undefined;
    } catch (error) {
      // A new sign-in, a sign-out or the end of recovery settled it in the meantime.
      if (this.unsettled.get(key) !== open) return undefined;
      const retryAfter = (error instanceof ConnectionError && error.details.retryAfterMs) || 0;
      open.notBefore = this.deps.clock().elapsedMs + retryAfter;
      return Math.max(retryAfter, Math.min(longestSettleDelay, settleDelay * 2 ** open.failures++));
    }
  }

  /**
   * Asks the session endpoint, with the ended access token only. It never refreshes. An answer that says nothing about
   * this session either way is thrown, so that it can be asked again.
   */
  private async sessionSaysDeleted(identity: AccountIdentity, key: string, revision: number, access: string) {
    const profile = await this.profileForRequest(identity);
    const response = await this.sendWithRetry(profile, key, revision, currentSessionPath, "GET", access, { maxResponseBytes: controlResponseLimit });
    if (successful(response.status)) {
      if (record(record(json(response)).user).id !== identity.userId) throw new ConnectionError("malformed");
      return false;
    }
    const error = responseError(response);
    if (!isTerminal(error) && error.code !== "credential_rejected") throw error;
    return reportsDeletedAccount(error);
  }

  /** The credential goes only once the catalog holds the confirmation. Until then the confirmation stays with it. */
  private async recordDeletion(identity: AccountIdentity, key: string, status: Catalog["accounts"][number]["status"], credentials: Credentials) {
    if (credentials.deletion !== "confirmed") {
      this.noteDeletion(key);
      await this.deps.vault.write(key, { ...credentials, deletion: "confirmed" }).catch(() => undefined);
    }
    const next = this.catalogWithStatus(identity, status, undefined, undefined, false, true);
    try {
      await this.save(next);
    } catch (error) {
      this.catalog = next;
      this.publish();
      throw error;
    }
    await this.deps.vault.remove(key);
  }

  private async sendWithRetry(
    profile: ServerProfile,
    key: string,
    revision: number,
    path: string,
    method: string,
    access: string,
    options: InternalRequestOptions,
    asset?: AssetOperation,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        this.assertRevision(key, revision);
        const response = await this.send(profile, path, method, access, options, () => this.assertRevision(key, revision), asset);
        this.assertRevision(key, revision);
        if (response.status >= 500) this.revalidateInBackground(profile, true);
        if (!options.pushWire && (response.status === 429 || response.status >= 500)) throw responseError(response);
        return response;
      } catch (error) {
        if (
          options.retryRead === false ||
          options.singleAttempt ||
          !(error instanceof ConnectionError) ||
          !canRetry(error) ||
          !["GET", "HEAD", "OPTIONS"].includes(method) ||
          attempt >= 2
        ) {
          throw error;
        }
        const wait = this.retryDelay(error, attempt);
        if (wait > 5_000) throw error;
        assertActive(options.signal);
        await abortable(this.delay(wait), options.signal);
      }
    }
  }

  private async send(
    profile: ServerProfile,
    path: string,
    method: string,
    accessToken: string,
    options: InternalRequestOptions,
    assertRevision?: () => void,
    asset?: AssetOperation,
  ): Promise<AssetResponse> {
    this.assertUsable(profile);
    const url = requestAddress(profile.issuer, path, this.allowLoopbackHttp);
    this.assertScope(profile.issuer, url);
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${accessToken}` };
    if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
    if (options.ifNoneMatch !== undefined) headers["if-none-match"] = options.ifNoneMatch;
    const push = path.startsWith(mobileApiPrefix + "/push/") ? options.pushWire : undefined;
    if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
    if (options.generation !== undefined) headers["x-nibloft-generation"] = options.generation;
    if (options.surfaceAccount) {
      headers["x-nibloft-account-id"] = options.surfaceAccount.accountId;
      if (options.surfaceAccount.incarnation !== undefined) headers["x-nibloft-sync-incarnation"] = options.surfaceAccount.incarnation;
    }
    if (options.contentWrite) {
      headers["x-nibloft-generation"] = options.contentWrite.generation;
      headers["idempotency-key"] = options.contentWrite.id;
    }
    if (options.body !== undefined || push?.body !== undefined) headers["content-type"] = "application/json";
    if (push?.signature !== undefined) headers["nibloft-push-signature"] = push.signature;
    const request = {
      url: url.href,
      method,
      headers,
      body: push?.body ?? JSON.stringify(options.body),
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      signal: options.signal,
    };
    assertActive(options.signal);
    const guard = options.beforeSend?.();
    const dispatch = guard && (await abortable(guard, options.signal));
    const start = () => {
      assertRevision?.();
      options.beforeSend?.checkAtDispatch?.();
      if (asset) {
        if (!this.deps.assetTransport) throw new ConnectionError("invalid_request");
        if (asset.kind === "binary") {
          headers.accept = "*/*";
          if (asset.range) {
            const { start, end, etag } = asset.range;
            headers.range = `bytes=${start}-${end}`;
            headers["if-range"] = etag;
            headers["accept-encoding"] = "identity";
          }
        }
        return exchangeAsset(this.deps.assetTransport, { ...request, asset });
      }
      return exchangeHttp(this.deps.transport, request);
    };
    return typeof dispatch === "function" ? dispatch(start) : start();
  }

  private refresh(identity: AccountIdentity, profile: ServerProfile, rejected: Credentials, revision: number) {
    const key = accountKey(identity);
    const flight = `${key}:${revision}`;
    const running = this.refreshes.get(flight);
    if (running) return running;
    const operation = this.withLock(key, async () => {
      const current = await this.readActive(key, revision);
      if (current.accessToken !== rejected.accessToken || (!current.pendingRefresh && this.recentRotation(current))) return current;
      const fresh = await this.profileForRequest(profile);
      return this.rotate(identity, fresh, key, revision, rejected);
    }).finally(() => this.refreshes.delete(flight));
    this.refreshes.set(flight, operation);
    return operation;
  }

  private async rotate(identity: AccountIdentity, profile: ServerProfile, key: string, revision: number, rejected: Credentials): Promise<Credentials> {
    const { credentials, staged } = await this.mutate(async () => {
      const current = await this.readActive(key, revision);
      if (current.accessToken !== rejected.accessToken || current.pendingRefresh) return { credentials: current, staged: false };
      const pendingRefresh: RefreshAttempt = { requestId: this.deps.crypto.randomToken(), started: this.deps.clock() };
      const credentials = { ...current, pendingRefresh };
      await this.deps.vault.write(key, credentials);
      return { credentials, staged: true };
    });
    let pending = credentials.pendingRefresh;
    if (!pending) return credentials;
    let definitelyUnspent = staged;
    const journal = (pendingRefresh: RefreshAttempt) =>
      this.mutate(async () => {
        this.assertRevision(key, revision);
        await this.deps.vault.write(key, { ...credentials, pendingRefresh });
      });
    for (let attempt = 0; ; attempt++) {
      if (pending.retry) {
        const wait = refreshWait(pending.retry, this.deps.clock());
        if (wait > 0) throw new ConnectionError("throttled", { retryAfterMs: wait });
        if (pending.retry.definitelyUnspent) {
          // A first-attempt 429 comes from the rate limiter, before the server can rotate the token.
          definitelyUnspent = true;
          pending = { requestId: pending.requestId, started: this.deps.clock() };
          await journal(pending);
        }
      }
      const remaining = recoveryRemaining(pending.started, this.deps.clock());
      try {
        this.assertRevision(key, revision);
        this.assertUsable(profile);
        if (remaining <= 0) throw new ConnectionError("needs_sign_in");
        this.assertScope(profile.issuer, pinnedUrl(profile.issuer, credentials.tokenUrl, this.allowLoopbackHttp));
        const issued = this.deps.clock().elapsedMs;
        const tokens = await exchangeTokens(
          this.deps.transport,
          credentials.tokenUrl,
          {
            grant_type: "refresh_token",
            refresh_token: credentials.refreshToken,
            refresh_request_id: pending.requestId,
          },
          Math.min(defaultTimeoutMs, remaining),
        );
        const requestId = pending.requestId;
        const successor = {
          ...credentials,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          pendingRefresh: undefined,
          rotatedAt: this.deps.clock(),
        };
        return await this.mutate(async () => {
          this.assertRevision(key, revision);
          this.assertRegistered(profile);
          const stored = await this.readActive(key, revision);
          if (stored.pendingRefresh?.requestId !== requestId || stored.refreshToken !== credentials.refreshToken) throw new ConnectionError("cancelled");
          await this.deps.vault.write(key, successor);
          this.accessExpiry.set(key, { token: successor.accessToken, elapsed: issued + tokens.expiresIn * 1000 });
          this.bearerRevisions.set(key, this.bearerRevision(identity) + 1);
          for (const listener of this.bearerListeners) listener(identity);
          return successor;
        });
      } catch (error) {
        if (!(error instanceof ConnectionError)) throw error;
        if (isTerminal(error)) {
          // The token endpoint answers for this exact refresh token, so its own word is enough.
          await this.invalidate(identity, key, revision, credentials.accessToken, terminalReason(error), {
            deletion: reportsDeletedAccount(error) ? "confirmed" : undefined,
          });
        }
        const wait = this.retryDelay(error, attempt);
        const definitelyRejected = definitelyUnspent && (error.details.rejectedBeforeGrant === true || error.details.delivery === "unsent");
        definitelyUnspent = false;
        if (error.details.retryAfterMs !== undefined || definitelyRejected) {
          pending = { ...pending, retry: { received: this.deps.clock(), delayMs: wait, definitelyUnspent: definitelyRejected } };
          await journal(pending);
        }
        if (!canRetry(error) || attempt >= 2 || wait > 5_000 || (!definitelyRejected && wait >= recoveryRemaining(pending.started, this.deps.clock())))
          throw error;
        await this.delay(wait);
      }
    }
  }

  /**
   * Opens a socket on the issuer's origin, never anywhere else, for the session that `revision` pins. A new token is
   * asked for as for a request; the server's refusals come in frames, which the caller reads.
   */
  private async openSocket(identity: AccountIdentity, path: string, options: SocketOptions, revision: number): Promise<Socket> {
    const transport = this.deps.socketTransport;
    if (!transport) throw new ConnectionError("invalid_request");
    assertActive(options.signal);
    const url = requestAddress(identity.issuer, path, this.allowLoopbackHttp);
    this.assertScope(identity.issuer, url);
    const key = accountKey(identity);
    let credentials = await this.readActive(key, revision);
    const profile = await abortable(this.profileForRequest(identity), options.signal);
    if (this.needsRefresh(key, credentials) || (credentials.accessToken === options.rejected && !this.recentRotation(credentials)))
      credentials = await abortable(this.refresh(identity, profile, credentials, revision), options.signal);
    const hello = await options.hello(credentials.accessToken);
    assertActive(options.signal);
    this.assertRevision(key, revision);
    this.assertUsable(profile);
    const open = this.sockets.get(key) ?? new Set();
    this.sockets.set(key, open);
    const socket = transport(url.href.replace(/^http/, "ws"), {
      open: () => socket.send(hello),
      message: options.message,
      closed: (event) => {
        open.delete(end);
        options.closed(event);
      },
    });
    const end = () => {
      open.delete(end);
      socket.close();
      options.closed({ code: 0, reason: "signed_out" });
    };
    open.add(end);
    return {
      send: socket.send,
      close: () => {
        open.delete(end);
        socket.close();
      },
    };
  }

  private needsRefresh(key: string, credentials: Credentials) {
    const expiry = this.accessExpiry.get(key);
    return (
      !!credentials.pendingRefresh ||
      (!this.recentRotation(credentials) && expiry?.token === credentials.accessToken && expiry.elapsed <= this.deps.clock().elapsedMs)
    );
  }

  private recentRotation(credentials: Credentials) {
    return credentials.rotatedAt !== undefined && recoveryRemaining(credentials.rotatedAt, this.deps.clock()) > recoveryWindowMs - rotationCooldown;
  }

  private cacheProfile(profile: ServerProfile) {
    this.cachedProfiles.set(profileKey(profile), { profile, checkedAt: this.deps.clock().elapsedMs });
  }

  private profileForRequest(identity: Pick<AccountIdentity, "issuer" | "instanceId">) {
    this.assertRegistered(identity);
    const cached = this.cachedProfiles.get(profileKey(identity));
    const elapsed = this.deps.clock().elapsedMs;
    if (cached && elapsed - cached.checkedAt < profileLifetime) {
      if (elapsed - cached.checkedAt >= profileRevalidateAfter) this.revalidateInBackground(identity);
      return Promise.resolve(cached.profile);
    }
    return this.checkedProfile(identity);
  }

  private revalidateInBackground(identity: Pick<AccountIdentity, "issuer" | "instanceId">, fromError = false) {
    const key = profileKey(identity);
    const now = this.deps.clock().elapsedMs;
    if (this.checks.has(key) || (this.probeAfter.get(key) ?? 0) > now) return;
    if (fromError) this.probeAfter.set(key, now + 5_000);
    void this.checkedProfile(identity).catch(() => undefined);
  }

  private async probeProfile(identity: Pick<AccountIdentity, "issuer" | "instanceId">, signal?: AbortSignal) {
    const saved = this.assertRegistered(identity);
    const profile = await this.discovery.probe(saved.issuer, signal);
    this.assertRegistered(identity);
    if (profile.instanceId !== saved.instanceId) throw this.changed(profile);
    requireMobileSignIn(profile);
    return profile;
  }

  private checkedProfile(identity: Pick<AccountIdentity, "issuer" | "instanceId">): Promise<ServerProfile> {
    const key = profileKey(identity);
    const running = this.checks.get(key);
    if (running) return running;
    const operation = this.probeProfile(identity)
      .then(async (profile) => {
        const effectiveProfile = await this.mutate(async () => {
          const saved = this.assertRegistered(identity);
          const plugins = profile.plugins ?? saved.plugins;
          if (JSON.stringify(saved.plugins) !== JSON.stringify(plugins)) {
            await this.save({
              ...this.catalog,
              profiles: this.catalog.profiles.map((entry) => (entry.profile === saved ? { ...entry, profile: { ...saved, plugins } } : entry)),
            }).catch(() => undefined);
          }
          return plugins === undefined ? profile : { ...profile, plugins };
        });
        this.cacheProfile(effectiveProfile);
        this.setProfileState(identity, "online");
        return effectiveProfile;
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError) {
          this.probeAfter.set(key, this.deps.clock().elapsedMs + Math.max(5_000, error.details.retryAfterMs ?? 0));
          if (error.code === "server_identity_changed" || error.code === "redirect_confirmation" || error.code === "issuer_mismatch") {
            this.cachedProfiles.delete(key);
            this.setProfileState(identity, "server_identity_changed");
          } else if (error.code === "upgrade_required") {
            this.cachedProfiles.delete(key);
            this.setProfileState(identity, "upgrade_required");
          } else if (isUnreachable(error) || error.code === "tls") this.setProfileState(identity, "offline");
        }
        throw error;
      })
      .finally(() => this.checks.delete(key));
    this.checks.set(key, operation);
    return operation;
  }

  private assertRegistered(identity: Pick<AccountIdentity, "issuer" | "instanceId">) {
    const entry = this.catalog.profiles.find(({ profile }) => profileKey(profile) === profileKey(identity));
    if (!entry || entry.retired) throw new ConnectionError("server_identity_changed");
    return entry.profile;
  }

  private assertUsable(profile: Pick<ServerProfile, "issuer" | "instanceId">) {
    this.assertRegistered(profile);
    const state = this.profileStates.get(profileKey(profile));
    if (state === "upgrade_required" || state === "server_identity_changed") throw new ConnectionError(state);
  }

  private assertScope(issuer: string, url: URL) {
    if (
      !containsUrl(issuer, url) ||
      this.catalog.profiles.some(({ profile, retired }) => !retired && profile.issuer.length > issuer.length && containsUrl(profile.issuer, url))
    )
      throw new ConnectionError("outside_issuer");
  }

  private changed(profile: ServerProfile) {
    return new ConnectionError("server_identity_changed", { target: profile.issuer, instanceId: profile.instanceId });
  }

  private async readActive(key: string, revision: number) {
    this.assertRevision(key, revision);
    const entry = this.catalog.accounts.find(({ identity }) => accountKey(identity) === key);
    if (!entry || entry.status === "signed_out") throw new ConnectionError("signed_out");
    if (entry.status === "needs_sign_in") throw new ConnectionError("needs_sign_in");
    const credentials = await this.deps.vault.read(key);
    this.assertRevision(key, revision);
    if (!credentials || credentials.deletion) throw new ConnectionError("needs_sign_in");
    return credentials;
  }

  private async invalidate(
    identity: AccountIdentity,
    key: string,
    revision: number,
    rejectedAccess: string,
    reason: AccountRecoveryReason,
    { revoke = false, deletion }: { revoke?: boolean; deletion?: Credentials["deletion"] } = {},
  ) {
    await this.mutate(async () => {
      if (!this.revisionIs(key, revision) || this.deletionEntry(key)?.deletionIntent) return;
      const credentials = await this.deps.vault.read(key);
      if (credentials?.accessToken !== rejectedAccess) return;
      if (deletion === "confirmed") this.noteDeletion(key);
      // Bar the credential first. The Keychain can still take this when the catalog can't be written.
      const kept =
        deletion !== undefined &&
        (await this.deps.vault.write(key, { ...credentials, deletion }).then(
          () => true,
          () => false,
        ));
      const recorded = await this.endAccountStatus(identity, "needs_sign_in", reason, deletion === "confirmed");
      this.bump(key);
      if (kept && !(deletion === "confirmed" && recorded)) this.unsettled.set(key, { failures: 0, notBefore: 0 });
      this.setAccountState(key, "needs_sign_in");
      // A credential that could not be barred goes, even with the question open: a restart must not bring it back to use.
      if (this.unsettled.has(key)) return;
      if (revoke) await this.queueRevocationAndRemove(identity, key, credentials);
      else await this.deps.vault.remove(key);
    }).catch(() => undefined);
  }

  private bump(key: string) {
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.accessExpiry.delete(key);
    this.bearerRevisions.set(key, (this.bearerRevisions.get(key) ?? 0) + 1);
    this.freshRejections.delete(key);
    for (const end of [...(this.sockets.get(key) ?? [])]) end();
  }

  private revisionIs(key: string, revision: number) {
    return (this.revisions.get(key) ?? 0) === revision;
  }
  private assertRevision(key: string, revision: number) {
    if (!this.revisionIs(key, revision)) throw new ConnectionError("cancelled");
  }

  private retryDelay(error: ConnectionError, attempt: number) {
    return Math.max(error.details.retryAfterMs ?? 0, 200 * 2 ** attempt * (0.5 + this.jitter()));
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async save(catalog: Catalog) {
    await this.deps.vault.saveCatalog(catalog);
    this.catalog = catalog;
  }

  async acknowledgeAccountRecovery(identity: AccountIdentity, reason: AccountRecoveryReason) {
    await this.initialize();
    await this.mutate(async () => {
      const key = accountKey(identity);
      const accounts = this.catalog.accounts.map((entry) =>
        accountKey(entry.identity) === key && entry.recoveryPending === reason ? { ...entry, recoveryPending: undefined } : entry,
      );
      await this.save({ ...this.catalog, accounts });
      this.publish();
    });
  }

  /** Resolves with whether the stored catalog has the account's end, and the server's deletion with it. */
  private async endAccountStatus(identity: AccountIdentity, status: "signed_out" | "needs_sign_in", reason: AccountRecoveryReason, deletedElsewhere = false) {
    // Store the server's answer first, with the recovery it still needs, so a crash in between keeps both. The app
    // carries on from the save below.
    let recorded =
      deletedElsewhere &&
      (await this.deps.vault.saveCatalog(this.catalogWithStatus(identity, status, undefined, reason, false, true)).then(
        () => true,
        () => false,
      ));
    let pending: AccountRecoveryReason | undefined;
    try {
      await this.beforeAccountEnds?.(identity, reason);
    } catch {
      pending = reason;
    }
    const next = this.catalogWithStatus(identity, status, undefined, pending, false, deletedElsewhere);
    try {
      await this.save(next);
      recorded = true;
    } catch (error) {
      // Consumers without replica recovery retain connection's original sign-out contract.
      if (status === "signed_out" && !this.beforeAccountEnds) throw error;
      // Retire the credential even when the catalog volume cannot accept a write.
      this.catalog = next;
    }
    return recorded;
  }

  private catalogWithStatus(
    identity: AccountIdentity,
    status: Catalog["accounts"][number]["status"],
    name?: string,
    recoveryPending?: AccountRecoveryReason,
    replacedAuthorization = false,
    deletedElsewhere = false,
  ): Catalog {
    const key = accountKey(identity);
    const accounts = [...this.catalog.accounts];
    const index = accounts.findIndex((entry) => accountKey(entry.identity) === key);
    const displayName = name ?? accounts[index]?.displayName;
    const previousIntent = accounts[index]?.deletionIntent;
    // A sign-in after a deletion requested here is let through only once that deletion's recovery has settled. Starting
    // it again would bring back the discard that was reviewed for the deletion.
    const recovery = recoveryPending ?? (replacedAuthorization && previousIntent === "confirmed" ? undefined : accounts[index]?.recoveryPending);
    const deletionIntent =
      status === "active" && !replacedAuthorization ? previousIntent : status === "signed_out" && previousIntent === "confirmed" ? previousIntent : undefined;
    const deletionProbeAfter = deletionIntent === "pending" ? accounts[index]?.deletionProbeAfter : undefined;
    const deletionDiscardReviewed = deletionIntent === "confirmed" ? accounts[index]?.deletionDiscardReviewed : undefined;
    // A new sign-in proves that the account exists, for example after the server was restored from a backup.
    const deleted = status !== "active" && (deletedElsewhere || accounts[index]?.deletedElsewhere === true);
    // A confirmed deletion can still be listed as active, when the app stopped before its cleanup signed the account out.
    const disproved = (status !== "active" || deletionIntent === "confirmed") && !deleted && accounts[index]?.deletionDisproved === true;
    const entry = {
      identity,
      status,
      ...(deletionIntent && { deletionIntent }),
      ...(deletionProbeAfter !== undefined && { deletionProbeAfter }),
      ...(deletionDiscardReviewed && { deletionDiscardReviewed }),
      ...(deleted && { deletedElsewhere: true as const }),
      ...(disproved && { deletionDisproved: true as const }),
      ...(displayName && { displayName }),
      ...(recovery && { recoveryPending: recovery }),
    };
    if (index < 0) accounts.push(entry);
    else accounts[index] = entry;
    return { ...this.catalog, accounts };
  }

  private setAccountState(key: string, state: ConnectionState) {
    this.accountStates.set(key, state);
    this.publish();
  }

  private setProfileState(profile: Pick<ServerProfile, "issuer" | "instanceId">, state: ConnectionState) {
    this.profileStates.set(profileKey(profile), state);
    this.publish();
  }

  private publish() {
    const profiles = this.catalog.profiles.map(({ profile, retired }) => ({
      profile: this.cachedProfiles.get(profileKey(profile))?.profile ?? profile,
      sharedInstanceId: this.catalog.profiles.some((other) => other.profile.issuer !== profile.issuer && other.profile.instanceId === profile.instanceId),
      state: retired ? ("server_identity_changed" as const) : (this.profileStates.get(profileKey(profile)) ?? ("signed_out" as const)),
    }));
    const accountProfileStates = new Map(profiles.map(({ profile, state }) => [profileKey(profile), state]));
    const accounts = this.catalog.accounts.map((entry) => {
      const { identity, status, displayName, recoveryPending, deletionIntent, deletionProbeAfter, deletedElsewhere, deletionDisproved } = entry;
      const profile = accountProfileStates.get(profileKey(identity));
      const state =
        status === "signed_out"
          ? "signed_out"
          : profile === "server_identity_changed" || profile === "upgrade_required"
            ? profile
            : (this.accountStates.get(accountKey(identity)) ?? "needs_sign_in");
      return {
        identity,
        state,
        ...(deletionIntent && { deletionIntent }),
        ...(deletionProbeAfter !== undefined && { deletionProbeAfter }),
        ...(deletedElsewhere && { deletedElsewhere }),
        ...(deletionDisproved && { deletionDisproved }),
        ...(this.unsettled.has(accountKey(identity)) && { deletionUnsettled: true as const }),
        ...(displayName && { displayName }),
        ...(recoveryPending && { recoveryPending }),
      };
    });
    this.snapshot = { ready: true, profiles, accounts };
    for (const listener of this.listeners) listener();
  }
}
