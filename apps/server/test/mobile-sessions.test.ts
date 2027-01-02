import { admittedAccountAdmin, sensitiveAccountAdmin } from "./account-admin-inventory.js";
import { admittedContent } from "./content-admin-inventory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { purgeOldAuditEvents } from "../src/audit.js";
import { featureCompatibility } from "../src/mobile/parity/features/inventory.js";
import { createSession, purgeExpiredSessions } from "../src/auth/sessions.js";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { hashToken, newToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { CODE_MS, RECOVERY_MS } from "../src/mobile/sessions/grants.js";
import { ABSOLUTE_MS, ACCESS_SECONDS, deviceRevocationRecorded, DEVICE_TOMBSTONE_RETENTION_MS, IDLE_MS } from "../src/mobile/sessions/store.js";
import { sharingPublicRoutes } from "../src/mobile/parity/sharing/inventory.js";
import { s256 } from "../src/oauth.js";
import { getPageRole, getWorkspaceRole } from "../src/permissions.js";
import { ADMIN, Client, inviteUser, makeApp, offerSpaceFeatures, setupAdmin } from "./helpers.js";
import { pushInventory } from "./mobile-push-inventory.js";
import { newSurfaceRoutes } from "./fixtures/mobile-surfaces.js";
import { approval, approveDevice, bearer, exchangeDevice, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";
import { startFakeOidc } from "./oidc-fake.js";
import { spaceAdminInventory } from "./mobile-space-admin-inventory.js";
import { admittedSharing } from "./mobile-sharing-inventory.js";

const registeredRoutes = vi.hoisted(() => [] as { method: string; url: string }[]);
vi.mock("fastify", async (importOriginal) => {
  const original = await importOriginal<typeof import("fastify")>();
  return {
    ...original,
    default: (options: Parameters<typeof original.default>[0]) => {
      const instance = original.default(options);
      instance.addHook("onRoute", (route) => {
        for (const method of [route.method].flat()) registeredRoutes.push({ method, url: route.url });
      });
      return instance;
    },
  };
});

const PRIVATE_REDIRECT = "nibloft://oauth/callback";
const MEMBER = { name: "Alice", email: "alice@example.com", password: "alice-password" };
const consent = (redirect: string) => `/api/oauth/clients/${MOBILE_CLIENT_ID}?redirect_uri=${encodeURIComponent(redirect)}`;

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  registeredRoutes.length = 0;
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
});

const authorize = (browser = admin, data: Partial<typeof approval> = {}) => approveDevice(browser, data);
const exchange = (code: string | null, extra: Record<string, unknown> = {}) => exchangeDevice(anon, code, extra);
const signIn = (browser = admin, data: Partial<typeof approval> = {}) => signInDevice(anon, browser, data);

function refresh(refreshToken: string, requestId: string = newToken(), extra: Record<string, unknown> = {}) {
  const data = { grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token: refreshToken, refresh_request_id: requestId, ...extra };
  return anon.post("/api/oauth/token", data);
}

function mobile(access: string, url = PATH + "/current", method = "GET") {
  return anon.request(method, url, undefined, bearer(access));
}

async function assertRevoked(token: TokenPair, reason?: "account_deleted") {
  const access = await mobile(token.access_token);
  const grant = await refresh(token.refresh_token);
  expect(access.statusCode).toBe(401);
  expect(access.json()).toMatchObject({ error: "session_revoked" });
  expect(grant.json()).toMatchObject({ error: "invalid_grant", error_reason: "session_revoked" });
  expect(access.json().reason).toBe(reason);
  expect(grant.json().reason).toBe(reason);
}

function auditReasons() {
  const rows = app.db.$client
    .prepare<[], { reason: string }>(
      "SELECT json_extract(details, '$.reason') AS reason FROM audit_events WHERE action IN ('account.device_session_revoked', 'account.device_refresh_reused') ORDER BY id",
    )
    .all();
  return rows.map(({ reason }) => reason);
}

