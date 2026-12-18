import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { DESKTOP_CLIENT_ID, desktopRedirectPort } from "@nibloft/shared";
import { auditEvents, sessions, users } from "../src/db/schema.js";
import { browserApproval } from "../src/auth/browser-approval.js";
import { browserSessionCredential } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import { DESKTOP_CODE_MS, DESKTOP_MAX_CODES, DESKTOP_MAX_CODES_PER_USER, DesktopCodes } from "../src/routes/desktop-sign-in.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { approveDevice, bearer, exchangeDevice, signInDevice } from "./mobile-session-helpers.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

const ORIGIN = "http://localhost:3000";
const REDIRECT = "http://127.0.0.1:53682/callback";
const VERIFIER = randomBytes(32).toString("base64url");
const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

const approval = {
  clientId: DESKTOP_CLIENT_ID,
  redirectUri: REDIRECT,
  responseType: "code",
  codeChallengeMethod: "S256",
  codeChallenge: challenge(VERIFIER),
  state: "desktop-state-123",
  deviceName: "Alice's laptop",
  platform: "darwin",
  appVersion: "0.3.0",
  decision: "allow",
};

let app: FastifyInstance;
let admin: Client;
let alice: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  anon = new Client(app);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.close();
});

function authorize(browser: Client, data: Record<string, unknown> = {}, headers: Record<string, string> = { origin: ORIGIN }) {
  return browser.post("/api/auth/desktop/authorize", { ...approval, ...data }, headers);
}

async function approve(browser: Client = alice, data: Record<string, unknown> = {}) {
  const res = await authorize(browser, data);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  return new URL(res.json().redirectUrl);
}

/** What the desktop app's main process sends: no Origin, JSON, its own cookie jar (here: none). */
function exchange(code: string | null, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return app.inject({
    method: "POST",
    url: "/api/auth/desktop/token",
    payload: { code, codeVerifier: VERIFIER, redirectUri: REDIRECT, ...extra },
    headers,
  });
}

function sessionCookie(res: Awaited<ReturnType<typeof exchange>>) {
  return res.cookies.find((c) => c.name === "nibloft_session");
}

async function me(cookie: string) {
  return app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: `nibloft_session=${cookie}` } });
}

