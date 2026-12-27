import { createHash, randomBytes, randomUUID } from "node:crypto";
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
export const SSO_LINK_STATE_PREFIX = "link.";
export const SSO_MAILBOX_STATE_PREFIX = "mailbox.";
export const SCIM_PATH = "/api/scim/v2";

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** Who signed in, as the provider says. */
export interface SsoIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  /** Null when the provider omits the verification claim. */
  emailVerified: boolean | null;
  name: string | null;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Single sign-on with an OpenID Connect provider, and the SCIM token, as administrators set them. */
export function createSso(opts: {
  db: Db;
  appSecret: string;
  appUrl: string;
  strictLinking?: boolean;
  deviceSessionsChanged?: (ids: Iterable<string>) => void;
}) {
  const { db } = opts;
  const key = secretKey(opts.appSecret, "nibloft-sso");
  const row = () =>
    db.select().from(ssoSettings).where(eq(ssoSettings.id, ROW)).get();
  type SettingsRow = NonNullable<ReturnType<typeof row>>;
  const settings = (r: SettingsRow) => {
    const c = ssoSettingsInput.parse(r.config);
    if (opts.strictLinking) c.linkByEmail = false;
    return c;
  };
  const loginRevision = (r: SettingsRow) => {
    const { loginRevision: revision } = r.config as { loginRevision?: string };
    return `${opts.strictLinking ? "strict" : "standard"}:${revision ?? "legacy"}`;
  };
  const config = (): SsoSettingsInput | null => {
    const r = row();
    return r ? settings(r) : null;
  };
  function callbackConfig(revision: string): SsoSettingsInput | null {
    const r = row();
    return r && loginRevision(r) === revision ? settings(r) : null;
  }
  function linkProvider() {
    const r = row();
    if (!r) return null;
    const { issuer, label } = settings(r);
    return { issuer, label, revision: loginRevision(r) };
  }
  const redirectUri = () => `${opts.appUrl}${SSO_CALLBACK}`;

  function get(): SsoSettings | null {
    const r = row();
    if (!r) return null;
    const { clientSecret: _, ...c } = settings(r);
    return {
      ...c,
      deviceSessionHours: c.deviceSessionHours ?? null,
      hasSecret: !!r.secret,
      redirectUri: redirectUri(),
      scim: { url: `${opts.appUrl}${SCIM_PATH}`, enabled: !!r.scimTokenHash },
    };
  }

  function save(input: SsoSettingsInput): SsoSettings {
    const issuer = input.issuer.replace(/\/+$/, "");
    if (isEntra(issuer) && !entraTenant(issuer))
      throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    if (input.signup === "domains" && !input.domains.length)
      throw new HttpError(400, "invalid_input", t("sso.domainsRequired"));
    const { clientSecret: _, ...stored } = input;
    const capped = db.transaction((tx) => {
      const old = row();
      const oldConfig = old ? settings(old) : null;
      // A secret is kept only for the same application at the same provider.
      const sameApp = oldConfig?.issuer === issuer && oldConfig.clientId === input.clientId;
      const secret = input.clientSecret ? encryptSecret(key, input.clientSecret) : sameApp ? old?.secret : null;
      if (!secret) throw new HttpError(400, "invalid_input", t("sso.secretRequired"));
      const values = {
        config: {
          ...stored,
          issuer,
          loginRevision: randomUUID(),
          deviceSessionHours: input.deviceSessionHours === undefined && sameApp ? oldConfig.deviceSessionHours : input.deviceSessionHours,
        },
        secret,
        updatedAt: new Date(),
      };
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
    revision: string;
    doc: Discovery;
    jwks: ReturnType<typeof createRemoteJWKSet>;
    at: number;
  } | null = null;
  async function discover(issuer: string, revision: string) {
    if (
      discovery &&
      discovery.revision === revision &&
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
    // Keep the advertised issuer for token verification. A provider may advertise its trailing slash, or Entra's lowercase tenant.
    const tenantId = isEntra(issuer) ? entraTenant(issuer) : null;
    const issuerMatches = doc?.issuer === issuer || doc?.issuer === `${issuer}/` || (tenantId && doc?.issuer === entraIssuer(tenantId));
    if (!issuerMatches || !doc?.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri)
      throw new HttpError(
        502,
        "sso_unreachable",
        t("sso.unreachable", { reason: "discovery" }),
      );
    discovery = {
      revision,
      doc,
      jwks: createRemoteJWKSet(new URL(doc.jwks_uri)),
      at: Date.now(),
    };
    return discovery;
  }

  /** Where to send the browser, and what to remember until it comes back. */
  async function begin(fresh = false, boundRevision?: string, statePrefix = boundRevision === undefined ? "" : SSO_LINK_STATE_PREFIX): Promise<{
    url: string;
    state: string;
    nonce: string;
    verifier: string;
    revision: string;
  }> {
    const r = row();
    if (!r) throw new HttpError(404, "sso_off", t("sso.off"));
    const c = settings(r);
    const revision = loginRevision(r);
    if (boundRevision !== undefined && boundRevision !== revision) throw new HttpError(409, "sso_changed", t("sso.errorExpired"));
    const { doc } = await discover(c.issuer, revision);
    if (!callbackConfig(revision)) throw new HttpError(409, "sso_changed", t("sso.errorExpired"));
    const state = statePrefix + b64url(randomBytes(24));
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
    return { url: url.toString(), state, nonce, verifier, revision };
  }

  /** Trades the code for the ID token, checks it, and says who signed in. */
  async function finish(
    code: string,
    { nonce, verifier, revision, freshSince }: { nonce: string; verifier: string; revision: string; freshSince?: number },
    freshTolerance = OIDC_CLOCK_TOLERANCE_SECONDS,
  ): Promise<SsoIdentity> {
    const r = row();
    if (!r || loginRevision(r) !== revision) throw new Error("SSO settings changed");
    const c = settings(r);
    const secret = r.secret ? decryptSecret(key, r.secret) : null;
    if (!secret)
      throw new HttpError(400, "sso_secret", t("sso.secretUnreadable"));
    const { doc, jwks } = await discover(c.issuer, revision);
    if (!callbackConfig(revision)) throw new Error("SSO settings changed");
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
      requiredClaims: ["sub", "iat", "exp"],
      clockTolerance: OIDC_CLOCK_TOLERANCE_SECONDS,
    });
    if (payload.nonce !== nonce) throw new Error("nonce");
    if ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== c.clientId) {
      throw new Error("azp");
    }
    const authTime = payload.auth_time;
    if (freshSince !== undefined && (
      typeof authTime !== "number" || !Number.isInteger(authTime) || authTime < Math.floor(freshSince / 1000) - freshTolerance ||
      authTime > Math.floor(Date.now() / 1000) + freshTolerance
    )) throw new Error("auth_time");
    return identity(payload, doc.issuer);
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
    callbackConfig,
    linkProvider,
    newScimToken,
    removeScimToken,
    scimTokenValid,
  };
}

