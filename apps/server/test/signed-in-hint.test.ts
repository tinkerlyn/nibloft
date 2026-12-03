import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { loadConfig } from "../src/config.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// The landing page (nibloft.com) reads nibloft_signed_in=1 to offer "Open workspace" instead of "Log in".
const HINT_ENV = { APP_URL: "https://app.nibloft.com", SESSION_HINT_COOKIE_DOMAIN: "nibloft.com" };
const THIRTY_DAYS = 30 * 24 * 3600;

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

const hint = (res: LightMyRequestResponse) => res.cookies.find((c) => c.name === "nibloft_signed_in");

function expectHintSet(res: LightMyRequestResponse, maxAge = THIRTY_DAYS) {
  const c = hint(res);
  expect(c).toMatchObject({ value: "1", domain: "nibloft.com", path: "/", secure: true, sameSite: "Lax", maxAge });
  // Readable by the landing page's script: not HttpOnly.
  expect(c!.httpOnly).toBeFalsy();
  // It never carries the session, nor anything else.
  const header = ([] as string[]).concat(res.headers["set-cookie"] ?? []).find((h) => h.startsWith("nibloft_signed_in="))!;
  const session = res.cookies.find((k) => k.name === "nibloft_session")?.value;
  expect(header.split(";")[0]).toBe("nibloft_signed_in=1");
  if (session) expect(header).not.toContain(session);
}

function expectHintCleared(res: LightMyRequestResponse) {
  const c = hint(res);
  expect(c).toMatchObject({ value: "", domain: "nibloft.com", path: "/" });
  expect(c!.expires!.getTime()).toBeLessThan(Date.now());
}

describe("signed-in hint cookie", () => {
  it("isn't set without SESSION_HINT_COOKIE_DOMAIN", async () => {
    app = await makeApp();
    const setup = await new Client(app).post("/api/setup", ADMIN);
    expect(setup.statusCode).toBe(200);
    expect(hint(setup)).toBeUndefined();
    const login = await new Client(app).post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect(hint(login)).toBeUndefined();
    const stale = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: "nibloft_session=gone; nibloft_signed_in=1" } });
    expect(hint(stale)).toBeUndefined();
  });

  it("must be set on APP_URL's own domain", () => {
    expect(loadConfig(HINT_ENV).sessionHintCookieDomain).toBe("nibloft.com");
    expect(loadConfig({ ...HINT_ENV, SESSION_HINT_COOKIE_DOMAIN: ".Nibloft.com" }).sessionHintCookieDomain).toBe("nibloft.com");
    expect(loadConfig({ ...HINT_ENV, SESSION_HINT_COOKIE_DOMAIN: "app.nibloft.com" }).sessionHintCookieDomain).toBe("app.nibloft.com");
    expect(loadConfig({ APP_URL: "https://app.nibloft.com" }).sessionHintCookieDomain).toBeNull();
    expect(() => loadConfig({ ...HINT_ENV, SESSION_HINT_COOKIE_DOMAIN: "example.com" })).toThrow("SESSION_HINT_COOKIE_DOMAIN");
    expect(() => loadConfig({ ...HINT_ENV, SESSION_HINT_COOKIE_DOMAIN: "ibloft.com" })).toThrow("SESSION_HINT_COOKIE_DOMAIN");
    expect(() => loadConfig({ ...HINT_ENV, SESSION_HINT_COOKIE_DOMAIN: "nibloft.com; path=/" })).toThrow("SESSION_HINT_COOKIE_DOMAIN");
  });

  it("is set by the first administrator's setup and a password sign-in, and cleared on sign-out", async () => {
    app = await makeApp(undefined, HINT_ENV);
    const setup = await new Client(app).post("/api/setup", ADMIN);
    expect(setup.statusCode).toBe(200);
    expectHintSet(setup);

    const c = new Client(app);
    const login = await c.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect(login.statusCode).toBe(200);
    expectHintSet(login);

    // Ordinary requests with a good session leave it alone.
    expect(hint(await c.get("/api/auth/me"))).toBeUndefined();

    const logout = await c.post("/api/auth/logout");
    expectHintCleared(logout);
    expect(logout.cookies.find((k) => k.name === "nibloft_session")?.value).toBe("");
  });

  it("is set when an invitation is accepted", async () => {
    app = await makeApp(undefined, HINT_ENV);
    const admin = await setupAdmin(app);
    const token = (await admin.post("/api/admin/invitations", { role: "member" })).json().url.split("/invite/")[1];
    const res = await new Client(app).post(`/api/invitations/${token}/accept`, {
      name: "Alice",
      email: "alice@example.com",
      password: "alice-password",
      locale: "en",
    });
    expect(res.statusCode).toBe(200);
    expectHintSet(res);
  });

  it("waits for the authenticator code when two-factor sign-in is on", async () => {
    app = await makeApp(undefined, HINT_ENV);
    const admin = await setupAdmin(app);
    const { secret } = (await admin.post("/api/auth/2fa/setup", { password: ADMIN.password })).json();
    expect((await admin.post("/api/auth/2fa/enable", { code: totpCode(secret, currentStep()) })).statusCode).toBe(200);

    const c = new Client(app);
    const first = await c.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect(first.json()).toEqual({ twoFactorRequired: true });
    expect(hint(first)).toBeUndefined();
    const challenge = first.cookies.find((k) => k.name === "nibloft_2fa")!.value;
    const second = await c.post("/api/auth/login/2fa", { code: totpCode(secret, currentStep() + 1) }, { cookie: `nibloft_2fa=${challenge}` });
    expect(second.statusCode).toBe(200);
    expectHintSet(second);
  });

  it("is cleared when the session cookie is no longer valid, or missing", async () => {
    app = await makeApp(undefined, HINT_ENV);
    await setupAdmin(app);
    // Signed out elsewhere, expired, or made up: the hint goes, whatever the request.
    const gone = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: "nibloft_session=not-a-session; nibloft_signed_in=1" } });
    expect(gone.statusCode).toBe(401);
    expectHintCleared(gone);
    const page = await app.inject({ method: "GET", url: "/", headers: { cookie: "nibloft_session=not-a-session" } });
    expectHintCleared(page);
    // The hint alone, without a session.
    expectHintCleared(await app.inject({ method: "GET", url: "/api/health", headers: { cookie: "nibloft_signed_in=1" } }));
    // Visitors with neither get no cookie.
    expect((await app.inject({ method: "GET", url: "/api/health" })).headers["set-cookie"]).toBeUndefined();
  });

  it("is cleared when a disabled account's session comes back", async () => {
    app = await makeApp(undefined, HINT_ENV);
    const admin = await setupAdmin(app);
    const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const id = await alice.id();
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
    const res = await alice.get("/api/auth/me");
    expect(res.statusCode).toBe(401);
    expectHintCleared(res);
  });

  it("is cleared when the account is deleted", async () => {
    app = await makeApp(undefined, HINT_ENV);
    const admin = await setupAdmin(app);
    const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const res = await alice.request("DELETE", "/api/auth/me", { password: "alice-password" });
    expect(res.statusCode).toBe(200);
    expectHintCleared(res);
  });
});