function sessionRow(token: string) {
  return app.db
    .select()
    .from(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .get()!;
}

function tokenOf(client: Client) {
  return client.cookie.replace(/^nibloft_session=/, "");
}

/** Approves from `browser`, exchanges, and returns a client holding the app's new session. */
async function signInApp(browser: Client) {
  const code = (await approve(browser)).searchParams.get("code");
  const res = await exchange(code);
  expect(res.statusCode, res.body).toBe(200);
  const client = new Client(app);
  client.cookie = `nibloft_session=${sessionCookie(res)!.value}`;
  return client;
}

function audits(action: string) {
  return app.db
    .select()
    .from(auditEvents)
    .all()
    .filter((e) => e.action === action);
}

describe("the return address", () => {
  it.each(["http://127.0.0.1:1024/callback", "http://127.0.0.1:53682/callback", "http://127.0.0.1:65535/callback"])("accepts %s", (uri) => {
    expect(desktopRedirectPort(uri)).not.toBeNull();
  });

  it.each([
    "http://localhost:53682/callback",
    "http://[::1]:53682/callback",
    "https://127.0.0.1:53682/callback",
    "http://127.0.0.1:53682/other",
    "http://127.0.0.1:53682/callback/",
    "http://127.0.0.1:53682/Callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:0/callback",
    "http://127.0.0.1:80/callback",
    "http://127.0.0.1:1023/callback",
    "http://127.0.0.1:65536/callback",
    "http://127.0.0.1:99999/callback",
    "http://127.0.0.1:053682/callback",
    "http://user@127.0.0.1:53682/callback",
    "http://user:pw@127.0.0.1:53682/callback",
    "http://127.0.0.1:53682/callback?x=1",
    "http://127.0.0.1:53682/callback?",
    "http://127.0.0.1:53682/callback#frag",
    "http://127.0.0.1:53682/callback#",
    "http://127.0.0.1:53682/callback ",
    " http://127.0.0.1:53682/callback",
    "http://127.0.0.1:53682/callback\n",
    "http://127.0.0.1:53682/%63allback",
    "http://127.0.0.1:53682/./callback",
    "http://127.0.0.1:53682//callback",
    "http://127.1:53682/callback",
    "http://2130706433:53682/callback",
    "http://127.0.0.2:53682/callback",
    "http://127.0.0.1.:53682/callback",
    "http://127.0.0.1:53682@evil.example/callback",
    "http://evil.example#@127.0.0.1:53682/callback",
    "HTTP://127.0.0.1:53682/callback",
    "http:/127.0.0.1:53682/callback",
    "http://127.0.0.1:53682\\callback",
    "nibloft://127.0.0.1:53682/callback",
    "",
  ])("refuses %j", async (uri) => {
    expect(desktopRedirectPort(uri)).toBeNull();
    const res = await authorize(alice, { redirectUri: uri });
    expect(res.statusCode, res.body).toBe(400);
  });

  it("refuses non-strings", () => {
    for (const value of [null, undefined, 53682, {}, ["http://127.0.0.1:53682/callback"]]) expect(desktopRedirectPort(value)).toBeNull();
  });
});

describe("approval in the browser", () => {
  it("sends the browser back to the app with a code, the state and the issuer", async () => {
    const back = await approve();
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe(approval.state);
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("code")).toMatch(/^ndc_[A-Za-z0-9_-]{43}$/);
    expect(back.searchParams.get("error")).toBeNull();
  });

  it("sends a refusal back without a code", async () => {
    const back = await approve(alice, { decision: "deny" });
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe(approval.state);
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("needs the browser's own session cookie", async () => {
    expect((await authorize(anon)).statusCode).toBe(401);
    const token = (await alice.post("/api/tokens", { name: "Script", workspaceIds: [await alice.personalWorkspace()], readOnly: false })).json().token;
    const withToken = await app.inject({
      method: "POST",
      url: "/api/auth/desktop/authorize",
      payload: approval,
      headers: { authorization: `Bearer ${token}`, origin: ORIGIN },
    });
    expect([401, 403]).toContain(withToken.statusCode);
    // A token alongside the cookie doesn't count as the cookie.
    const both = await alice.post("/api/auth/desktop/authorize", approval, { authorization: `Bearer ${token}`, origin: ORIGIN });
    expect([401, 403]).toContain(both.statusCode);
  });

  it("refuses the iPad's credentials", async () => {
    const pair = await signInDevice(anon, alice);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/desktop/authorize",
      payload: approval,
      headers: { ...bearer(pair.access_token), origin: ORIGIN },
    });
    expect([401, 403, 404]).toContain(res.statusCode);
    expect(res.json().redirectUrl).toBeUndefined();
  });

  it("refuses requests from other sites and anything but JSON", async () => {
    const cross = await authorize(alice, {}, { origin: "https://evil.example" });
    expect(cross.statusCode).toBe(403);
    expect(cross.json().error).toBe("bad_origin");
    const form = await alice.request("POST", "/api/auth/desktop/authorize", new URLSearchParams(approval).toString(), {
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
    });
    expect(form.statusCode).toBe(415);
    const text = await alice.request("POST", "/api/auth/desktop/authorize", JSON.stringify(approval), { "content-type": "text/plain", origin: ORIGIN });
    expect(text.statusCode).toBe(415);
  });

  it("refuses other clients and bad parameters", async () => {
    expect((await authorize(alice, { clientId: "nibloft-ipad" })).statusCode).toBe(400);
    expect((await authorize(alice, { codeChallengeMethod: "plain" })).statusCode).toBe(400);
    expect((await authorize(alice, { codeChallenge: "short" })).statusCode).toBe(400);
    expect((await authorize(alice, { state: "" })).statusCode).toBe(400);
    expect((await authorize(alice, { deviceName: "a\u202Eb" })).statusCode).toBe(400);
  });
});