describe("first-party approval and exchange", () => {
  it("uses the same issuer as discovery and OAuth metadata on success and denial", async () => {
    const discovery = (await anon.get("/api/mobile/discovery")).json();
    const metadata = (await anon.get("/.well-known/oauth-authorization-server")).json();
    expect(discovery.oauthClient).toEqual({ clientId: MOBILE_CLIENT_ID, redirectUris: [REDIRECT] });
    expect(discovery.operations.sessions).toEqual({ signIn: true, refresh: true, revoke: true, password: true });
    const callback = await authorize();
    expect(callback.protocol).toBe("https:");
    expect(callback.searchParams.get("state")).toBe(approval.state);
    expect(callback.searchParams.get("iss")).toBe(discovery.issuer);
    expect(discovery.issuer).toBe(metadata.issuer);
    const denied = await authorize(admin, { decision: "deny" });
    expect(Object.fromEntries(denied.searchParams)).toEqual({ state: approval.state, iss: metadata.issuer, error: "access_denied" });
    expect((await admin.get(PATH)).json().sessions).toEqual([]);
  });

  it("refuses the built-in custom scheme by default in consent and approval", async () => {
    const unknown = "https://other.example/callback";
    const read = await admin.get(consent(PRIVATE_REDIRECT));
    const approve = await admin.post(PATH + "/authorize", { ...approval, redirectUri: PRIVATE_REDIRECT });
    expect(read.statusCode).toBe(404);
    expect(read.json()).toEqual((await admin.get(consent(unknown))).json());
    expect(approve.statusCode).toBe(404);
    expect(approve.json()).toEqual((await admin.post(PATH + "/authorize", { ...approval, redirectUri: unknown })).json());
    expect(approve.headers.location).toBeUndefined();
    expect((await admin.get(consent(REDIRECT))).json()).toEqual({ name: "Nibloft for iPad", redirectHost: "nibloft.com" });
    await signIn();
  });

  it("advertises and accepts both built-in callbacks when the custom scheme is enabled", async () => {
    const enabled = await makeApp(undefined, { MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "true" });
    try {
      const browser = await setupAdmin(enabled);
      const device = new Client(enabled);
      expect((await device.get("/api/mobile/discovery")).json().oauthClient).toEqual({
        clientId: MOBILE_CLIENT_ID,
        redirectUris: [REDIRECT, PRIVATE_REDIRECT],
      });
      expect((await browser.get(consent(REDIRECT))).json()).toEqual({ name: "Nibloft for iPad", redirectHost: "nibloft.com" });
      expect((await browser.get(consent(PRIVATE_REDIRECT))).json()).toEqual({
        name: "Nibloft for iPad",
        redirectHost: "oauth",
        unverifiedRedirectUri: PRIVATE_REDIRECT,
      });
      await signInDevice(device, browser);
      await signInDevice(device, browser, { redirectUri: PRIVATE_REDIRECT });
    } finally {
      await enabled.close();
      enabled.db.$client.close();
    }
  });

  it("advertises sign-in as unavailable when the only configured callback is disabled", async () => {
    const disabled = await makeApp(undefined, { MOBILE_OAUTH_REDIRECT_URIS: PRIVATE_REDIRECT, MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "false" });
    try {
      const discovery = (await disabled.inject("/api/mobile/discovery")).json();
      expect(discovery).not.toHaveProperty("oauthClient");
      expect(discovery.operations.sessions).toEqual({ signIn: false, refresh: true, revoke: true });
    } finally {
      await disabled.close();
      disabled.db.$client.close();
    }
  });

  it.each([
    "https://evil.example/callback",
    REDIRECT + "/",
    REDIRECT + "-other",
    REDIRECT + "?error=access_denied",
    REDIRECT + "#fragment",
    "https://NIBLOFT.com/ipad/callback",
    "https://nibloft.com:443/ipad/callback",
    "https://nibloft.com/ipad/%63allback",
    PRIVATE_REDIRECT.replace("nibloft", "NIBLOFT"),
  ])("rejects unregistered callback %s without redirecting", async (redirectUri) => {
    const response = await admin.post(PATH + "/authorize", { ...approval, redirectUri });
    expect(response.statusCode, response.body).toBe(404);
    expect(response.headers.location).toBeUndefined();
    expect(response.json()).not.toHaveProperty("redirectUrl");
  });

  it("rejects a wrong client, missing state, plain challenges, invalid challenges, and overlong or control-containing device names", async () => {
    for (const extra of [
      { clientId: "another-app" },
      { state: undefined },
      { state: "" },
      { codeChallengeMethod: "plain" },
      { codeChallenge: "short" },
      { deviceName: "x".repeat(81) },
      { deviceName: "iPad\u202eabc" },
    ]) {
      const response = await admin.post(PATH + "/authorize", { ...approval, ...extra });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json()).not.toHaveProperty("redirectUrl");
    }
    expect((await admin.post(PATH + "/authorize", approval, { origin: "https://evil.example" })).json()).toMatchObject({ error: "bad_origin" });
    const form = await admin.request("POST", PATH + "/authorize", new URLSearchParams(approval).toString(), {
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
    });
    expect(form.statusCode).toBe(415);
    expect((await anon.post(PATH + "/authorize", approval)).statusCode).toBe(401);
  });

  it("matches the approved redirect and PKCE verifier before consuming a code, and revokes an exchanged code's family on reuse", async () => {
    const code = (await authorize()).searchParams.get("code");
    expect((await exchange(code, { client_id: "another-app" })).statusCode).toBe(401);
    expect((await exchange(code, { client_secret: "public-client-cannot-use-one" })).json()).toMatchObject({ error: "invalid_request" });
    expect((await exchange(code, { code_verifier: undefined })).json()).toMatchObject({ error: "invalid_request" });
    expect((await exchange(code, { code_verifier: "short" })).json()).toMatchObject({ error: "invalid_request" });
    expect((await exchange(code, { code_verifier: "a".repeat(42) + "+" })).json()).toMatchObject({ error: "invalid_request" });
    expect((await exchange(code, { code_verifier: "x".repeat(43) })).json()).toMatchObject({ error: "invalid_grant", error_reason: "invalid_code" });
    expect((await exchange(code, { redirect_uri: PRIVATE_REDIRECT })).json()).toMatchObject({ error: "invalid_grant", error_reason: "invalid_code" });
    const result = await exchange(code);
    expect(result.statusCode, result.body).toBe(200);
    const tokens: TokenPair = result.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: ACCESS_SECONDS });
    expect((await exchange(code, { code_verifier: "x".repeat(43) })).json().error_reason).toBe("invalid_code");
    expect((await mobile(tokens.access_token)).statusCode).toBe(200);
    expect((await exchange(code)).json()).toMatchObject({ error: "invalid_grant", error_reason: "code_reused" });
    await assertRevoked(tokens);
    expect(auditReasons()).toEqual(["code_reused"]);
    const stored = JSON.stringify(app.db.$client.prepare("SELECT * FROM mobile_authorization_codes").all());
    expect(stored).not.toContain(code);
    expect(JSON.stringify(app.db.$client.prepare("SELECT * FROM mobile_device_sessions").all())).not.toContain(tokens.access_token);
    expect(JSON.stringify(app.db.$client.prepare("SELECT * FROM mobile_refresh_tokens").all())).not.toContain(tokens.refresh_token);
  });

  it("rejects expired codes and unused codes from a browser session that ended", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const expired = (await authorize()).searchParams.get("code");
    now += CODE_MS;
    expect((await exchange(expired)).json().error_reason).toBe("invalid_code");
    const ended = (await authorize()).searchParams.get("code");
    await admin.post("/api/auth/logout");
    expect((await exchange(ended)).json().error_reason).toBe("session_revoked");
  });

  it("reserves callback destinations and the client ID from dynamic registration", async () => {
    for (const uri of [REDIRECT, REDIRECT + "?scope=read", "HTTPS://NIBLOFT.COM:443/ipad/%63allback", PRIVATE_REDIRECT]) {
      const response = await anon.post("/api/oauth/register", { redirect_uris: [uri] });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error).toBe("invalid_redirect_uri");
    }
    const options = { client_id: MOBILE_CLIENT_ID, redirect_uris: ["https://agent.example/callback"] };
    expect((await anon.post("/api/oauth/register", options)).json().error).toBe("invalid_client_metadata");
    const dynamic = await anon.post("/api/oauth/register", { redirect_uris: options.redirect_uris, client_name: "Third-party agent" });
    expect(dynamic.statusCode, dynamic.body).toBe(201);
    expect(dynamic.json().client_id).not.toBe(MOBILE_CLIENT_ID);
    expect(
      (
        await admin.post("/api/oauth/authorize", {
          clientId: MOBILE_CLIENT_ID,
          redirectUri: REDIRECT,
          codeChallenge: s256(VERIFIER),
          workspaceIds: [await admin.personalWorkspace()],
          readOnly: false,
        })
      ).statusCode,
    ).toBe(404);
    app.db.$client
      .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
      .run(MOBILE_CLIENT_ID, "Other app", JSON.stringify(options.redirect_uris), Date.now() - 3 * IDLE_MS);
    expect((await admin.get(`/api/oauth/clients/${MOBILE_CLIENT_ID}?redirect_uri=${encodeURIComponent(options.redirect_uris[0]!)}`)).statusCode).toBe(404);
    await anon.post("/api/oauth/register", { redirect_uris: options.redirect_uris });
    expect((await admin.get(`/api/oauth/clients/${MOBILE_CLIENT_ID}?redirect_uri=${encodeURIComponent(REDIRECT)}`)).json().name).toBe("Nibloft for iPad");
    expect((await signIn()).access_token).toMatch(/^nm_at_/);
  });

  it("reserves equivalent callback destinations and first-party display names from dynamic clients", async () => {
    for (const redirect of [
      REDIRECT + "/",
      REDIRECT.replace("nibloft.com", "nibloft.com."),
      REDIRECT.replace("/ipad/", "/ipad//"),
      REDIRECT + ";x",
      REDIRECT.toUpperCase(),
      REDIRECT.replace("nibloft.com", "nibloft.com:443"),
      REDIRECT.replace("https://", "https://agent@"),
      REDIRECT.replace("/callback", "/%63allback"),
      REDIRECT.replace("/callback", "/%2563allback"),
      REDIRECT.replace("/callback", "%2Fcallback"),
      REDIRECT.replace("/ipad", "/ipad;x"),
      REDIRECT + "/child",
      REDIRECT + "%2fchild",
      REDIRECT.replace("/callback", "/%63allback//child"),
    ]) {
      const res = await anon.post("/api/oauth/register", { redirect_uris: [redirect] });
      expect(res.json(), redirect).toMatchObject({ error: "invalid_redirect_uri" });
      expect(res.statusCode).toBe(400);
    }
    for (const client_name of ["Nibloft for iPad", " NIBLOFT-for-iPad ", "Ｎｉｂｌｏｆｔ for iPad", "Nibloft for iPad (official)", "Nibloft iPad"]) {
      expect((await anon.post("/api/oauth/register", { client_name, redirect_uris: ["https://agent.example/callback"] })).json()).toMatchObject({
        error: "invalid_client_metadata",
      });
    }
    expect((await anon.post("/api/oauth/register", { redirect_uris: [REDIRECT + "-sibling"] })).statusCode).toBe(201);
  });

  it("refuses credentialless or framed browser approval", async () => {
    const page = await anon.get("/oauth/authorize?client_id=nibloft-ipad");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect(String(page.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    expect((await admin.post(PATH + "/authorize", approval, { origin: "null" })).statusCode).toBe(403);
  });

  it("advertises and accepts exact replacement redirect URIs supplied by the operator", async () => {
    const overrides = ["https://custom.example/ipad/callback", "com.example.ipad:/oauth/callback"];
    const custom = await makeApp(undefined, { MOBILE_OAUTH_REDIRECT_URIS: overrides.join(", "), MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "true" });
    try {
      const browser = await setupAdmin(custom);
      expect((await custom.inject("/api/mobile/discovery")).json().oauthClient.redirectUris).toEqual(overrides);
      expect((await browser.post(PATH + "/authorize", approval)).statusCode).toBe(404);
      expect((await browser.post(PATH + "/authorize", { ...approval, redirectUri: overrides[1] })).statusCode).toBe(200);
      expect((await browser.get(consent(overrides[1]))).json().unverifiedRedirectUri).toBe(overrides[1]);
      expect(
        (
          await custom.inject({
            method: "POST",
            url: "/api/oauth/register",
            payload: { redirect_uris: [overrides[0]] },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await custom.close();
      custom.db.$client.close();
    }
    for (const invalid of ["http://localhost/cb", "javascript:/x", "https://a.example/cb?x=1", "https://a.example/cb#", "https://a:b@example.com/cb", ""]) {
      expect(() => loadConfig({ MOBILE_OAUTH_REDIRECT_URIS: invalid })).toThrow(/MOBILE_OAUTH_REDIRECT_URIS/);
    }
  });
});

describe("rotation and expiry", () => {
  it("serializes simultaneous identical refreshes and gives both callers the same usable successor", async () => {
    const first = await signIn();
    const id = newToken();
    const [a, b] = await Promise.all([refresh(first.refresh_token, id), refresh(first.refresh_token, id)]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    const successor: TokenPair = a.json();
    expect(b.json()).toMatchObject({ access_token: successor.access_token, refresh_token: successor.refresh_token });
    expect(successor.access_token).not.toBe(first.access_token);
    expect(successor.refresh_token).not.toBe(first.refresh_token);
    expect((await mobile(first.access_token)).json().error).toBe("bad_token");
    expect((await mobile(successor.access_token)).statusCode).toBe(200);
    expect((await refresh(successor.refresh_token)).statusCode).toBe(200);
    expect(auditReasons()).toEqual([]);
  });

  it("recovers a lost response across changed IP or user agent without extending the original expiry", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const first = await signIn();
    const refreshRequestId = newToken();
    const payload = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: first.refresh_token,
      refresh_request_id: refreshRequestId,
    }).toString();
    const original = await app.inject({
      method: "POST",
      url: "/api/oauth/token",
      payload,
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "iPad 1" },
      remoteAddress: "192.0.2.1",
    });
    now += 10_000;
    const retry = await app.inject({
      method: "POST",
      url: "/api/oauth/token",
      payload,
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "iPad 2" },
      remoteAddress: "192.0.2.2",
    });
    expect(original.statusCode, original.body).toBe(200);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual({ ...original.json(), expires_in: ACCESS_SECONDS - 10 });
    const [session] = (await admin.get(PATH)).json().sessions;
    expect(session).toMatchObject({
      lastIp: "192.0.2.1",
      lastUserAgent: "iPad 1",
      lastUsedAt: new Date(now - 10_000).toISOString(),
      expiresAt: new Date(now - 10_000 + IDLE_MS).toISOString(),
    });
  });

  it.each(["after recovery window", "older ancestor", "different request ID"])("revokes the family on reuse %s", async (scenario) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const first = await signIn();
    const id = newToken();
    const rotated = await refresh(first.refresh_token, id);
    expect(rotated.statusCode, rotated.body).toBe(200);
    let latest: TokenPair = rotated.json();
    if (scenario === "after recovery window") now += RECOVERY_MS;
    if (scenario === "older ancestor") {
      const next = await refresh(latest.refresh_token);
      expect(next.statusCode, next.body).toBe(200);
      latest = next.json();
    }
    const replay = await refresh(first.refresh_token, scenario === "different request ID" ? newToken() : id);
    expect(replay.statusCode, replay.body).toBe(400);
    expect(replay.json()).toMatchObject({ error: "invalid_grant", error_reason: "refresh_reused" });
    await assertRevoked(latest);
    expect(auditReasons()).toEqual(["refresh_reused"]);
  });

  it("rejects recovery when the clock is earlier than the recorded rotation", async () => {
    const first = await signIn();
    const id = newToken();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const rotated = await refresh(first.refresh_token, id);
    expect(rotated.statusCode, rotated.body).toBe(200);
    clock.mockReturnValue(now - 60 * 60_000);
    expect((await refresh(first.refresh_token, id)).json().error_reason).toBe("refresh_reused");
    await assertRevoked(rotated.json());
  });

  it("requires a well-formed refresh request ID and client without consuming the token", async () => {
    const first = await signIn();
    expect((await refresh(first.refresh_token, "missing")).json().error).toBe("invalid_request");
    expect((await refresh(first.refresh_token, newToken(), { client_id: "agent" })).json().error).toBe("invalid_client");
    expect((await refresh(first.refresh_token)).statusCode).toBe(200);
  });

  it("expires access tokens early, slides idle expiry on rotation, and caps credentials at the absolute deadline", async () => {
    const start = Date.now();
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const idle = await signIn();
    let rotating = await signIn();
    now += ACCESS_SECONDS * 1000;
    expect((await mobile(idle.access_token)).json().error).toBe("access_token_expired");
    const day = 86_400_000;
    for (const days of [20, 40, 60, 80]) {
      now = start + days * day;
      const rotation = await refresh(rotating.refresh_token);
      expect(rotation.statusCode, rotation.body).toBe(200);
      rotating = rotation.json();
      const session = (await mobile(rotating.access_token)).json().session;
      expect(session.expiresAt).toBe(new Date(Math.min(now + IDLE_MS, start + ABSOLUTE_MS)).toISOString());
      expect(session.absoluteExpiresAt).toBe(new Date(start + ABSOLUTE_MS).toISOString());
    }
    expect((await refresh(idle.refresh_token)).json().error_reason).toBe("session_expired");
    now = start + ABSOLUTE_MS - 3000;
    const last = await refresh(rotating.refresh_token);
    expect(last.statusCode, last.body).toBe(200);
    expect(last.json().expires_in).toBe(3);
    now += 3000;
    expect((await mobile(last.json().access_token)).json().error).toBe("session_expired");
    expect((await refresh(last.json().refresh_token)).json().error_reason).toBe("session_expired");
  });
});

