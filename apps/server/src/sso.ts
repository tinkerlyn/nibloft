import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import {
  ssoSettingsInput,
  t,
  type SsoInfo,
  type SsoSettings,
  type SsoSettingsInput,
} from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { sessions, ssoSettings } from "./db/schema.js";
import { HttpError } from "./http.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";
import { hashToken, newToken } from "./auth/tokens.js";
import { capSsoDevices } from "./mobile/sessions/store.js";

const ROW = "default";
const OIDC_CLOCK_TOLERANCE_SECONDS = 60;
/** Where the provider sends people back. */
export const SSO_CALLBACK = "/api/auth/sso/callback";
export const SCIM_PATH = "/api/scim/v2";

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** Who signed in, as the provider says. */
export interface SsoIdentity {
  subject: string;
  email: string | null;
  /** Null when the provider omits the verification claim. */
  emailVerified: boolean | null;
  name: string | null;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Single sign-on with an OpenID Connect provider, and the SCIM token, as administrators set them. */
export function createSso(opts: { db: Db; appSecret: string; appUrl: string; deviceSessionsChanged?: (ids: Iterable<string>) => void }) {
  const { db } = opts;
  const key = secretKey(opts.appSecret, "nibloft-sso");
  const row = () =>
    db.select().from(ssoSettings).where(eq(ssoSettings.id, ROW)).get();
  const config = (): SsoSettingsInput | null => {
    const r = row();
    return r ? ssoSettingsInput.parse(r.config) : null;
  };
  const redirectUri = () => `${opts.appUrl}${SSO_CALLBACK}`;

  function get(): SsoSettings | null {
    const r = row();
    if (!r) return null;
    const { clientSecret: _, ...c } = ssoSettingsInput.parse(r.config);
    return {
      ...c,
      deviceSessionHours: c.deviceSessionHours ?? null,
      hasSecret: !!r.secret,
      redirectUri: redirectUri(),
      scim: { url: `${opts.appUrl}${SCIM_PATH}`, enabled: !!r.scimTokenHash },
    };
  }

  function save(input: SsoSettingsInput): SsoSettings {
    const old = row();
    const oldConfig = old ? ssoSettingsInput.parse(old.config) : null;
    // A secret is kept only for the same application at the same provider.
    const issuer = input.issuer.replace(/\/+$/, "");
    const sameApp =
      oldConfig?.issuer === issuer &&
      oldConfig.clientId === input.clientId;
    const secret = input.clientSecret
      ? encryptSecret(key, input.clientSecret)
      : sameApp
        ? (old?.secret ?? null)
        : null;
    if (!secret)
      throw new HttpError(400, "invalid_input", t("sso.secretRequired"));
    if (input.signup === "domains" && !input.domains.length)
      throw new HttpError(400, "invalid_input", t("sso.domainsRequired"));
    const { clientSecret: _, ...stored } = input;
    const values = {
      config: { ...stored, issuer, deviceSessionHours: input.deviceSessionHours === undefined && sameApp ? oldConfig?.deviceSessionHours : input.deviceSessionHours },
      secret,
      updatedAt: new Date(),
    };
    const capped = db.transaction((tx) => {
      const ended = oldConfig && !sameApp ? capSsoDevices(tx, null) : [];
      // Changing the provider or the OIDC application requires fresh approval.
      if (oldConfig && !sameApp) {
        tx.update(sessions).set({ authSource: "stale-sso" }).where(eq(sessions.authSource, oldConfig.issuer)).run();
      }
      tx.insert(ssoSettings)
        .values({ id: ROW, ...values })
        .onConflictDoUpdate({ target: ssoSettings.id, set: values })
        .run();
      return [...ended, ...capSsoDevices(tx, { issuer, hours: values.config.deviceSessionHours ?? input.sessionHours })];
    }, { behavior: "immediate" });
    if (capped.length) opts.deviceSessionsChanged?.(capped.map(({ id }) => id));
    discovery = null;
    return get()!;
  }

  function remove() {
    const capped = db.transaction((tx) => {
      const old = config();
      tx.delete(ssoSettings).where(eq(ssoSettings.id, ROW)).run();
      if (old) tx.update(sessions).set({ authSource: "stale-sso" }).where(eq(sessions.authSource, old.issuer)).run();
      return capSsoDevices(tx, null);
    }, { behavior: "immediate" });
    if (capped.length) opts.deviceSessionsChanged?.(capped.map(({ id }) => id));
    discovery = null;
  }

  /** For the sign-in page; null when SSO is off. */
  function info(): SsoInfo | null {
    const c = config();
    return c ? { label: c.label, passwordLogin: c.passwordLogin } : null;
  }

  // The provider's endpoints, read once from its discovery document.
  let discovery: {
    issuer: string;
    doc: Discovery;
    jwks: ReturnType<typeof createRemoteJWKSet>;
    at: number;
  } | null = null;
  async function discover(issuer: string) {
    if (
      discovery &&
      discovery.issuer === issuer &&
      Date.now() - discovery.at < 24 * 3600_000
    )
      return discovery;
    let doc: Discovery;
    try {
      const res = await fetch(`${issuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      doc = (await res.json()) as Discovery;
    } catch (err) {
      throw new HttpError(
        502,
        "sso_unreachable",
        t("sso.unreachable", { reason: (err as Error).message }),
      );
    }
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri)
      throw new HttpError(
        502,
        "sso_unreachable",
        t("sso.unreachable", { reason: "discovery" }),
      );
    discovery = {
      issuer,
      doc,
      jwks: createRemoteJWKSet(new URL(doc.jwks_uri)),
      at: Date.now(),
    };
    return discovery;
  }

  /** Where to send the browser, and what to remember until it comes back. */
  async function begin(fresh = false): Promise<{
    url: string;
    state: string;
    nonce: string;
    verifier: string;
  }> {
    const c = config();
    if (!c) throw new HttpError(404, "sso_off", t("sso.off"));
    const { doc } = await discover(c.issuer);
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: c.clientId,
      redirect_uri: redirectUri(),
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    }).toString();
    if (fresh) url.searchParams.set("max_age", "0");
    return { url: url.toString(), state, nonce, verifier };
  }

  /** Trades the code for the ID token, checks it, and says who signed in. */
  async function finish(
    code: string,
    nonce: string,
    verifier: string,
    freshSince?: number,
  ): Promise<SsoIdentity> {
    const c = config();
    const r = row();
    if (!c || !r) throw new HttpError(404, "sso_off", t("sso.off"));
    const secret = r.secret ? decryptSecret(key, r.secret) : null;
    if (!secret)
      throw new HttpError(400, "sso_secret", t("sso.secretUnreadable"));
    const { doc, jwks } = await discover(c.issuer);
    const res = await fetch(doc.token_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(),
        client_id: c.clientId,
        client_secret: secret,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as {
      id_token?: string;
      error?: string;
      error_description?: string;
    } | null;
    if (!res.ok || !body?.id_token)
      throw new Error(
        body?.error_description ?? body?.error ?? `HTTP ${res.status}`,
      );
    const { payload } = await jwtVerify(body.id_token, jwks, {
      issuer: doc.issuer,
      audience: c.clientId,
      clockTolerance: OIDC_CLOCK_TOLERANCE_SECONDS,
    });
    if (payload.nonce !== nonce) throw new Error("nonce");
    const authTime = payload.auth_time;
    if (freshSince !== undefined && (
      typeof authTime !== "number" || !Number.isInteger(authTime) || authTime < Math.floor(freshSince / 1000) - OIDC_CLOCK_TOLERANCE_SECONDS ||
      authTime > Math.floor(Date.now() / 1000) + OIDC_CLOCK_TOLERANCE_SECONDS
    )) throw new Error("auth_time");
    return identity(payload, c.issuer);
  }

  // SCIM: one token, shown once to administrators.
  function newScimToken(): string {
    if (!row()) throw new HttpError(404, "sso_off", t("sso.off"));
    const token = `scim_${newToken()}`;
    db.update(ssoSettings)
      .set({ scimTokenHash: hashToken(token) })
      .where(eq(ssoSettings.id, ROW))
      .run();
    return token;
  }
  function removeScimToken() {
    db.update(ssoSettings)
      .set({ scimTokenHash: null })
      .where(eq(ssoSettings.id, ROW))
      .run();
  }
  function scimTokenValid(token: string): boolean {
    const hash = row()?.scimTokenHash;
    return !!hash && hash === hashToken(token);
  }

  return {
    get,
    save,
    remove,
    config,
    info,
    begin,
    finish,
    newScimToken,
    removeScimToken,
    scimTokenValid,
  };
}

export type Sso = ReturnType<typeof createSso>;

/** Microsoft puts the address in "email" only when the mailbox has one; "preferred_username" is the sign-in name. */
function identity(p: JWTPayload, issuer: string): SsoIdentity {
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const address = (v: unknown) => {
    const value = str(v);
    return value && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? value.toLowerCase() : null;
  };
  const claimedEmail = address(p.email);
  const email = claimedEmail ?? address(p.preferred_username) ?? address(p.upn);
  const entra = new URL(issuer).hostname === "login.microsoftonline.com";
  const verified = p.email_verified === undefined && entra ? p.xms_edov : p.email_verified;
  return {
    subject: String(p.sub),
    email,
    // A verification claim about "email" cannot vouch for a fallback sign-in name.
    emailVerified: verified === undefined ? null : !!claimedEmail && verified === true,
    name: str(p.name),
  };
}