describe("exchanging the code", () => {
  it("signs the app in with an ordinary session cookie", async () => {
    const code = (await approve()).searchParams.get("code");
    const res = await exchange(code);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers["cache-control"]).toBe("no-store");
    const cookie = sessionCookie(res)!;
    expect(cookie).toMatchObject({ path: "/", httpOnly: true, sameSite: "Lax" });
    expect(cookie.domain).toBeUndefined();
    expect(cookie.secure).toBeFalsy();
    const days = (new Date(cookie.expires!).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect((await me(cookie.value)).json().user.email).toBe("alice@example.com");
    const row = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashToken(cookie.value)))
      .get()!;
    expect(row.authSource).toBe("local");
    const login = audits("auth.login").at(-1)!;
    expect(login.details).toMatchObject({ method: "desktop_browser", client: DESKTOP_CLIENT_ID, device: approval.deviceName, platform: "darwin" });
  });

  it("gives a session with no recorded source to the app with no source, and the policy treats both the same", async () => {
    const browserToken = tokenOf(alice);
    // A session from before the source was recorded.
    app.db
      .update(sessions)
      .set({ authSource: null })
      .where(eq(sessions.tokenHash, hashToken(browserToken)))
      .run();
    const code = (await approve()).searchParams.get("code");
    const res = await exchange(code);
    expect(res.statusCode, res.body).toBe(200);
    const appToken = sessionCookie(res)!.value;
    expect(sessionRow(appToken).authSource).toBeNull();

    const policyFor = (token: string) =>
      browserApproval({ server: app } as never, browserSessionCredential(app.db, hashToken(token))!, Date.now(), {
        localExpiresAt: Date.now() + 1000,
        ssoHours: (sso) => sso.sessionHours,
      });
    const expectSame = (granted: boolean) => {
      const original = policyFor(browserToken);
      const copy = policyFor(appToken);
      expect(copy === null).toBe(original === null);
      expect(original !== null).toBe(granted);
      expect(copy?.ssoIssuer).toBe(original?.ssoIssuer);
    };
    expectSame(true);
    // Once the account is linked to single sign-on, neither is approved: the copy is not relabelled as a password session.
    app.db
      .update(users)
      .set({ ssoSubject: "alice-sub" })
      .where(eq(users.id, await alice.id()))
      .run();
    expectSame(false);
  });

  it("works once: a second use ends the session the first one made", async () => {
    const code = (await approve()).searchParams.get("code");
    const first = sessionCookie(await exchange(code))!;
    expect((await me(first.value)).statusCode).toBe(200);
    const again = await exchange(code);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("code_reused");
    expect(sessionCookie(again)).toBeUndefined();
    expect((await me(first.value)).statusCode).toBe(401);
    expect(audits("auth.login_failed").at(-1)!.details).toMatchObject({ method: "desktop_browser", reason: "code_reused", sessionEnded: true });
    expect((await exchange(code)).json().error).toBe("code_reused");
  });

  it("refuses a wrong verifier, return address or code, without using the code up", async () => {
    const code = (await approve()).searchParams.get("code");
    for (const extra of [
      { codeVerifier: randomBytes(32).toString("base64url") },
      { redirectUri: "http://127.0.0.1:53683/callback" },
      { code: code + "x" },
      { code: "ndc_" + randomBytes(32).toString("base64url") },
    ]) {
      const res = await exchange(code, extra);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("invalid_code");
      expect(sessionCookie(res)).toBeUndefined();
    }
    expect((await exchange(code)).statusCode).toBe(200);
  });

  it("refuses malformed requests, other sites and anything but JSON", async () => {
    const code = (await approve()).searchParams.get("code");
    expect((await exchange(code, { codeVerifier: "short" })).json().error).toBe("invalid_input");
    expect((await exchange(null)).statusCode).toBe(400);
    const cross = await exchange(code, {}, { origin: "https://evil.example" });
    expect(cross.statusCode).toBe(403);
    expect(sessionCookie(cross)).toBeUndefined();
    const nullOrigin = await exchange(code, {}, { origin: "null" });
    expect(nullOrigin.statusCode).toBe(403);
    const form = await app.inject({
      method: "POST",
      url: "/api/auth/desktop/token",
      payload: new URLSearchParams({ code: code!, codeVerifier: VERIFIER, redirectUri: REDIRECT }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form.statusCode).toBe(415);
    // Still unused: the refused requests did nothing.
    expect((await exchange(code)).statusCode).toBe(200);
  });

  it("accepts the server's own origin", async () => {
    const code = (await approve()).searchParams.get("code");
    expect((await exchange(code, {}, { origin: ORIGIN })).statusCode).toBe(200);
  });

  it("never makes a session fresher or longer-lived than the one that approved it, however often it is chained", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const original = sessionRow(tokenOf(alice));
    let approver = alice;
    for (let step = 1; step <= 3; step++) {
      vi.setSystemTime(Date.now() + 5 * 86_400_000);
      approver = await signInApp(approver);
      const row = sessionRow(tokenOf(approver));
      expect(row.createdAt.getTime(), `step ${step}`).toBe(original.createdAt.getTime());
      expect(row.expiresAt.getTime(), `step ${step}`).toBe(original.expiresAt.getTime());
      expect((await me(tokenOf(approver))).statusCode).toBe(200);
    }
    // When the password sign-in's 30 days are over, so is every session made from it.
    vi.setSystemTime(original.expiresAt.getTime() + 1000);
    expect((await me(tokenOf(approver))).statusCode).toBe(401);
    expect((await authorize(approver)).statusCode).toBe(401);
  });

  it("ends exactly when the approving session ends, not a millisecond later, on a running clock", async () => {
    const original = sessionRow(tokenOf(alice));
    let approver = alice;
    for (let step = 1; step <= 3; step++) {
      approver = await signInApp(approver);
      const row = sessionRow(tokenOf(approver));
      expect(row.expiresAt.getTime(), `step ${step}`).toBe(original.expiresAt.getTime());
      expect(row.createdAt.getTime(), `step ${step}`).toBe(original.createdAt.getTime());
    }
  });

  it("expires after two minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const code = (await approve()).searchParams.get("code");
    vi.setSystemTime(Date.now() + DESKTOP_CODE_MS + 1);
    const res = await exchange(code);
    expect(res.json().error).toBe("invalid_code");
  });

  it("needs the approving browser session to still be there", async () => {
    const code = (await approve()).searchParams.get("code");
    expect((await alice.post("/api/auth/logout", {}, { origin: ORIGIN })).statusCode).toBe(200);
    const res = await exchange(code);
    expect(res.json().error).toBe("session_revoked");
  });

  it("refuses an account disabled meanwhile", async () => {
    const code = (await approve()).searchParams.get("code");
    expect((await admin.patch(`/api/admin/users/${await alice.id()}`, { disabled: true })).statusCode).toBe(200);
    expect((await exchange(code)).json().error).toBe("session_revoked");
  });
});