describe("device token tombstones", () => {
  it.each(["expires_at", "absolute_expires_at"] as const)("returns not found both before and after maintenance at %s", async (deadline) => {
    const [deleteFirst, purgeFirst, other] = await Promise.all([signIn(), signIn(), signIn()]);
    const deleteId = (await mobile(deleteFirst.access_token)).json().session.id;
    const purgeId = (await mobile(purgeFirst.access_token)).json().session.id;
    const expiredAt = Date.now() - 1;
    app.db.$client.prepare(`UPDATE mobile_device_sessions SET ${deadline} = ? WHERE id IN (?, ?)`).run(expiredAt, deleteId, purgeId);

    const missing = await admin.delete(PATH + "/missing");
    const before = await admin.delete(`${PATH}/${deleteId}`);
    expect(before.statusCode).toBe(404);
    expect(before.json()).toEqual(missing.json());
    expect((await mobile(other.access_token, `${PATH}/${deleteId}`, "DELETE")).statusCode).toBe(404);
    const findSession = app.db.$client.prepare("SELECT id FROM mobile_device_sessions WHERE id = ?").pluck();
    expect(findSession.get(deleteId)).toBe(deleteId);

    purgeExpiredSessions(app.db);
    expect(findSession.get(deleteId)).toBeUndefined();
    expect(findSession.get(purgeId)).toBeUndefined();
    const after = await admin.delete(`${PATH}/${purgeId}`);
    expect(after.statusCode).toBe(404);
    expect(after.json()).toEqual(before.json());
    expect((await mobile(other.access_token, `${PATH}/${purgeId}`, "DELETE")).statusCode).toBe(404);
    expect(auditReasons()).toEqual([]);
  });

  it.each(["session_expired", "session_revoked"] as const)("retains %s after maintenance, then purges the terminal lookup", async (error) => {
    const start = Date.now();
    const hour = 3600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    let approvalBrowser = admin;
    if (error === "session_expired") {
      const issuer = "https://idp.example.test";
      expect(
        (
          await admin.put("/api/admin/sso", {
            issuer,
            label: "Company SSO",
            clientId: "nibloft",
            clientSecret: "test-secret",
            sessionHours: 1,
          })
        ).statusCode,
      ).toBe(200);
      const cookie = createSession(app.db, await admin.id(), hour, issuer);
      approvalBrowser = new Client(app);
      approvalBrowser.cookie = `nibloft_session=${cookie.token}`;
    }
    const original = await signIn(approvalBrowser);
    const recoveryId = newToken();
    const rotated = await refresh(original.refresh_token, recoveryId);
    expect(rotated.statusCode, rotated.body).toBe(200);
    const latest: TokenPair = rotated.json();
    const device = (await mobile(latest.access_token)).json().session;
    const endedAt = error === "session_revoked" ? start + 1000 : start + hour;
    vi.setSystemTime(endedAt);
    if (error === "session_revoked") {
      expect((await admin.delete(`${PATH}/${device.id}`)).statusCode).toBe(204);
      expect((await admin.delete(`${PATH}/${device.id}`)).statusCode).toBe(204);
    }
    // Test the production maintenance entry point, after a device could have been offline for hours.
    vi.setSystemTime(endedAt + hour);
    purgeExpiredSessions(app.db);
    expect((await admin.get(PATH)).json().sessions).toEqual([]);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_device_sessions").pluck().get()).toBe(0);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_refresh_tokens").pluck().get()).toBe(0);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_authorization_codes").pluck().get()).toBe(0);

    const retentionDeadline = endedAt + DEVICE_TOMBSTONE_RETENTION_MS;
    const rows = app.db.$client.prepare("SELECT * FROM mobile_device_token_tombstones").all();
    expect(rows).toHaveLength(3);
    for (const token of [original.refresh_token, latest.refresh_token, latest.access_token]) {
      expect(rows).toContainEqual({ token_hash: hashToken(token), error, retain_until: retentionDeadline, reason: null });
    }

    expect((await mobile(latest.access_token)).json().error).toBe(error);
    expect((await refresh(latest.refresh_token)).json().error_reason).toBe(error);
    // Even inside the old recovery window, rolling the clock back cannot recover an ended family.
    vi.setSystemTime(start + 1500);
    expect((await refresh(original.refresh_token, recoveryId)).json().error_reason).toBe(error);

    vi.setSystemTime(retentionDeadline - 1);
    purgeExpiredSessions(app.db);
    expect((await refresh(latest.refresh_token)).json().error_reason).toBe(error);
    vi.setSystemTime(retentionDeadline);
    purgeExpiredSessions(app.db);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_device_token_tombstones").pluck().get()).toBe(0);
    expect((await refresh(latest.refresh_token)).json().error_reason).toBe("unknown_refresh_token");
    expect((await mobile(latest.access_token)).json().error).toBe("bad_token");
  });
});

