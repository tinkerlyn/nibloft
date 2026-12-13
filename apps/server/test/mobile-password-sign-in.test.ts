import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH } from "./mobile-session-helpers.js";

const MEMBER = { name: "Alice", email: "alice@example.com", password: "alice-password" };
const DEVICE = { deviceName: "Alice’s iPad", platform: "iPadOS", appVersion: "1.0" };

let app: FastifyInstance;
let admin: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  await inviteUser(app, admin, MEMBER);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

type Body = Record<string, unknown>;

function native(url: string, body: Body, { ip = "127.0.0.1", headers = {} }: { ip?: string; headers?: Record<string, string> } = {}) {
  return app.inject({ method: "POST", url, payload: body, remoteAddress: ip, headers: { "content-type": "application/json", ...headers } });
}

const signIn = (email: string, password: string, options?: Parameters<typeof native>[2], extra: Body = {}) =>
  native(PATH + "/password", { clientId: MOBILE_CLIENT_ID, email, password, device: DEVICE, ...extra }, options);
const sendCode = (challenge: string, code: string, options?: Parameters<typeof native>[2]) =>
  native(PATH + "/password/two-factor", { clientId: MOBILE_CLIENT_ID, challenge, code, device: DEVICE }, options);

function auditRows(action: string) {
  return app.db.$client
    .prepare<[string], { details: string | null; actor: string | null }>("SELECT details, actor_email AS actor FROM audit_events WHERE action = ? ORDER BY id")
    .all(action)
    .map(({ details, actor }) => ({ actor, ...(details ? JSON.parse(details) : {}) }));
}

async function enableTwoFactor(client: Client, password: string) {
  const setup = await client.post("/api/auth/2fa/setup", { password });
  const secret: string = setup.json().secret;
  const step = currentStep();
  expect((await client.post("/api/auth/2fa/enable", { code: totpCode(secret, step) })).statusCode).toBe(200);
  return { secret, step };
}

