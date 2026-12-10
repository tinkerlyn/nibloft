import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import os from "node:os";
import { purgeExpiredSessions } from "../src/auth/sessions.js";
import { newToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { droppedMobileRedirects } from "../src/mobile/sessions/client.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { approval, approveDevice, bearer, exchangeDevice, ORIGIN, PATH, REDIRECT, signInDevice } from "./mobile-session-helpers.js";

const CUSTOM = "nibloft://oauth/callback";
const OTHER_CUSTOM = ["com.example.nibloft:/callback", "nibloft://oauth/callback2"];
const MEMBER = { name: "Alice", email: "alice@example.com", password: "alice-password" };
const consent = (redirect: string) => `/api/oauth/clients/${MOBILE_CLIENT_ID}?redirect_uri=${encodeURIComponent(redirect)}`;

const VARIANTS = [
  CUSTOM,
  "NIBLOFT://oauth/callback",
  "Nibloft://oauth/callback",
  "nibloft://OAUTH/callback",
  "nibloft://oauth/CALLBACK",
  "nibloft://oauth/callback/",
  "nibloft://oauth//callback",
  "nibloft://oauth/./callback",
  "nibloft://oauth/%63allback",
  "nibloft://oauth/callback?x=1",
  "nibloft://oauth/callback#f",
  "nibloft://oauth./callback",
  "nibloft://oauth:443/callback",
  "nibloft:/oauth/callback",
  "nibloft:oauth/callback",
  " nibloft://oauth/callback",
  "nibloft://oauth/callback ",
  "nibloft://user@oauth/callback",
];

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const refresh = (refreshToken: string) =>
  anon.post("/api/oauth/token", { grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token: refreshToken, refresh_request_id: newToken() });
const mobile = (access: string, url = PATH + "/current", method = "GET") => anon.request(method, url, undefined, bearer(access));
const setCustom = (on: boolean) => (app.config.mobileOAuthAllowCustomScheme = on);

describe("setting off: every path refuses the custom scheme", () => {
  it.each(VARIANTS)("consent read and approval refuse %j", async (redirect) => {
    const read = await admin.get(consent(redirect));
    expect(read.statusCode).toBe(404);
    const approve = await admin.post(PATH + "/authorize", { ...approval, redirectUri: redirect }, { origin: ORIGIN });
    expect([400, 404]).toContain(approve.statusCode);
    expect(approve.json()).not.toHaveProperty("redirectUrl");
  });

  it.each([CUSTOM, ...OTHER_CUSTOM])("refuses at exchange a code for %s issued while the setting was on", async (redirect) => {
    app.config.mobileOAuthRedirectUris = [REDIRECT, redirect];
    setCustom(true);
    const code = (await approveDevice(admin, { redirectUri: redirect })).searchParams.get("code");
    setCustom(false);
    const res = await exchangeDevice(anon, code, { redirect_uri: redirect });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_grant", error_reason: "invalid_code" });
    // The code is not consumed: turning the setting back on within five minutes makes it redeemable again.
    setCustom(true);
    expect((await exchangeDevice(anon, code, { redirect_uri: redirect })).statusCode).toBe(200);
  });

  it("refuses exchange with a redirect differing from authorize, in both directions", async () => {
    setCustom(true);
    const httpsCode = (await approveDevice(admin)).searchParams.get("code");
    expect((await exchangeDevice(anon, httpsCode, { redirect_uri: CUSTOM })).json()).toMatchObject({ error_reason: "invalid_code" });
    const customCode = (await approveDevice(admin, { redirectUri: CUSTOM })).searchParams.get("code");
    expect((await exchangeDevice(anon, customCode, { redirect_uri: REDIRECT })).json()).toMatchObject({ error_reason: "invalid_code" });
    for (const variant of VARIANTS.slice(1)) {
      expect((await exchangeDevice(anon, customCode, { redirect_uri: variant })).json()).toMatchObject({ error_reason: "invalid_code" });
    }
    // Not consumed by the mismatches.
    expect((await exchangeDevice(anon, customCode, { redirect_uri: CUSTOM })).statusCode).toBe(200);
  });

  it("treats duplicate redirect_uri query parameters as unknown on consent", async () => {
    setCustom(true);
    for (const order of [
      [REDIRECT, CUSTOM],
      [CUSTOM, REDIRECT],
    ]) {
      const qs = order.map((uri) => `redirect_uri=${encodeURIComponent(uri)}`).join("&");
      const res = await admin.get(`/api/oauth/clients/${MOBILE_CLIENT_ID}?${qs}`);
      expect(res.statusCode).toBe(404);
    }
    const res = await admin.post(PATH + "/authorize", { ...approval, redirectUri: [REDIRECT, CUSTOM] }, { origin: ORIGIN });
    expect(res.statusCode).toBe(400);
  });

  it.each([false, true])("does not let dynamic clients register the custom callback or the first-party identity (setting %s)", async (on) => {
    {
      setCustom(on);
      for (const redirect of VARIANTS.filter((v) => !/^ |%| $|nibloft:\/o|nibloft:o/.test(v))) {
        const res = await anon.post("/api/oauth/register", { client_name: "x", redirect_uris: [redirect] });
        expect(res.statusCode, `${on} ${redirect}`).toBe(400);
        expect(res.json().error).toBe("invalid_redirect_uri");
      }
      expect((await anon.post("/api/oauth/register", { client_id: MOBILE_CLIENT_ID, redirect_uris: ["https://a.example/cb"] })).statusCode).toBe(400);
      expect((await anon.post("/api/oauth/register", { client_name: "Nibloft for iPad", redirect_uris: ["https://a.example/cb"] })).statusCode).toBe(400);
      const generic = await admin.post("/api/oauth/authorize", {
        clientId: MOBILE_CLIENT_ID,
        redirectUri: CUSTOM,
        codeChallenge: approval.codeChallenge,
        codeChallengeMethod: "S256",
        workspaceIds: [],
        write: false,
      });
      expect([400, 404]).toContain(generic.statusCode);
    }
  });

  it("refuses alternate spellings of the iPad scheme in dynamic registration", async () => {
    for (const redirect of ["nibloft:/oauth/callback", "nibloft:oauth/callback", "nibloft://oauth/%63allback", "nibloft:///oauth/callback"]) {
      const res = await anon.post("/api/oauth/register", { client_name: "x", redirect_uris: [redirect] });
      expect(res.statusCode, redirect).toBe(400);
    }
  });
});

describe("setting on: consent data", () => {
  it("returns the exact callback and an unverified flag only for the custom scheme", async () => {
    setCustom(true);
    expect((await admin.get(consent(CUSTOM))).json()).toEqual({ name: "Nibloft for iPad", redirectHost: "oauth", unverifiedRedirectUri: CUSTOM });
    expect((await admin.get(consent(REDIRECT))).json()).toEqual({ name: "Nibloft for iPad", redirectHost: "nibloft.com" });
    for (const variant of VARIANTS.slice(1)) expect((await admin.get(consent(variant))).statusCode).toBe(404);
  });
});

describe("existing custom-scheme sessions after the setting is turned off", () => {
  it("keep refreshing and stay usable", async () => {
    setCustom(true);
    const tokens = await signInDevice(anon, admin, { redirectUri: CUSTOM });
    setCustom(false);
    const res = await refresh(tokens.refresh_token);
    expect(res.statusCode).toBe(200);
    expect((await mobile(res.json().access_token)).statusCode).toBe(200);
  });
});

describe("session delete", () => {
  it("answers the same for a missing ID and another account's live, expired or revoked session", async () => {
    const alice = await inviteUser(app, admin, MEMBER);
    const [live, expired, revoked] = await Promise.all([signInDevice(anon, alice), signInDevice(anon, alice), signInDevice(anon, alice)]);
    const id = async (t: { access_token: string }) => (await mobile(t.access_token)).json().session.id as string;
    const [liveId, expiredId, revokedId] = [await id(live), await id(expired), await id(revoked)];
    expect((await alice.delete(`${PATH}/${revokedId}`)).statusCode).toBe(204);
    app.db.$client.prepare("UPDATE mobile_device_sessions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expiredId);

    const missing = await admin.delete(`${PATH}/00000000-0000-4000-8000-000000000000`);
    for (const other of [liveId, expiredId, revokedId]) {
      const res = await admin.delete(`${PATH}/${other}`);
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe(missing.body);
      expect(Object.keys(res.headers).sort()).toEqual(Object.keys(missing.headers).sort());
    }
    // Owner retries a recorded revocation, before and after maintenance.
    expect((await alice.delete(`${PATH}/${revokedId}`)).statusCode).toBe(204);
    purgeExpiredSessions(app.db);
    expect((await alice.delete(`${PATH}/${revokedId}`)).statusCode).toBe(204);
    expect((await alice.delete(`${PATH}/${expiredId}`)).statusCode).toBe(404);
  });

  it("requires step-up before a device can delete a sibling session", async () => {
    const [a, b] = await Promise.all([signInDevice(anon, admin), signInDevice(anon, admin)]);
    const bId = (await mobile(b.access_token)).json().session.id;
    const refusal = await mobile(a.access_token, `${PATH}/${bId}`, "DELETE");
    expect(refusal.statusCode).toBe(403);
    expect(refusal.json().error).toBe("step_up_required");
    expect((await mobile(b.access_token)).statusCode).toBe(200);
  });
});

describe("operator-configured custom schemes and the switch", () => {
  it("counts dropped callbacks only for a list the operator wrote", () => {
    const base = { APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000", DATA_DIR: os.tmpdir() };
    const count = (env: Record<string, string>) => droppedMobileRedirects(loadConfig({ ...base, ...env }));
    const list = [REDIRECT, ...OTHER_CUSTOM].join(",");
    // A default install has nothing to report at startup.
    expect(count({})).toBe(0);
    expect(count({ MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "true" })).toBe(0);
    expect(count({ MOBILE_OAUTH_REDIRECT_URIS: list })).toBe(OTHER_CUSTOM.length);
    expect(count({ MOBILE_OAUTH_REDIRECT_URIS: list, MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "true" })).toBe(0);
    expect(count({ MOBILE_OAUTH_REDIRECT_URIS: REDIRECT })).toBe(0);
  });

  it.each([false, true])("applies the switch to every configured non-HTTPS callback (setting %s)", async (on) => {
    const redirects = [REDIRECT, ...OTHER_CUSTOM];
    const custom = await makeApp(undefined, { MOBILE_OAUTH_REDIRECT_URIS: redirects.join(","), MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: String(on) });
    try {
      const browser = await setupAdmin(custom);
      const device = new Client(custom);
      const discovery = (await device.get("/api/mobile/discovery")).json();
      expect(discovery.oauthClient.redirectUris).toEqual(on ? redirects : [REDIRECT]);
      await signInDevice(device, browser);
      for (const redirectUri of OTHER_CUSTOM) {
        const read = await browser.get(consent(redirectUri));
        if (on) {
          expect(read.json().unverifiedRedirectUri).toBe(redirectUri);
          await signInDevice(device, browser, { redirectUri });
        } else {
          expect(read.statusCode).toBe(404);
          const approve = await browser.post(PATH + "/authorize", { ...approval, redirectUri }, { origin: ORIGIN });
          expect(approve.statusCode).toBe(404);
          expect(approve.json()).not.toHaveProperty("redirectUrl");
        }
      }
    } finally {
      await custom.close();
      custom.db.$client.close();
    }
  });
});