describe("device principal and session revocation", () => {
  it("lists independent device sessions and lets the owner revoke one from the browser or a device", async () => {
    const phone = await signIn(admin, { deviceName: "First iPad" });
    const tablet = await signIn(admin, { deviceName: "Second iPad" });
    const { user, session: first } = (await mobile(phone.access_token)).json();
    const { session: second } = (await mobile(tablet.access_token)).json();
    expect(user.id).toBe(await admin.id());
    expect(first).toMatchObject({ deviceName: "First iPad", platform: approval.platform, appVersion: approval.appVersion });
    expect(first.id).not.toBe(second.id);
    expect(deviceRevocationRecorded(app.db, user.id, first.id)).toBe(false);
    expect((await mobile(phone.access_token, PATH)).json()).toEqual({ sessions: expect.arrayContaining([first, second]) });
    expect((await admin.get(PATH)).json().browserSessions).toEqual([expect.objectContaining({ current: true })]);
    const intruder = await inviteUser(app, admin, MEMBER);
    expect((await intruder.delete(`${PATH}/${first.id}`)).statusCode).toBe(404);
    expect((await admin.delete(`${PATH}/${first.id}`)).statusCode).toBe(204);
    expect(deviceRevocationRecorded(app.db, user.id, first.id)).toBe(true);
    await assertRevoked(phone);
    expect((await mobile(tablet.access_token)).statusCode).toBe(200);
    const revocation = await mobile(tablet.access_token, `${PATH}/${second.id}`, "DELETE");
    expect(revocation.statusCode).toBe(204);
    await assertRevoked(tablet);
    expect(auditReasons()).toEqual(["user_revoked", "user_revoked"]);
  });

  it("allows a revocation retry only while the audit event is retained", async () => {
    const token = await signIn();
    const sibling = await signIn();
    const { user, session } = (await mobile(token.access_token)).json();
    const id = session.id;
    const url = `${PATH}/${id}`;
    expect((await admin.put("/api/admin/settings", { auditRetentionDays: 1 })).statusCode).toBe(200);
    expect((await admin.delete(url)).statusCode).toBe(204);
    const auditTime = Date.now() - 3 * 86_400_000;
    app.db.$client.prepare("UPDATE audit_events SET created_at = ? WHERE action = 'account.device_session_revoked' AND target_id = ?").run(auditTime, id);
    const cutoff = auditTime + 86_400_000;
    expect(purgeOldAuditEvents(app.db, cutoff)).toBe(0);
    expect(deviceRevocationRecorded(app.db, user.id, id)).toBe(true);
    expect((await admin.delete(url)).statusCode).toBe(204);
    expect((await mobile(sibling.access_token, url, "DELETE")).json().error).toBe("step_up_required");
    expect(purgeOldAuditEvents(app.db, cutoff + 1)).toBe(1);
    expect(deviceRevocationRecorded(app.db, user.id, id)).toBe(false);
    expect((await admin.delete(url)).statusCode).toBe(404);
    expect((await mobile(sibling.access_token, url, "DELETE")).statusCode).toBe(404);
    await assertRevoked(token);
  });

  it("refuses unrelated legacy routes with mobile tokens", async () => {
    const token = await signIn();
    expect((await mobile(token.access_token, "/api/capabilities")).statusCode).toBe(200);
    expect((await mobile(token.access_token, "/api/mobile/discovery")).statusCode).toBe(200);
    for (const url of ["/api/workspaces", "/api/pages/nonexistent", "/api/%77orkspaces", "/api/health", "/api/scim/v2/Users", "/mcp", "/collab"]) {
      const res = await mobile(token.access_token, url);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(403);
      expect(res.json().error).toBe("mobile_route_not_allowed");
    }
    expect((await mobile(token.access_token, PATH + "/authorize", "POST")).statusCode).toBe(403);
    await expect(app.injectWS("/collab", { headers: { ...bearer(token.access_token), cookie: admin.cookie } })).rejects.toThrow(
      "Unexpected server response: 403",
    );
    expect((await admin.get("/api/capabilities")).statusCode).toBe(200);
  });

  it("denies every registered route and method outside the mobile allowlist", async () => {
    await offerSpaceFeatures(app, admin);
    let tokens = await signIn();
    const workspaceId = await admin.personalWorkspace();
    const allowed = new Map([
      [`DELETE ${PATH}/:id`, 404],
      // The guard matches the browser session ID against the caller's own sessions before step-up.
      ["DELETE /api/mobile/v1/account/browser-sessions/:id", 404],
      ["GET /api/capabilities", 200],
      ["GET /api/mobile/v1/account/policy", 200],
      ["GET /api/mobile/v1/account/teams", 200],
      ["GET /api/mobile/v1/account/team-invitations", 200],
      ["POST /api/mobile/v1/account/team-invitations/accept", 400],
      ["POST /api/mobile/v1/account/draft-recovery/scope", 400],
      ["POST /api/mobile/v1/account/draft-recovery/request", 400],
      ["POST /api/mobile/v1/account/draft-recovery/check", 400],
      ["GET /api/mobile/v1/teams/:teamId/directory", 404],
      ["GET /api/mobile/v1/workspaces/:workspaceId/policy", 200],
      ["GET /api/mobile/v1/actions/revisions", 400],
      ["GET /api/mobile/v1/annotations", 400],
      ["POST /api/mobile/v1/annotations", 400],
      ["POST /api/mobile/v1/annotations/batch", 400],
      ["GET /api/mobile/v1/assets/download", 400],
      ["GET /api/mobile/v1/assets/manifest", 400],
      ["GET /api/mobile/v1/assets/uploads", 400],
      ["GET /api/mobile/v1/covers/search", 400],
      ["GET /api/mobile/v1/covers/sources", 200],
      ["POST /api/mobile/v1/covers/photo", 400],
      ["POST /api/mobile/v1/covers/upload", 400],
      ["GET /api/mobile/v1/icons", 200],
      ["GET /api/mobile/v1/icons/image", 400],
      ["HEAD /api/mobile/v1/icons/image", 400],
      ["GET /api/mobile/v1/catalog/snapshot", 200],
      ["GET /api/mobile/v1/catalog/trash", 200],
      ["GET /api/mobile/v1/commands/revisions", 400],
      ["POST /api/mobile/v1/commands/revisions/batch", 400],
      ["GET /api/mobile/v1/database/changes", 400],
      ["GET /api/mobile/v1/database/groups", 400],
      ["GET /api/mobile/v1/database/section", 400],
      ["GET /api/mobile/v1/database/membership", 400],
      ["GET /api/mobile/v1/database/people", 400],
      ["GET /api/mobile/v1/database/projection", 400],
      ["GET /api/mobile/v1/database/rows", 400],
      ["GET /api/mobile/v1/library/saved-searches", 200],
      ["POST /api/mobile/v1/library/links", 200],
      ["GET /api/mobile/v1/personal/timer/state", 200],
      ["POST /api/mobile/v1/personal/snapshot", 200],
      ["POST /api/mobile/v1/personal/changes", 400],
      ["POST /api/mobile/v1/personal/comments/pages", 400],
      ["GET /api/mobile/v1/personal/comments/page", 400],
      ["GET /api/mobile/v1/personal/comments/file", 400],
      ["GET /api/mobile/v1/personal/comments/people", 400],
      ["GET /api/mobile/v1/personal/tasks/assignees", 400],
      ["POST /api/mobile/v1/personal/commands", 400],
      ["POST /api/mobile/v1/personal/timer/log", 400],
      ["POST /api/mobile/v1/personal/timer/start", 400],
      ["POST /api/mobile/v1/personal/timer/stop", 400],
      ["POST /api/mobile/v1/personal/timer/pause", 400],
      ["POST /api/mobile/v1/personal/timer/resume", 400],
      ["POST /api/mobile/v1/personal/timer/prefs", 400],
      ["GET /api/mobile/v1/personal/timer/trackers", 200],
      ["PUT /api/mobile/v1/personal/timer/trackers/:id", 400],
      ["DELETE /api/mobile/v1/personal/timer/trackers/:id", 200],
      ["GET /api/mobile/v1/personal/timer/databases", 200],
      ["GET /api/mobile/v1/personal/timer/databases/:id/columns", 404],
      ["POST /api/mobile/v1/personal/timer/databases/:id/columns", 400],
      ["GET /api/mobile/v1/personal/timer/context/:databaseId", 200],
      ["GET /api/mobile/v1/personal/timer/trackers/:id/options/:propertyId", 404],
      ["POST /api/mobile/v1/personal/timer/trackers/:id/options/:propertyId", 400],
      ["GET /api/mobile/v1/personal/timer/trackers/:id/totals", 404],
      ["GET /api/mobile/v1/personal/timer/trackers/:id/history", 404],
      ["DELETE /api/mobile/v1/personal/timer/log/:rowId", 404],
      ["GET /api/mobile/v1/personal/timer/template-spaces", 200],
      ["POST /api/mobile/v1/personal/timer/templates/:kind", 400],
      ["POST /api/mobile/v1/commands", 400],
      ["GET /api/mobile/v1/documents/snapshot", 400],
      ["POST /api/mobile/v1/documents/changes", 400],
      ["POST /api/mobile/v1/documents/snapshots", 400],
      ["POST /api/mobile/v1/documents/updates", 400],
      ["GET /api/mobile/discovery", 200],
      [`GET ${PATH}`, 200],
      [`GET ${PATH}/current`, 200],
      ["HEAD /api/mobile/discovery", 200],
      ["HEAD /api/mobile/v1/assets/download", 400],
      ["PATCH /api/mobile/v1/assets/uploads", 415],
      ["POST /api/mobile/v1/assets/manifest", 400],
      ["POST /api/mobile/v1/assets/uploads", 400],
      ["POST /api/mobile/v1/assets/uploads/finalize", 400],
      ["POST /api/mobile/v1/catalog/changes", 400],
      ["POST /api/mobile/v1/catalog/revisions", 400],
    ]);
    for (const { key, url } of newSurfaceRoutes) allowed.set(key, url.includes("/:id/") ? 404 : 400);
    for (const { key, method } of pushInventory) allowed.set(key, method === "GET" ? 200 : 400);
    const admitted = new Set([
      ...admittedAccountAdmin.map(({ key }) => key),
      ...admittedSharing.map(({ key }) => key),
      ...admittedContent,
      ...spaceAdminInventory.filter(({ mode }) => mode === "Device").map(({ key }) => key),
      ...featureCompatibility.keys(),
    ]);
    const routes = new Map(registeredRoutes.map((entry) => [`${entry.method} ${entry.url}`, entry]));
    expect(routes.size).toBeGreaterThan(200);
    expect([...app.mobileScopes].flatMap(([route, definition]) => (definition.credentials !== "legacy" || definition.device ? [route] : [])).sort()).toEqual(
      [...new Set([...allowed.keys(), ...admitted])].sort(),
    );
    const limit = Number(process.env.API_RATE_LIMIT ?? 300);
    let requests = 0;
    for (const [route, { method, url }] of routes) {
      if (url.startsWith("/api/mobile/")) expect(app.mobileScopes.has(route), route).toBe(true);
      if (requests++ % limit === 0 && requests > 1) tokens = await signIn();
      const target =
        route === "GET /api/mobile/v1/workspaces/:workspaceId/policy"
          ? url.replace(":workspaceId", workspaceId)
          : url.replace(/:[\w]+/g, "route-check").replace(/\*$/, "route-check");
      const response = await mobile(tokens.access_token, target, method);
      if (sharingPublicRoutes.has(route)) {
        const anonymous = await anon.request(method, target);
        expect(response.statusCode, route).toBe(anonymous.statusCode);
        expect(response.body, route).toBe(anonymous.body);
        continue;
      }
      const expected = allowed.get(route);
      if (expected === undefined && admitted.has(route)) {
        // The account and sharing matrices run the actual handlers with role-specific fixtures.
        expect(response.headers["cache-control"], route).toBeDefined();
        if (sensitiveAccountAdmin.has(route) && response.statusCode !== 400) {
          expect(response.json().error, route).toBe("step_up_required");
        }
        continue;
      }
      expect(response.statusCode, route).toBe(expected ?? 403);
      if (expected === undefined && method !== "HEAD") {
        expect(response.json(), route).toMatchObject({ error: "mobile_route_not_allowed" });
      }
      allowed.delete(route);
    }
    expect([...allowed.keys()]).toEqual([]);
  }, 120_000);

  it("shows sign-in and refresh-reuse activity only to the owner's browser", async () => {
    const token = await signIn();
    const { id } = (await mobile(token.access_token)).json().session;
    const alice = await inviteUser(app, admin, MEMBER);
    expect((await alice.get(PATH)).json().activity).toEqual([]);
    const current: TokenPair = (await refresh(token.refresh_token)).json();
    expect((await mobile(current.access_token, PATH)).json()).not.toHaveProperty("activity");
    expect((await refresh(token.refresh_token)).json().error_reason).toBe("refresh_reused");
    expect(deviceRevocationRecorded(app.db, await admin.id(), id)).toBe(true);
    const { activity, sessions } = (await admin.get(PATH)).json();
    expect(sessions).toEqual([]);
    expect(activity).toEqual([
      expect.objectContaining({ action: "account.device_refresh_reused", deviceName: null }),
      expect.objectContaining({ action: "account.device_session_created", deviceName: null }),
    ]);
    expect((await alice.get(PATH)).json().activity).toEqual([]);
    expect((await admin.delete(`${PATH}/${id}`)).statusCode).toBe(204);
    expect((await alice.delete(`${PATH}/${id}`)).statusCode).toBe(404);
  });

  it("lets a server administrator revoke restored devices and outstanding approvals across accounts", async () => {
    const alice = await inviteUser(app, admin, MEMBER);
    const device = await signIn();
    const aliceDevice = await signIn(alice);
    const { id } = (await mobile(aliceDevice.access_token)).json().session;
    const pending = (await authorize(alice)).searchParams.get("code");
    const revokeAll = "/api/admin/settings/revoke-device-sessions";
    expect((await alice.post(revokeAll)).statusCode).toBe(403);
    expect((await admin.post(revokeAll)).json()).toEqual({ revoked: 2 });
    expect(deviceRevocationRecorded(app.db, await alice.id(), id)).toBe(true);
    expect(deviceRevocationRecorded(app.db, await admin.id(), id)).toBe(false);
    expect((await exchange(pending)).json().error_reason).toBe("invalid_code");
    await assertRevoked(device);
    await assertRevoked(aliceDevice);
    expect((await alice.get("/api/auth/me")).statusCode).toBe(200);
    expect((await alice.get(PATH)).json().activity[0]).toMatchObject({ action: "account.device_session_revoked" });
    expect((await alice.delete(`${PATH}/${id}`)).statusCode).toBe(204);
    expect((await admin.delete(`${PATH}/${id}`)).statusCode).toBe(404);
    expect(app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = 'settings.device_sessions_revoked'").pluck().get()).toBe(1);
  });

  it.each(["access", "rotated refresh"])("OAuth revoke accepts a %s credential and is idempotent", async (kind) => {
    const first = await signIn();
    const untouched = await signIn();
    const latest: TokenPair = kind === "access" ? first : (await refresh(first.refresh_token)).json();
    const token = kind === "access" ? first.access_token : first.refresh_token;
    for (let i = 0; i < 2; i++) expect((await anon.post("/api/oauth/revoke", { token })).statusCode).toBe(200);
    await assertRevoked(latest);
    expect((await mobile(untouched.access_token)).statusCode).toBe(200);
    expect(auditReasons()).toEqual(["oauth_revoked"]);
  });

  it("ends mobile sessions when a password changes and clears outstanding approvals", async () => {
    const first = await signIn();
    const { user, session } = (await mobile(first.access_token)).json();
    const code = (await authorize()).searchParams.get("code");
    const changed = await admin.patch("/api/auth/me", { currentPassword: ADMIN.password, newPassword: "new-password-123" });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await admin.get("/api/auth/me")).statusCode).toBe(200);
    expect(deviceRevocationRecorded(app.db, user.id, session.id)).toBe(true);
    await assertRevoked(first);
    expect((await exchange(code)).json().error_reason).toBe("invalid_code");
    expect(auditReasons()).toEqual(["password_changed"]);
  });

  it("ends mobile sessions on password reset", async () => {
    const mails: { text: string }[] = [];
    const resetApp = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail) });
    try {
      const resetAdmin = await setupAdmin(resetApp);
      expect(
        (
          await resetAdmin.put("/api/admin/mail", {
            provider: "smtp",
            from: "nibloft@example.com",
            smtp: { host: "smtp.example.com", security: "starttls", port: 587, user: "nibloft", password: "example-secret" },
          })
        ).statusCode,
      ).toBe(200);
      const resetAnon = new Client(resetApp);
      const code = (await authorize(resetAdmin)).searchParams.get("code");
      const token = (
        await resetAnon.post("/api/oauth/token", {
          grant_type: "authorization_code",
          client_id: MOBILE_CLIENT_ID,
          code,
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
        })
      ).json().access_token;
      expect(token).toMatch(/^nm_at_/);
      await resetApp.mailer.idle();
      mails.length = 0;
      await resetAnon.post("/api/auth/forgot", { email: ADMIN.email });
      await resetApp.mailer.idle();
      const reset = /\/reset\/([\w-]+)/.exec(mails[0]!.text)![1];
      expect((await resetAnon.post("/api/auth/reset", { token: reset, password: "new-password-123" })).statusCode).toBe(200);
      expect((await resetAnon.request("GET", PATH + "/current", undefined, bearer(token))).json().error).toBe("session_revoked");
      expect((await resetAdmin.get("/api/auth/me")).statusCode).toBe(401);
    } finally {
      await resetApp.close();
      resetApp.db.$client.close();
    }
  });

  it("ends mobile sessions on admin disable and keeps them revoked after re-enable", async () => {
    const member = await inviteUser(app, admin, MEMBER);
    const id = await member.id();
    const token = await signIn(member);
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: false })).statusCode).toBe(200);
    await assertRevoked(token);
    expect(auditReasons()).toEqual(["account_disabled"]);
  });

  it("cascades device families and retains the deletion reason only for that account until expiry", async () => {
    const member = await inviteUser(app, admin, MEMBER);
    const token = await signIn(member);
    const unaffected = await signIn(admin);
    const { user, session } = (await mobile(token.access_token)).json();
    const endedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: endedAt });
    expect((await member.request("DELETE", "/api/auth/me", { password: MEMBER.password })).statusCode).toBe(200);
    expect(deviceRevocationRecorded(app.db, user.id, session.id)).toBe(true);
    await assertRevoked(token, "account_deleted");
    expect(auditReasons()).toEqual(["account_deleted"]);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_device_sessions WHERE user_id = ?").pluck().get(user.id)).toBe(0);
    expect((await mobile(unaffected.access_token)).statusCode).toBe(200);
    expect((await refresh(unaffected.refresh_token)).statusCode).toBe(200);

    vi.setSystemTime(endedAt + DEVICE_TOMBSTONE_RETENTION_MS - 1);
    purgeExpiredSessions(app.db);
    await assertRevoked(token, "account_deleted");
    vi.setSystemTime(endedAt + DEVICE_TOMBSTONE_RETENTION_MS);
    purgeExpiredSessions(app.db);
    expect((await mobile(token.access_token)).json()).toMatchObject({ error: "bad_token" });
    expect((await refresh(token.refresh_token)).json()).toMatchObject({ error_reason: "unknown_refresh_token" });
  });

  it.each([
    { reason: "account_deleted", revoked: true, expected: "account_deleted" },
    { reason: "user_revoked", revoked: true, expected: undefined },
    { reason: "account_deleted", revoked: false, expected: undefined },
  ] as const)("only reports a live-row deletion reason for an ended deletion session ($reason, revoked: $revoked)", async ({ reason, revoked, expected }) => {
    const member = await inviteUser(app, admin, MEMBER);
    const token = await signIn(member);
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ?, revoke_reason = ?").run(revoked ? Date.now() : null, reason);
    if (!revoked) app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(await member.id());
    await assertRevoked(token, expected);
  });

  it("signs a device out through account-wide logout and leaves it signed in after local browser logout", async () => {
    const token = await signIn();
    const { user, session } = (await mobile(token.access_token)).json();
    expect((await admin.post("/api/auth/logout")).statusCode).toBe(200);
    expect((await mobile(token.access_token)).statusCode).toBe(200);
    expect((await admin.post("/api/auth/login", ADMIN)).statusCode).toBe(200);
    const otherBrowser = new Client(app);
    expect((await otherBrowser.post("/api/auth/login", ADMIN)).statusCode).toBe(200);
    expect((await admin.post("/api/auth/logout-everywhere")).statusCode).toBe(200);
    expect(deviceRevocationRecorded(app.db, user.id, session.id)).toBe(true);
    expect((await otherBrowser.get("/api/auth/me")).statusCode).toBe(401);
    await assertRevoked(token);
    expect(auditReasons()).toEqual(["signed_out_everywhere"]);
  });

  it("allows page-only guests to approve and revokes their devices when guests are disabled", async () => {
    const space = await admin.personalWorkspace();
    const page = await admin.createPage(space, "Shared page");
    const invite = await admin.post(`/api/pages/${page}/guests`, { email: "guest@example.com", role: "viewer" });
    expect(invite.statusCode, invite.body).toBe(200);
    const inviteCode = invite.json().url.split("/invite/")[1];
    const guest = new Client(app);
    const info = await guest.post(`/api/invitations/${inviteCode}/accept`, {
      email: "guest@example.com",
      name: "Guest",
      password: "guest-password",
    });
    expect(info.statusCode, info.body).toBe(200);
    const guestId = info.json().user.id;
    expect(getWorkspaceRole(app.db, guestId, space)).toBeNull();
    expect(getPageRole(app.db, guestId, page)).toBe("viewer");
    const guestToken = await signIn(guest);
    const adminToken = await signIn();
    const { user, session } = (await mobile(guestToken.access_token)).json();
    expect(user).toMatchObject({ id: guestId, role: "guest" });
    expect((await admin.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
    expect(deviceRevocationRecorded(app.db, guestId, session.id)).toBe(true);
    expect((await guest.post(PATH + "/authorize", approval)).statusCode).toBe(401);
    await assertRevoked(guestToken);
    expect((await admin.put("/api/admin/settings", { allowGuests: true })).statusCode).toBe(200);
    await assertRevoked(guestToken);
    expect((await mobile(adminToken.access_token)).statusCode).toBe(200);
    expect(auditReasons()).toEqual(["guests_disabled"]);
  });
});

