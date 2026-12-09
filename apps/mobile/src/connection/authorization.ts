import { type AuthorizationMetadata, requireMobileSignIn } from "./discovery";
import { ConnectionError } from "./errors";
import {
  DEFAULT_REDIRECT_URI,
  MOBILE_CLIENT_ID,
  type AccountIdentity,
  type AuthorizationOptions,
  type PendingAuthorization,
  type ServerProfile,
} from "./types";

export type ConnectionCrypto = {
  randomToken(): string;
  pkceChallenge(verifier: string): Promise<string>;
};

const oauthLifetime = 15 * 60_000;

export function boundedText(value: unknown, limit: number) {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim();
  if (!cleaned) return undefined;
  let result = "";
  for (const scalar of cleaned) {
    if (result.length + scalar.length > limit) break;
    result += scalar;
  }
  return result.trimEnd() || undefined;
}

type PendingFlow = {
  profile: ServerProfile;
  metadata: AuthorizationMetadata;
  redirectUri: string;
  verifier: string;
  state: string;
  started: number;
  expectedAccount?: AccountIdentity;
};

export class Authorization {
  private readonly pending = new WeakMap<PendingAuthorization, PendingFlow>();

  constructor(
    private readonly crypto: ConnectionCrypto,
    private readonly elapsedMs: () => number,
  ) {}

  async begin(profile: ServerProfile, metadata: AuthorizationMetadata, options: AuthorizationOptions = {}) {
    const client = requireMobileSignIn(profile);
    const redirectUri = options.redirectUri ?? DEFAULT_REDIRECT_URI;
    if (!client.redirectUris.includes(redirectUri)) throw new ConnectionError("callback_mismatch");
    const verifier = this.crypto.randomToken();
    const state = this.crypto.randomToken();
    const handle = Object.freeze({}) as PendingAuthorization;
    const authorize = new URL(metadata.authorizeUrl);
    const appVersion = boundedText(options.appVersion, 40);
    const params = {
      client_id: MOBILE_CLIENT_ID,
      response_type: "code",
      redirect_uri: redirectUri,
      code_challenge_method: "S256",
      code_challenge: await this.crypto.pkceChallenge(verifier),
      state,
      device_name: boundedText(options.deviceName, 80) ?? "iPad",
      platform: "iPadOS",
      ...(appVersion ? { app_version: appVersion } : {}),
    };
    for (const [key, value] of Object.entries(params)) authorize.searchParams.set(key, value);
    this.pending.set(handle, { profile, metadata, redirectUri, verifier, state, started: this.elapsedMs(), expectedAccount: options.expectedAccount });
    return { authorizeUrl: authorize.href, handle };
  }

  consume(handle: PendingAuthorization, callbackUrl: string | null) {
    const flow = this.pending.get(handle);
    this.pending.delete(handle);
    if (!flow || this.elapsedMs() - flow.started >= oauthLifetime) throw new ConnectionError("replayed_callback");
    if (callbackUrl === null) throw new ConnectionError("cancelled");

    const queryStart = callbackUrl.indexOf("?");
    if (queryStart < 0 || callbackUrl.slice(0, queryStart) !== flow.redirectUri || callbackUrl.includes("#")) {
      throw new ConnectionError("callback_mismatch");
    }
    const query = new URLSearchParams(callbackUrl.slice(queryStart + 1));
    const exactlyOne = (key: string) => {
      const values = query.getAll(key);
      return values.length === 1 ? values[0] : undefined;
    };
    if (exactlyOne("state") !== flow.state) throw new ConnectionError("state_mismatch");
    if (exactlyOne("iss") !== flow.profile.descriptor.issuer) throw new ConnectionError("issuer_mismatch");
    if (exactlyOne("error") === "access_denied" && !query.has("code")) throw new ConnectionError("cancelled", { reason: "access_denied" });
    const code = exactlyOne("code");
    if (!code || code.length > 200 || query.has("error")) throw new ConnectionError("authorization_failed");
    return { ...flow, code };
  }
}