describe("code storage", () => {
  const pending = (userId: string, now: number) => ({
    userId,
    browserSessionHash: "h",
    redirectUri: REDIRECT,
    codeChallenge: "c",
    deviceName: "d",
    platform: null,
    createdAt: now,
    expiresAt: now + DESKTOP_CODE_MS,
    sessionHash: null,
  });

  it("keeps a few codes per account, dropping the oldest", () => {
    const codes = new DesktopCodes();
    for (let i = 0; i < DESKTOP_MAX_CODES_PER_USER + 3; i++) expect(codes.add(`code-${i}`, pending("u1", 1000), 1000)).toBe(true);
    expect(codes.size).toBe(DESKTOP_MAX_CODES_PER_USER);
    expect(codes.get("code-0")).toBeUndefined();
    expect(codes.get(`code-${DESKTOP_MAX_CODES_PER_USER + 2}`)).toBeDefined();
  });

  it("refuses new codes when full, until old ones expire", () => {
    const codes = new DesktopCodes();
    for (let i = 0; i < DESKTOP_MAX_CODES; i++) expect(codes.add(`code-${i}`, pending(`u${i}`, 1000), 1000)).toBe(true);
    expect(codes.add("one-more", pending("someone", 1000), 1000)).toBe(false);
    expect(codes.add("later", pending("someone", 1000 + DESKTOP_CODE_MS), 1000 + DESKTOP_CODE_MS)).toBe(true);
    expect(codes.size).toBe(1);
  });

  it("counts used codes toward an account's share, dropping its oldest used ones before any waiting one", () => {
    const codes = new DesktopCodes();
    for (let i = 0; i < DESKTOP_MAX_CODES_PER_USER; i++) {
      codes.add(`code-${i}`, pending("u1", 1000 + i), 1000 + i);
      if (i < 3) codes.get(`code-${i}`)!.sessionHash = `session-${i}`;
    }
    expect(codes.add("new", pending("u1", 2000), 2000)).toBe(true);
    expect(codes.size).toBe(DESKTOP_MAX_CODES_PER_USER);
    expect(codes.get("code-0")).toBeUndefined();
    for (const kept of ["code-1", "code-2", "code-3", "code-4", "new"]) expect(codes.get(kept), kept).toBeDefined();
  });

  it("can't be filled by one account, nor touch another account's codes", () => {
    const codes = new DesktopCodes();
    expect(codes.add("bob-waiting", pending("bob", 1000), 1000)).toBe(true);
    expect(codes.add("bob-used", pending("bob", 1000), 1000)).toBe(true);
    codes.get("bob-used")!.sessionHash = "bob-session";
    for (let i = 0; i < 3 * DESKTOP_MAX_CODES; i++) {
      const now = 1000 + i;
      expect(codes.add(`alice-${i}`, pending("alice", now), now)).toBe(true);
      codes.get(`alice-${i}`)!.sessionHash = `alice-session-${i}`;
    }
    expect(codes.size).toBe(DESKTOP_MAX_CODES_PER_USER + 2);
    expect(codes.get("bob-waiting")).toBeDefined();
    expect(codes.get("bob-used")!.sessionHash).toBe("bob-session");
    expect(codes.add("carol", pending("carol", 5000), 5000)).toBe(true);
  });

  it("keeps working for others while one account signs in over and over", async () => {
    let size = 0;
    const add = DesktopCodes.prototype.add;
    vi.spyOn(DesktopCodes.prototype, "add").mockImplementation(function (this: DesktopCodes, ...args) {
      const stored = add.apply(this, args);
      size = this.size;
      return stored;
    });
    for (let i = 0; i < 12; i++) await signInApp(alice);
    expect(size).toBeLessThanOrEqual(DESKTOP_MAX_CODES_PER_USER);
    const desktop = await signInApp(admin);
    expect((await me(tokenOf(desktop))).json().user.email).not.toBe("alice@example.com");
  });

  it("answers 503 when full", async () => {
    vi.spyOn(DesktopCodes.prototype, "add").mockReturnValue(false);
    const res = await authorize(alice);
    expect(res.statusCode).toBe(503);
  });
});