describe("existing sign-in methods", () => {
  it("only starts approval after TOTP has turned the password challenge into a browser session", async () => {
    const enrolled = await admin.post("/api/auth/2fa/setup", { password: ADMIN.password });
    expect(enrolled.statusCode).toBe(200);
    const secret = enrolled.json().secret;
    const step = currentStep();
    expect((await admin.post("/api/auth/2fa/enable", { code: totpCode(secret, step) })).statusCode).toBe(200);
    const browser = new Client(app);
    const password = await browser.post("/api/auth/login", ADMIN);
    expect(password.json().twoFactorRequired).toBe(true);
    expect((await browser.post(PATH + "/authorize", approval)).statusCode).toBe(401);
    const challenge = password.cookies.find(({ name }) => name === "nibloft_2fa");
    const verified = await browser.post("/api/auth/login/2fa", { code: totpCode(secret, step + 1) }, { cookie: `nibloft_2fa=${challenge?.value}` });
    expect(verified.statusCode, verified.body).toBe(200);
    const token = await signIn(browser);
    expect((await mobile(token.access_token)).json().user.id).toBe(await admin.id());
  });

  it("inherits the SSO browser length and changes issued limits only downward", async () => {
    const settings = { issuer: "https://idp.example.test", label: "Company SSO", clientId: "nibloft", clientSecret: "test-secret", sessionHours: 1 };
    const save = (extra: object) => admin.put("/api/admin/sso", { ...settings, ...extra });
    expect((await save({})).json().settings.deviceSessionHours).toBeNull();

    const hour = 3600_000;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const short = createSession(app.db, await admin.id(), hour, settings.issuer);
    const browser = new Client(app);
    browser.cookie = `nibloft_session=${short.token}`;
    const before = await signIn(browser);
    const local = await signIn();
    const session = async (token: TokenPair) => (await mobile(token.access_token)).json().session;
    expect(await session(before)).toMatchObject({ ssoIssuer: settings.issuer, absoluteExpiresAt: new Date(start + hour).toISOString() });
    expect(await session(local)).toMatchObject({ ssoIssuer: null, absoluteExpiresAt: new Date(start + ABSOLUTE_MS).toISOString() });

    expect((await save({ deviceSessionHours: 6 })).json().settings.deviceSessionHours).toBe(6);
    vi.setSystemTime(start + 300_000);
    const after = await signIn(browser);
    expect(await session(before)).toMatchObject({ absoluteExpiresAt: new Date(start + hour).toISOString() });
    expect(await session(after)).toMatchObject({ absoluteExpiresAt: new Date(start + 6 * hour).toISOString() });
    expect((await save({ deviceSessionHours: 2161 })).statusCode).toBe(400);

    vi.setSystemTime(start + 3 * hour);
    expect((await browser.get("/api/auth/me")).statusCode).toBe(401);
    expect((await refresh(before.refresh_token)).json().error_reason).toBe("session_expired");
    const active = await refresh(after.refresh_token);
    expect(active.statusCode, active.body).toBe(200);
    expect((await save({ deviceSessionHours: 2 })).statusCode).toBe(200);
    expect((await mobile(active.json().access_token)).json().error).toBe("session_expired");
    expect((await refresh(active.json().refresh_token)).json().error_reason).toBe("session_expired");
    expect((await save({ deviceSessionHours: 2160 })).statusCode).toBe(200);
    expect((await refresh(active.json().refresh_token)).json().error_reason).toBe("session_expired");
    expect((await refresh(local.refresh_token)).statusCode).toBe(200);
  });

  it("returns from the configured OIDC provider to the original OAuth approval and honors SCIM disable", async () => {
    const idp = await startFakeOidc();
    try {
      const member = await inviteUser(app, admin, MEMBER);
      const memberId = await member.id();
      expect((await admin.patch(`/api/admin/users/${memberId}`, { email: MEMBER.email })).statusCode).toBe(200);
      const config = await admin.put("/api/admin/sso", {
        label: "Company SSO",
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      });
      expect(config.statusCode, config.body).toBe(200);
      const next =
        "/oauth/authorize?" +
        new URLSearchParams({
          client_id: MOBILE_CLIENT_ID,
          redirect_uri: REDIRECT,
          response_type: "code",
          code_challenge_method: "S256",
          code_challenge: approval.codeChallenge,
          state: approval.state,
          device_name: approval.deviceName,
        });
      const start = await anon.get("/api/auth/sso/start?next=" + encodeURIComponent(next));
      expect(start.statusCode).toBe(302);
      const state = [start.headers["set-cookie"]]
        .flat()
        .find((value) => value?.startsWith("nibloft_sso="))
        ?.split(";")[0];
      const reply = idp.authorize(String(start.headers.location), { sub: "member", email: MEMBER.email, email_verified: true });
      const browser = new Client(app);
      const back = await browser.request("GET", "/api/auth/sso/callback?" + reply, undefined, { cookie: state! });
      expect(back.statusCode, back.body).toBe(302);
      expect(back.headers.location).toBe(next);
      const token = await signIn(browser);
      expect((await mobile(token.access_token)).json()).toMatchObject({
        user: { id: memberId },
        session: { ssoIssuer: idp.issuer.replace(/\/+$/, "") },
      });

      const scim = (await admin.post("/api/admin/sso/scim-token")).json().token;
      const disabled = await anon.request("DELETE", `/api/scim/v2/Users/${memberId}`, undefined, bearer(scim));
      expect(disabled.statusCode, disabled.body).toBe(204);
      expect((await admin.patch(`/api/admin/users/${memberId}`, { disabled: false })).statusCode).toBe(200);
      await assertRevoked(token);
      expect(auditReasons()).toEqual(["account_disabled"]);
    } finally {
      await idp.close();
    }
  });
});