export type Sso = ReturnType<typeof createSso>;

export const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const isEntra = (issuer: string) => new URL(issuer).hostname === "login.microsoftonline.com";
export const entraIssuer = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/v2.0`;

export function entraTenant(issuer: string) {
  const tenantId = new URL(issuer).pathname.split("/")[1];
  return tenantId && guid.test(tenantId) && issuer === entraIssuer(tenantId) ? tenantId.toLowerCase() : null;
}

/** Microsoft puts the address in "email" only when the mailbox has one; "preferred_username" is the sign-in name. */
function identity(p: JWTPayload, issuer: string): SsoIdentity {
  if (typeof p.sub !== "string" || !p.sub.trim() || p.sub.length > 255) throw new Error("sub");
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const address = (v: unknown) => {
    const value = str(v);
    return value && /^[^@\s]+@(?=[^@\s]+$)[^@\s]+\.[^@\s]/.test(value) ? value.toLowerCase() : null;
  };
  const claimedEmail = address(p.email);
  const email = claimedEmail ?? address(p.preferred_username) ?? address(p.upn);
  const entra = isEntra(issuer);
  let subject = p.sub;
  if (entra) {
    const tenantId = entraTenant(issuer);
    if (!tenantId || typeof p.tid !== "string" || p.tid.toLowerCase() !== tenantId || typeof p.oid !== "string" || !guid.test(p.oid)) {
      throw new Error("Entra tenant or object ID");
    }
    issuer = entraIssuer(tenantId);
    subject = p.oid.toLowerCase();
  }
  const verified = p.email_verified === undefined && entra ? p.xms_edov : p.email_verified;
  return {
    issuer,
    subject,
    email,
    // A verification claim about "email" cannot vouch for a fallback sign-in name.
    emailVerified: verified === undefined ? null : !!claimedEmail && verified === true,
    name: str(p.name),
  };
}