describe("discovery", () => {
  it("advertises password sign-in beside the browser flow", async () => {
    const discovery = (await new Client(app).get("/api/mobile/discovery")).json();
    expect(discovery.operations.sessions).toEqual({ signIn: true, refresh: true, revoke: true, password: true });
  });

  it("can be turned off by the operator, which removes the flag and the routes", async () => {
    const off = await makeApp(undefined, { MOBILE_PASSWORD_SIGN_IN: "false" });
    try {
      await setupAdmin(off);
      const client = new Client(off);
      expect((await client.get("/api/mobile/discovery")).json().operations.sessions).toEqual({ signIn: true, refresh: true, revoke: true });
      const res = await off.inject({
        method: "POST",
        url: PATH + "/password",
        payload: { clientId: MOBILE_CLIENT_ID, email: ADMIN.email, password: ADMIN.password, device: DEVICE },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await off.close();
      off.db.$client.close();
    }
  });

  it("is unavailable without an iPad callback, like the browser sign-in", async () => {
    const none = await makeApp(undefined, { MOBILE_OAUTH_REDIRECT_URIS: "nibloft://oauth/callback", MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME: "false" });
    try {
      await setupAdmin(none);
      expect((await new Client(none).get("/api/mobile/discovery")).json().operations.sessions).toEqual({ signIn: false, refresh: true, revoke: true });
      const res = await none.inject({
        method: "POST",
        url: PATH + "/password",
        payload: { clientId: MOBILE_CLIENT_ID, email: ADMIN.email, password: ADMIN.password, device: DEVICE },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await none.close();
      none.db.$client.close();
    }
  });

  it("stops advertising it when single sign-on is required for members", async () => {
    const sso = { issuer: "https://idp.example.test", label: "Company SSO", clientId: "nibloft", clientSecret: "test-secret", passwordLogin: false };
    expect((await admin.put("/api/admin/sso", sso)).statusCode).toBe(200);
    expect((await new Client(app).get("/api/mobile/discovery")).json().operations.sessions.password).toBeUndefined();
    const member = await signIn(MEMBER.email, MEMBER.password);
    expect(member.statusCode).toBe(403);
    expect(member.json().error).toBe("sso_only");
    // Administrators keep their password, as in the browser.
    expect((await signIn(ADMIN.email, ADMIN.password)).statusCode).toBe(200);
  });
});

describe("password sign-in", () => {
  it("issues the same device session as the browser flow, without a browser session", async () => {
    const res = await signIn(MEMBER.email, MEMBER.password);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.cookies).toEqual([]);
    const tokens = res.json();
    expect(Object.keys(tokens).sort()).toEqual(["access_token", "expires_in", "refresh_token", "token_type"]);
    expect(tokens.token_type).toBe("Bearer");

    const current = await app.inject({ method: "GET", url: PATH + "/current", headers: bearer(tokens.access_token) });
    expect(current.statusCode).toBe(200);
    expect(current.json().user.email).toBe(MEMBER.email);
    expect(current.json().session).toMatchObject({ clientId: MOBILE_CLIENT_ID, deviceName: DEVICE.deviceName, platform: "iPadOS", appVersion: "1.0" });

    const refreshed = await app.inject({
      method: "POST",
      url: "/api/oauth/token",
      payload: { grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token: tokens.refresh_token, refresh_request_id: "A".repeat(43) },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);

    expect(auditRows("auth.login").filter((row) => row.client === MOBILE_CLIENT_ID)).toEqual([
      { actor: MEMBER.email, method: "password", client: MOBILE_CLIENT_ID },
    ]);
    expect(auditRows("account.device_session_created")).toHaveLength(1);
  });

  it("gives the same answer for an unknown address and a wrong password", async () => {
    const unknown = await signIn("nobody@example.com", MEMBER.password);
    const wrong = await signIn(MEMBER.email, "not-the-password");
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json()).toEqual(wrong.json());
    expect(wrong.json().error).toBe("bad_credentials");
    expect(auditRows("auth.login_failed")).toEqual([
      { actor: null, email: "nobody@example.com", reason: "bad_credentials", client: MOBILE_CLIENT_ID },
      { actor: MEMBER.email, email: MEMBER.email, reason: "bad_credentials", client: MOBILE_CLIENT_ID },
    ]);
    expect(auditRows("account.device_session_created")).toEqual([]);
  });

  it("only reveals a disabled account to someone who knows its password", async () => {
    const id = (await new Client(app).post("/api/auth/login", MEMBER)).json().user.id;
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
    const wrong = await signIn(MEMBER.email, "not-the-password");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe("bad_credentials");
    const right = await signIn(MEMBER.email, MEMBER.password);
    expect(right.statusCode).toBe(403);
    expect(right.json().error).toBe("disabled");
  });

  it("shares the account's attempt budget with the browser login", async () => {
    const browser = (ip: string) =>
      app.inject({ method: "POST", url: "/api/auth/login", payload: { email: MEMBER.email, password: "wrong" }, remoteAddress: ip });
    for (let i = 0; i < 10; i++) expect((await browser("10.0.0.1")).statusCode).toBe(401);
    for (let i = 0; i < 10; i++) expect((await signIn(MEMBER.email, "wrong", { ip: "10.0.0.2" })).statusCode).toBe(401);
    // The right password from a third address is refused: twenty guesses were spent across both endpoints.
    const locked = await signIn(MEMBER.email, MEMBER.password, { ip: "10.0.0.3" });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe("too_many_requests");
    const lockedBrowser = await app.inject({ method: "POST", url: "/api/auth/login", payload: MEMBER, remoteAddress: "10.0.0.4" });
    expect(lockedBrowser.statusCode).toBe(429);
  });

  it("limits each address to ten requests a minute, shared with the browser login", async () => {
    const browser = (email: string, ip: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "wrong" }, remoteAddress: ip });
    for (let i = 0; i < 5; i++) expect((await browser(`user${i}@example.com`, "10.0.1.1")).statusCode).toBe(401);
    for (let i = 5; i < 10; i++) expect((await signIn(`user${i}@example.com`, "wrong", { ip: "10.0.1.1" })).statusCode).toBe(401);
    expect((await signIn(MEMBER.email, MEMBER.password, { ip: "10.0.1.1" })).statusCode).toBe(429);
    expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: MEMBER, remoteAddress: "10.0.1.1" })).statusCode).toBe(429);
    expect((await signIn(MEMBER.email, MEMBER.password, { ip: "10.0.1.2" })).statusCode).toBe(200);
  });

  it("refuses browsers, other clients and malformed requests", async () => {
    const origin = await signIn(MEMBER.email, MEMBER.password, { headers: { origin: "http://localhost:3000" } });
    expect(origin.statusCode).toBe(403);
    expect(origin.json().error).toBe("bad_origin");
    const form = await app.inject({
      method: "POST",
      url: PATH + "/password",
      payload: `clientId=${MOBILE_CLIENT_ID}&email=${MEMBER.email}&password=${MEMBER.password}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect([400, 415]).toContain(form.statusCode);
    expect((await signIn(MEMBER.email, MEMBER.password, undefined, { clientId: "other-app" })).statusCode).toBe(400);
    expect((await signIn(MEMBER.email, MEMBER.password, undefined, { device: { deviceName: "iPad‮" } })).statusCode).toBe(400);
    expect(auditRows("account.device_session_created")).toEqual([]);
  });

  it("refuses a device bearer and ignores a browser cookie", async () => {
    const first = (await signIn(MEMBER.email, MEMBER.password)).json();
    const withBearer = await signIn(ADMIN.email, ADMIN.password, { headers: bearer(first.access_token) });
    expect(withBearer.statusCode).toBe(403);
    expect(withBearer.json().error).toBe("mobile_route_not_allowed");
    // A signed-in browser session does not stand in for the password.
    const withCookie = await signIn(ADMIN.email, "wrong", { headers: { cookie: admin.cookie } });
    expect(withCookie.statusCode).toBe(401);
    expect(withCookie.json().error).toBe("bad_credentials");
  });
});

describe("two-factor", () => {
  it("asks for the code before issuing anything, then signs in once", async () => {
    const { secret, step } = await enableTwoFactor(admin, ADMIN.password);
    const first = await signIn(ADMIN.email, ADMIN.password);
    expect(first.statusCode).toBe(200);
    expect(first.cookies).toEqual([]);
    const { twoFactorRequired, challenge, expiresIn } = first.json();
    expect({ twoFactorRequired, expiresIn }).toEqual({ twoFactorRequired: true, expiresIn: 600 });
    expect(first.json().access_token).toBeUndefined();
    expect(auditRows("account.device_session_created")).toEqual([]);

    const wrong = await sendCode(challenge, "000000");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe("bad_code");
    const done = await sendCode(challenge, totpCode(secret, step + 1));
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().refresh_token).toBeTruthy();
    expect(auditRows("auth.login").at(-1)).toEqual({ actor: ADMIN.email, method: "password_2fa", client: MOBILE_CLIENT_ID });

    const replay = await sendCode(challenge, totpCode(secret, step + 2));
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error).toBe("challenge_expired");
    expect(auditRows("account.device_session_created")).toHaveLength(1);
  });

  it("accepts a recovery code, and refuses a used authenticator step", async () => {
    const setup = await admin.post("/api/auth/2fa/setup", { password: ADMIN.password });
    const secret: string = setup.json().secret;
    const step = currentStep();
    const enabled = await admin.post("/api/auth/2fa/enable", { code: totpCode(secret, step) });
    const recovery: string = enabled.json().recoveryCodes[0];
    const { challenge } = (await signIn(ADMIN.email, ADMIN.password)).json();
    expect((await sendCode(challenge, totpCode(secret, step))).json().error).toBe("bad_code");
    expect((await sendCode(challenge, recovery)).statusCode).toBe(200);
  });

  it("ends the challenge after five wrong codes", async () => {
    const { secret, step } = await enableTwoFactor(admin, ADMIN.password);
    const { challenge } = (await signIn(ADMIN.email, ADMIN.password)).json();
    for (let i = 0; i < 4; i++) expect((await sendCode(challenge, "000000", { ip: `10.0.2.${i}` })).json().error).toBe("bad_code");
    const fifth = await sendCode(challenge, "000000", { ip: "10.0.2.9" });
    expect(fifth.json().error).toBe("challenge_expired");
    expect((await sendCode(challenge, totpCode(secret, step + 1), { ip: "10.0.2.10" })).json().error).toBe("challenge_expired");
  });

  it("keeps the browser and iPad challenges apart", async () => {
    const { secret, step } = await enableTwoFactor(admin, ADMIN.password);
    const { challenge } = (await signIn(ADMIN.email, ADMIN.password)).json();
    const browser = new Client(app);
    const asCookie = await browser.post("/api/auth/login/2fa", { code: totpCode(secret, step + 1) }, { cookie: `nibloft_2fa=${challenge}` });
    expect(asCookie.statusCode).toBe(401);
    expect(asCookie.json().error).toBe("challenge_expired");

    const password = await browser.post("/api/auth/login", ADMIN);
    const cookie = password.cookies.find(({ name }) => name === "nibloft_2fa")!.value;
    expect((await sendCode(cookie, totpCode(secret, step + 1))).json().error).toBe("challenge_expired");
  });

  it("refuses an account disabled while the code was being typed", async () => {
    const alice = new Client(app);
    const id = (await alice.post("/api/auth/login", MEMBER)).json().user.id;
    const { secret, step } = await enableTwoFactor(alice, MEMBER.password);
    const { challenge } = (await signIn(MEMBER.email, MEMBER.password)).json();
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
    // Disabling ends the account's sessions and its pending challenges.
    const res = await sendCode(challenge, totpCode(secret, step + 1));
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("challenge_expired");
    expect(auditRows("account.device_session_created")).toEqual([]);
  });

  it("ends pending challenges in the browser and on the iPad when the password changes", async () => {
    const { secret, step } = await enableTwoFactor(admin, ADMIN.password);
    const { challenge } = (await signIn(ADMIN.email, ADMIN.password)).json();
    const browser = new Client(app);
    const pending = await browser.post("/api/auth/login", ADMIN);
    expect(pending.json().twoFactorRequired).toBe(true);
    const cookie = pending.cookies.find(({ name }) => name === "nibloft_2fa")!.value;

    // The owner changes the password between someone's password step and code step.
    const changed = await admin.patch("/api/auth/me", { currentPassword: ADMIN.password, newPassword: "a-brand-new-password" });
    expect(changed.statusCode, changed.body).toBe(200);

    const ipad = await sendCode(challenge, totpCode(secret, step + 1));
    expect(ipad.statusCode).toBe(401);
    expect(ipad.json().error).toBe("challenge_expired");
    const web = await browser.post("/api/auth/login/2fa", { code: totpCode(secret, step + 2) }, { cookie: `nibloft_2fa=${cookie}` });
    expect(web.statusCode).toBe(401);
    expect(web.json().error).toBe("challenge_expired");
    expect(auditRows("account.device_session_created")).toEqual([]);
  });

  it("limits each address to ten code requests a minute across the browser and the iPad", async () => {
    const browser = () => app.inject({ method: "POST", url: "/api/auth/login/2fa", payload: { code: "000000" }, remoteAddress: "10.0.3.1" });
    for (let i = 0; i < 5; i++) expect((await browser()).statusCode).toBe(401);
    for (let i = 0; i < 5; i++) expect((await sendCode("A".repeat(43), "000000", { ip: "10.0.3.1" })).statusCode).toBe(401);
    expect((await sendCode("A".repeat(43), "000000", { ip: "10.0.3.1" })).statusCode).toBe(429);
    expect((await browser()).statusCode).toBe(429);
    expect((await sendCode("A".repeat(43), "000000", { ip: "10.0.3.2" })).statusCode).toBe(401);
  });

  it("locks the code step after ten wrong codes for the account, across the browser and the iPad", async () => {
    const { secret, step } = await enableTwoFactor(admin, ADMIN.password);
    let ip = 0;
    const next = () => `10.0.4.${ip++}`;
    // Five wrong codes on an iPad challenge end it.
    const first = (await signIn(ADMIN.email, ADMIN.password, { ip: next() })).json().challenge;
    for (let i = 0; i < 5; i++) expect((await sendCode(first, "000000", { ip: next() })).statusCode).toBe(401);
    // Five more on a browser challenge.
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: ADMIN, remoteAddress: next() });
    const cookie = `nibloft_2fa=${login.cookies.find(({ name }) => name === "nibloft_2fa")!.value}`;
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({ method: "POST", url: "/api/auth/login/2fa", payload: { code: "000000" }, headers: { cookie }, remoteAddress: next() });
      expect(res.statusCode).toBe(401);
    }
    // A fresh challenge does not reset the count: even the right code is refused until the window passes.
    const fresh = (await signIn(ADMIN.email, ADMIN.password, { ip: next() })).json().challenge;
    const locked = await sendCode(fresh, totpCode(secret, step + 1), { ip: next() });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe("too_many_requests");
    const relogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: ADMIN, remoteAddress: next() });
    const freshCookie = `nibloft_2fa=${relogin.cookies.find(({ name }) => name === "nibloft_2fa")!.value}`;
    const lockedBrowser = await app.inject({
      method: "POST",
      url: "/api/auth/login/2fa",
      payload: { code: totpCode(secret, step + 1) },
      headers: { cookie: freshCookie },
      remoteAddress: next(),
    });
    expect(lockedBrowser.statusCode).toBe(429);
    expect(auditRows("account.device_session_created")).toEqual([]);
  });

  it("does not count right codes against the account", async () => {
    const setup = await admin.post("/api/auth/2fa/setup", { password: ADMIN.password });
    const step = currentStep();
    const enabled = await admin.post("/api/auth/2fa/enable", { code: totpCode(setup.json().secret, step) });
    const codes: string[] = [totpCode(setup.json().secret, step + 1), ...enabled.json().recoveryCodes];
    expect(codes.length).toBeGreaterThan(10);
    for (const [i, code] of codes.entries()) {
      const { challenge } = (await signIn(ADMIN.email, ADMIN.password, { ip: `10.0.5.${i}` })).json();
      expect((await sendCode(challenge, code, { ip: `10.0.5.${i}` })).statusCode).toBe(200);
    }
  });
});

describe("apple-app-site-association", () => {
  it("is absent unless the operator lists apps", async () => {
    expect((await new Client(app).get("/.well-known/apple-app-site-association")).statusCode).toBe(404);
  });

  it("lists only web credentials for the configured apps", async () => {
    const hosted = await makeApp(undefined, { APPLE_WEBCREDENTIALS_APP_IDS: "ABCDE12345.com.nibloft.app" });
    try {
      const res = await new Client(hosted).get("/.well-known/apple-app-site-association");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
      expect(res.json()).toEqual({ webcredentials: { apps: ["ABCDE12345.com.nibloft.app"] } });
    } finally {
      await hosted.close();
      hosted.db.$client.close();
    }
  });
});