it("limits OAuth attempts by IP without revoking on throttle and allows authenticated self-revocation", async () => {
  const tokens = await signIn();
  for (let i = 0; i < 60; i++) {
    if (i < 59) expect((await refresh("unknown")).statusCode).toBe(400);
    expect((await anon.post("/api/oauth/revoke", { token: "nm_rt_unknown" })).statusCode).toBe(200);
  }
  const tokenThrottle = await refresh("unknown");
  const revokeThrottle = await anon.post("/api/oauth/revoke", { token: tokens.refresh_token });
  expect(tokenThrottle.statusCode).toBe(429);
  expect(revokeThrottle.statusCode).toBe(429);
  expect(tokenThrottle.headers["retry-after"]).toBeTruthy();
  expect(revokeThrottle.headers["retry-after"]).toBeTruthy();
  const current = await mobile(tokens.access_token);
  expect(current.statusCode).toBe(200);
  expect((await mobile(tokens.access_token, `${PATH}/${current.json().session.id}`, "DELETE")).statusCode).toBe(204);
  expect((await mobile(tokens.access_token)).json().error).toBe("session_revoked");
  // Legacy token revocation continues to use its original policy.
  expect((await anon.post("/api/oauth/revoke", { token: "unknown-legacy-token" })).statusCode).toBe(200);
});