describe("rate limits", () => {
  it("limits both endpoints to 30 requests a minute", async () => {
    for (const url of ["/api/auth/desktop/authorize", "/api/auth/desktop/token"]) {
      let last = 0;
      for (let i = 0; i < 31; i++) {
        last = (await app.inject({ method: "POST", url, payload: {}, remoteAddress: "10.9.9.9" })).statusCode;
      }
      expect(last, url).toBe(429);
    }
  });
});

describe("with single sign-on", () => {
  let idp: FakeOidc;
  beforeEach(async () => {
    idp = await startFakeOidc();
    const res = await admin.put("/api/admin/sso", {
      label: "Microsoft",
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      sessionHours: 12,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await admin.patch(`/api/admin/users/${await alice.id()}`, { email: "alice@example.com" })).statusCode).toBe(200);
    expect(
      (await admin.put("/api/admin/sso", { label: "Microsoft", issuer: idp.issuer, clientId: idp.clientId, sessionHours: 12, linkByEmail: true })).statusCode,
    ).toBe(200);
  });
  afterEach(async () => {
    await idp.close();
  });

  async function ssoBrowser() {
    const start = await app.inject({ method: "GET", url: "/api/auth/sso/start" });
    const state = start.cookies.find((c) => c.name === "nibloft_sso")!;
    const back = idp.authorize(start.headers.location as string, { sub: "alice-sub", email: "alice@example.com", email_verified: true });
    const res = await app.inject({ method: "GET", url: `/api/auth/sso/callback?${back}`, headers: { cookie: `nibloft_sso=${state.value}` } });
    const session = res.cookies.find((c) => c.name === "nibloft_session")!;
    expect(session, res.headers.location as string).toBeDefined();
    const client = new Client(app);
    client.cookie = `nibloft_session=${session.value}`;
    return client;
  }

  it("gives the app a session that ends where the browser's SSO allowance ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const browser = await ssoBrowser();
    const signedInAt = Date.now();
    vi.setSystemTime(signedInAt + 2 * 3600_000);
    const code = (await approve(browser)).searchParams.get("code");
    const cookie = sessionCookie(await exchange(code))!;
    const row = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashToken(cookie.value)))
      .get()!;
    expect(row.authSource).toBe(idp.issuer);
    const end = row.expiresAt.getTime();
    expect(Math.abs(end - (signedInAt + 12 * 3600_000))).toBeLessThan(5000);
    expect(Math.abs(new Date(cookie.expires!).getTime() - end)).toBeLessThan(2000);
  });

  it("never extends the SSO sign-in by chaining approvals from the app's own sessions", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const browser = await ssoBrowser();
    const original = sessionRow(tokenOf(browser));
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    const first = await signInApp(browser);
    vi.setSystemTime(Date.now() + 5 * 3600_000);
    const second = await signInApp(first);
    vi.setSystemTime(Date.now() + 4 * 3600_000);
    const third = await signInApp(second);
    for (const [name, client] of Object.entries({ first, second, third })) {
      const row = sessionRow(tokenOf(client));
      expect(row.createdAt.getTime(), name).toBe(original.createdAt.getTime());
      expect(row.expiresAt.getTime(), name).toBeLessThanOrEqual(original.expiresAt.getTime());
      expect(row.authSource, name).toBe(idp.issuer);
    }
    // 13 hours after the only sign-in at the provider: the 12 hours are over for all of them.
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    expect((await me(tokenOf(third))).statusCode).toBe(401);
    expect((await authorize(third)).statusCode).toBe(401);
  });

  it("gives the iPad the same lifetime from the app's session as from the browser session behind it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const browser = await ssoBrowser();
    vi.setSystemTime(Date.now() + 3 * 3600_000);
    const desktop = await signInApp(browser);
    vi.setSystemTime(Date.now() + 3 * 3600_000);
    const lifetime = async (approver: Client) => {
      const tokens = await signInDevice(new Client(app), approver);
      const res = await app.inject({ method: "GET", url: "/api/mobile/v1/sessions/current", headers: bearer(tokens.access_token) });
      expect(res.statusCode, res.body).toBe(200);
      return new Date(res.json().session.absoluteExpiresAt).getTime();
    };
    const fromBrowser = await lifetime(browser);
    expect(await lifetime(desktop)).toBe(fromBrowser);
    expect(Math.abs(fromBrowser - (sessionRow(tokenOf(browser)).createdAt.getTime() + 12 * 3600_000))).toBeLessThan(1000);
  });

  it("gives a password session left over from before passwords were turned off nothing past its own end", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    expect(
      (
        await admin.put("/api/admin/sso", {
          label: "Microsoft",
          issuer: idp.issuer,
          clientId: idp.clientId,
          sessionHours: 12,
          linkByEmail: true,
          passwordLogin: false,
        })
      ).statusCode,
    ).toBe(200);
    const original = sessionRow(tokenOf(alice));
    expect(original.authSource).toBe("local");
    vi.setSystemTime(Date.now() + 20 * 86_400_000);
    const first = await signInApp(alice);
    vi.setSystemTime(Date.now() + 5 * 86_400_000);
    for (const client of [first, await signInApp(first)]) {
      const row = sessionRow(tokenOf(client));
      expect(row.expiresAt.getTime()).toBe(original.expiresAt.getTime());
      expect(row.createdAt.getTime()).toBe(original.createdAt.getTime());
    }
  });

  it("refuses an SSO session past its allowance, or from a provider replaced since", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const browser = await ssoBrowser();
    expect(
      (await admin.put("/api/admin/sso", { label: "Microsoft", issuer: idp.issuer, clientId: idp.clientId, sessionHours: 1, linkByEmail: true })).statusCode,
    ).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    const stale = await authorize(browser);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe("browser_sign_in_required");
    expect(stale.json().message).toBe("Déconnectez-vous de ce navigateur, puis reconnectez-vous pour connecter l'app de bureau.");

    const fresh = await ssoBrowser();
    const code = (await approve(fresh)).searchParams.get("code");
    expect(
      (await admin.put("/api/admin/sso", { label: "Other", issuer: idp.issuer, clientId: "another-client", clientSecret: "s", sessionHours: 1 })).statusCode,
    ).toBe(200);
    expect((await authorize(fresh)).statusCode).toBe(409);
    expect((await exchange(code)).json().error).toBe("session_expired");
  });
});

describe("the iPad's sign-in is unchanged", () => {
  it("still approves and exchanges with the shared policy", async () => {
    const back = await approveDevice(alice);
    const res = await exchangeDevice(anon, back.searchParams.get("code"));
    expect(res.statusCode, res.body).toBe(200);
  });
});
