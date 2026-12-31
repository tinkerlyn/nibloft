import { mobileCommandSchema, type MobileStepUpActionClass } from "@nibloft/shared";
import { Writable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import QRCode from "qrcode";
import * as branding from "../src/branding.js";
import * as images from "../src/images.js";
import { revokeDevices } from "../src/mobile/sessions/store.js";
import { hashToken } from "../src/auth/tokens.js";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { apiTokens, auditEvents, passkeys, ssoIdentities, teamMembers, teams, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { s256 } from "../src/oauth.js";
import { avatarsDir, createUser } from "../src/users.js";
import { admittedAccountAdmin, inventory } from "./account-admin-inventory.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { approval, bearer, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";
import { startFakeOidc } from "./oidc-fake.js";

const ACCOUNT = "/api/mobile/v1/account";
const STEP = ACCOUNT + "/step-up";
const memberInput = { name: "Member", email: "member@example.test", password: "member-password", locale: "en" };
const ownerInput = { ...memberInput, name: "Owner", email: "owner@example.test" };
const guestInput = { ...memberInput, name: "Guest", email: "guest@example.test" };
const stepInput = {
  redirectUri: REDIRECT,
  state: "step-state",
  codeChallengeMethod: "S256",
  codeChallenge: s256(VERIFIER),
  actionClass: "account-security" as MobileStepUpActionClass,
};

let app: FastifyInstance;
let admin: Client;
let anon: Client;

const uuid = (time: number) => {
  const hex = time.toString(16).padStart(12, "0");
  const id = randomUUID();
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${id.slice(15)}`;
};

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

function device(token: TokenPair, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return anon.request(method, url, body, { ...bearer(token.access_token), ...headers });
}

function expectStatus(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  return response;
}

function expectError(response: LightMyRequestResponse, status: number, error: string) {
  expect(expectStatus(response, status).json().error).toBe(error);
}

async function deviceId(token: TokenPair) {
  return (await device(token, "GET", PATH + "/current")).json().session.id as string;
}

class Browser {
  #cookies = new Map<string, string>();

  constructor(browser?: Client) {
    if (browser?.cookie) this.#cookies.set("nibloft_session", browser.cookie.slice("nibloft_session=".length));
  }

  async send(method: "GET" | "POST", url: string, payload?: object, origin = ORIGIN) {
    const cookie = Array.from(this.#cookies, ([name, value]) => `${name}=${value}`).join("; ");
    const response = await app.inject({ method, url, payload, headers: { cookie, origin } });
    for (const { name, value } of response.cookies) {
      if (value) this.#cookies.set(name, value);
      else this.#cookies.delete(name);
    }
    return response;
  }

  step(flow: string, action: "details" | "sign-in" | "approve" | "cancel") {
    return this.send("POST", STEP + "/browser", { flow, action });
  }
}

async function start(token: TokenPair, input = stepInput) {
  const begin = expectStatus(await device(token, "POST", STEP + "/start", input), 200);
  expect(begin.headers["cache-control"]).toBe("no-store");
  const url = new URL(begin.json().authorizationUrl);
  expect(url.origin).toBe(ORIGIN);
  expect(url.pathname).toBe("/oauth/mobile-step-up");
  return url.searchParams.get("flow")!;
}

async function browserCode(token: TokenPair, credentials = ADMIN, actionClass = stepInput.actionClass) {
  const flow = await start(token, { ...stepInput, actionClass });
  const browser = new Browser();
  expectStatus(await browser.step(flow, "sign-in"), 200);
  expectStatus(await browser.send("POST", "/api/auth/login", { email: credentials.email, password: credentials.password }), 200);
  const approved = expectStatus(await browser.step(flow, "approve"), 200);
  const callback = new URL(approved.json().redirectUrl);
  expect(callback.origin + callback.pathname).toBe(REDIRECT);
  expect(callback.searchParams.get("iss")).toBe(ORIGIN);
  expect(callback.searchParams.get("state")).toBe(stepInput.state);
  return callback.searchParams.get("code")!;
}

function exchange(token: TokenPair, code: string, options: Record<string, string> = {}) {
  return device(token, "POST", STEP + "/exchange", { code, codeVerifier: VERIFIER, redirectUri: REDIRECT, ...options });
}

async function grant(token: TokenPair, credentials = ADMIN, actionClass = stepInput.actionClass) {
  return expectStatus(await exchange(token, await browserCode(token, credentials, actionClass)), 200);
}

const adminRoute = /^\w+ \/api\/admin\//;

it("checks browser parity or the documented narrower result for every inventoried route and role", async () => {
  const owner = await inviteUser(app, admin, ownerInput);
  const member = await inviteUser(app, admin, memberInput);
  const guest = new Client(app);
  await createUser(app.db, { ...guestInput, role: "guest", locale: "en" });
  expectStatus(await guest.post("/api/auth/login", guestInput), 200);
  const shared = randomUUID();
  app.db.insert(workspaces).values({ id: shared, name: "Shared", kind: "shared" }).run();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: shared, userId: await owner.id(), role: "owner" },
      { workspaceId: shared, userId: await member.id(), role: "editor" },
    ])
    .run();

  for (const [index, [role, browser]] of Object.entries({ owner, administrator: admin, member, guest }).entries()) {
    const forwarded = { "x-forwarded-for": `192.0.2.${index + 1}` };
    const token = await signInDevice(anon, browser);
    const revoked = await signInDevice(anon, browser);
    expectStatus(await browser.delete(`${PATH}/${await deviceId(revoked)}`), 204);
    const other = await signInDevice(anon, browser);
    const otherId = await deviceId(other);
    const browserSessionId = expectStatus(await device(token, "GET", ACCOUNT + "/browser-sessions"), 200).json().browserSessions[0].id as string;
    // Browser logout everywhere ends the test credentials. Probe it last for each account.
    const rows = [...admittedAccountAdmin].sort((a, b) => Number(a.url.endsWith("logout-everywhere")) - Number(b.url.endsWith("logout-everywhere")));
    for (const row of rows) {
      const label = `${role} ${row.key}`;
      const url = row.url.replace(
        ":id",
        row.key === `DELETE ${PATH}/:id` ? otherId : row.key === `DELETE ${ACCOUNT}/browser-sessions/:id` ? browserSessionId : randomUUID(),
      );
      const captureTarget = row.url === ACCOUNT + "/capture-target";
      const body = row.method === "GET" || row.method === "DELETE" ? undefined : captureTarget ? { target: null } : {};
      const response = await device(token, row.method, url, row.url === STEP + "/start" ? stepInput : body, forwarded);
      const dead = await device(revoked, row.method, url, body);
      expect(dead.statusCode, label).toBe(401);
      expect(dead.json().error, label).toBe("session_revoked");

      // The dedicated device revocation tests exercise the browser action, which would end this fixture.
      if (row.url.endsWith("revoke-device-sessions") && role === "administrator") {
        expectError(response, 403, "step_up_required");
        continue;
      }
      const web = await browser.request(row.method, url, body, forwarded);
      if (row.role === "Device") {
        expect(web.statusCode, label).toBe(401);
        const status = row.stepUp !== "No" || (captureTarget && role === "guest") ? 403 : row.url === STEP + "/exchange" ? 400 : 200;
        expect(response.statusCode, label).toBe(status);
        if (row.stepUp !== "No") expect(response.json(), label).toMatchObject({ error: "step_up_required", actionClass: row.stepUp });
      } else if (role !== "administrator" && adminRoute.test(row.key)) {
        expect(response.statusCode, label).toBe(403);
        expect(response.json(), label).toEqual(web.json());
      } else if (role === "guest" && row.role === "Member or administrator") {
        expect(response.statusCode, label).toBe(403);
        expect(response.json(), label).toEqual(web.json());
      } else if (row.stepUp !== "No") {
        expect(response.statusCode, label).toBe(403);
        expect(response.json(), label).toMatchObject({ error: "step_up_required", actionClass: row.stepUp });
      } else {
        expect(response.statusCode, label).toBe(web.statusCode);
        if (row.url === PATH) {
          expect(response.json()).toEqual({ sessions: web.json().sessions });
        } else if (row.url === "/api/admin/users" || row.url === "/api/admin/guests") {
          const key = row.url.endsWith("users") ? "users" : "guests";
          expect(response.json()[key]).toHaveLength(web.json()[key].length);
          for (const [index, account] of response.json()[key].entries()) {
            expect(web.json()[key][index]).toMatchObject(account);
            expect(account).not.toHaveProperty("twoFactor");
          }
        } else if (row.url === "/api/admin/audit/actors") {
          expect(web.json().actors, label).toEqual(expect.arrayContaining(response.json().actors));
        } else if (row.url !== "/api/admin/audit" && row.url !== "/api/admin/audit/export") {
          expect(response.body, label).toBe(web.body);
        }
      }
    }
  }
}, 30_000);

it("requires fresh browser proof and binds each single-use code and grant to its device and account", async () => {
  const first = await signInDevice(anon, admin);
  const second = await signInDevice(anon, admin);
  const member = await inviteUser(app, admin, memberInput);
  const foreign = await signInDevice(anon, member);
  const target = "/api/auth/2fa/disable";
  expectError(await device(first, "POST", target, {}), 403, "step_up_required");
  expectError(await device(first, "DELETE", `${PATH}/${await deviceId(second)}`), 403, "step_up_required");

  const flow = await start(first);
  const existing = new Browser(admin);
  expectError(await existing.send("POST", STEP + "/browser", { flow, action: "sign-in" }, "https://wrong.example"), 403, "bad_origin");
  expectStatus(await existing.step(flow, "sign-in"), 200);
  expectError(await existing.step(flow, "approve"), 403, "step_up_required");
  const newCookie = new Client(app);
  expectStatus(await newCookie.post("/api/auth/login", ADMIN), 200);
  expectError(await new Browser(newCookie).step(flow, "approve"), 403, "step_up_required");
  const wrongAccount = new Browser(member);
  expectStatus(await wrongAccount.step(flow, "sign-in"), 200);
  expectStatus(await wrongAccount.send("POST", "/api/auth/login", memberInput), 200);
  expectError(await wrongAccount.step(flow, "approve"), 403, "step_up_required");

  const expiredCode = await browserCode(first);
  app.db.$client.prepare("UPDATE mobile_step_up_flows SET expires_at = ? WHERE session_id = ?").run(Date.now(), await deviceId(first));
  expectError(await exchange(first, expiredCode), 400, "invalid_step_up");
  const code = await browserCode(first);
  expectError(await exchange(second, code), 400, "invalid_step_up");
  expectError(await exchange(foreign, code), 400, "invalid_step_up");
  expectError(await exchange(first, code, { codeVerifier: "x".repeat(43) }), 400, "invalid_step_up");
  app.config.mobileOAuthAllowCustomScheme = true;
  expectError(await exchange(first, code, { redirectUri: "nibloft://oauth/callback" }), 400, "invalid_step_up");
  expectStatus(await exchange(first, code), 200);
  expectError(await exchange(first, code), 400, "invalid_step_up");
  expectError(await device(second, "POST", target, {}), 403, "step_up_required");
  expectError(await device(foreign, "POST", target, {}), 403, "step_up_required");
  expectError(await device(first, "POST", target, { password: ADMIN.password }), 400, "invalid_input");
  expectStatus(await device(first, "POST", target, {}), 200);
  const firstId = await deviceId(first);
  const updateGrant = app.db.$client.prepare("UPDATE mobile_step_up_grants SET user_id = ?, authenticated_at = ?, expires_at = ? WHERE session_id = ?");
  updateGrant.run(await member.id(), Date.now(), Date.now() + 300_000, firstId);
  expectError(await device(first, "POST", target, {}), 403, "step_up_required");
  updateGrant.run(await admin.id(), Date.now() + 1000, Date.now() + 300_000, firstId);
  expectError(await device(first, "POST", target, {}), 403, "step_up_required");
  updateGrant.run(await admin.id(), Date.now() - 300_000, Date.now(), firstId);
  expectError(await device(first, "POST", target, {}), 403, "step_up_required");
});

it("invalidates proof and grants on revocation and refresh-token reuse", async () => {
  const token = await signInDevice(anon, admin);
  const other = await signInDevice(anon, admin);
  const id = await deviceId(other);
  await grant(token);
  await grant(other);
  const unused = await browserCode(other);
  expectStatus(await device(token, "DELETE", `${PATH}/${id}`), 204);
  expectStatus(await device(token, "DELETE", `${PATH}/${id}`), 204);
  expectError(await exchange(other, unused), 401, "session_revoked");
  expectError(await device(other, "POST", "/api/auth/2fa/setup", {}), 401, "session_revoked");
  expect(app.db.$client.prepare("SELECT 1 FROM mobile_step_up_grants WHERE session_id = ?").get(id)).toBeUndefined();
  expect(app.db.$client.prepare("SELECT 1 FROM mobile_step_up_flows WHERE session_id = ?").get(id)).toBeUndefined();
  const refresh = (requestId: string) =>
    anon.post("/api/oauth/token", {
      client_id: approval.clientId,
      grant_type: "refresh_token",
      refresh_token: token.refresh_token,
      refresh_request_id: requestId,
    });
  const successor = expectStatus(await refresh(randomBytes(32).toString("base64url")), 200).json() as TokenPair;
  expectStatus(await device(successor, "POST", "/api/auth/2fa/disable", {}), 200);
  expect((await refresh(randomBytes(32).toString("base64url"))).json().error_reason).toBe("refresh_reused");
  expectError(await device(successor, "POST", "/api/auth/2fa/disable", {}), 401, "session_revoked");
  expect(app.db.$client.prepare("SELECT * FROM mobile_step_up_grants").all()).toEqual([]);
});

it("requires exact callbacks and applies the same custom scheme setting to sign-in and step-up", async () => {
  const token = await signInDevice(anon, admin);
  for (const redirectUri of ["https://elsewhere.test", REDIRECT + "/", REDIRECT + "?state=other"]) {
    expectError(await device(token, "POST", STEP + "/start", { ...stepInput, redirectUri }), 400, "invalid_step_up");
  }
  const custom = "nibloft://oauth/callback";
  expect(app.config.mobileOAuthAllowCustomScheme).toBe(false);
  expectError(await device(token, "POST", STEP + "/start", { ...stepInput, redirectUri: custom }), 400, "invalid_step_up");
  expectStatus(await admin.post(PATH + "/authorize", { ...approval, redirectUri: custom }), 404);
  expect((await anon.get("/api/mobile/discovery")).json().oauthClient.redirectUris).toEqual([REDIRECT]);
  await start(token);
  app.config.mobileOAuthAllowCustomScheme = true;
  await start(token, { ...stepInput, redirectUri: custom });
  expectStatus(await admin.post(PATH + "/authorize", { ...approval, redirectUri: custom }), 200);
});

it("requires SSO reauthentication with the same 60-second tolerance as token validation", async () => {
  const idp = await startFakeOidc();
  try {
    expectStatus(await admin.put("/api/admin/sso", { label: "Example", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }), 200);
    const member = await inviteUser(app, admin, memberInput);
    const token = await signInDevice(anon, member);
    app.db
      .insert(ssoIdentities)
      .values({ userId: await member.id(), issuer: idp.issuer, subject: "member-subject" })
      .run();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    for (const [offset, allowed] of [
      [undefined, false],
      [-61, false],
      [-60, true],
      [2, true],
      [60, true],
      [61, false],
    ] as const) {
      const flow = await start(token);
      const browser = new Browser(member);
      expectStatus(await browser.step(flow, "sign-in"), 200);
      const next = `/oauth/mobile-step-up?flow=${flow}&complete=1`;
      const response = expectStatus(await browser.send("GET", `/api/auth/sso/start?next=${encodeURIComponent(next)}`), 302);
      const authorization = response.headers.location as string;
      expect(new URL(authorization).searchParams.get("max_age")).toBe("0");
      const auth_time = offset === undefined ? undefined : Math.floor(now / 1000) + offset;
      const callback = idp.authorize(authorization, { sub: "member-subject", auth_time });
      const signedIn = await browser.send("GET", `/api/auth/sso/callback?${callback}`);
      expect(signedIn.headers.location, String(offset)).toBe(allowed ? next : "/login?sso_error=failed");
      if (allowed) {
        const approved = expectStatus(await browser.step(flow, "approve"), 200);
        expectStatus(await exchange(token, new URL(approved.json().redirectUrl).searchParams.get("code")!), 200);
      }
    }
  } finally {
    await idp.close();
  }
});

it("keeps the existing deletion guards and ends all sessions on success", async () => {
  const member = await inviteUser(app, admin, memberInput);
  const memberId = await member.id();
  const adminToken = await signInDevice(anon, admin);
  await grant(adminToken, ADMIN, "account-deletion");
  expectError(await device(adminToken, "DELETE", ACCOUNT), 409, "last_admin");

  const shared = randomUUID();
  app.db.insert(workspaces).values({ id: shared, name: "Shared", kind: "shared" }).run();
  const adminId = await admin.id();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: shared, userId: memberId, role: "owner" },
      { workspaceId: shared, userId: adminId, role: "editor" },
    ])
    .run();
  const token = await signInDevice(anon, member);
  const second = await signInDevice(anon, member);
  const browser = new Client(app);
  expectStatus(await browser.post("/api/auth/login", memberInput), 200);
  await grant(token, memberInput, "account-deletion");
  const refusal = expectStatus(await device(token, "DELETE", ACCOUNT), 409).json();
  expect(refusal).toMatchObject({ error: "sole_owner", spaces: [{ id: shared, name: "Shared" }] });
  expect(refusal.message).toContain("Shared");
  const browserRefusal = expectStatus(await browser.request("DELETE", "/api/auth/me", { password: memberInput.password }), 409).json();
  expect(browserRefusal).toEqual({ error: "sole_owner", message: refusal.message });
  app.db.update(workspaceMembers).set({ role: "owner" }).where(eq(workspaceMembers.userId, adminId)).run();
  // As a team's only owner the person has to ask an administrator. Released apps show the message when no spaces are listed.
  const team = { id: randomUUID(), name: "Research" };
  app.db.insert(teams).values(team).run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId: team.id, userId: memberId, role: "owner" },
      { teamId: team.id, userId: adminId, role: "member" },
    ])
    .run();
  const teamRefusal = expectStatus(await device(token, "DELETE", ACCOUNT), 409).json();
  expect(teamRefusal).toEqual({ error: "sole_owner", message: expect.stringContaining("Research"), spaces: [] });
  const browserTeamRefusal = expectStatus(await browser.request("DELETE", "/api/auth/me", { password: memberInput.password }), 409).json();
  expect(browserTeamRefusal).toEqual({ error: "sole_owner", message: teamRefusal.message });
  app.db.update(teamMembers).set({ role: "owner" }).where(eq(teamMembers.userId, adminId)).run();
  const done = expectStatus(await device(token, "DELETE", ACCOUNT), 200);
  expect(done.json()).toEqual({ ok: true, purgeLocalData: true });
  for (const current of [token, second]) {
    expect(expectStatus(await device(current, "GET", "/api/auth/me"), 401).json()).toMatchObject({
      error: "session_revoked",
      reason: "account_deleted",
    });
  }
  for (const current of [member, browser]) expectStatus(await current.get("/api/auth/me"), 401);
  expectStatus(await device(adminToken, "GET", "/api/auth/me"), 200);
});

it("keeps credentials private through operator controls and shows new account secrets once", async () => {
  const member = await inviteUser(app, admin, memberInput);
  const memberId = await member.id();
  const owner = await signInDevice(anon, admin);
  await grant(owner);
  await grant(owner, ADMIN, "administration-users");
  const other = await signInDevice(anon, member);
  const foreignToken = expectStatus(
    await member.post("/api/tokens", { name: "Private token", workspaceIds: [await member.personalWorkspace()], readOnly: true, expiresInDays: null }),
    200,
  ).json();
  const setup = expectStatus(await member.post("/api/auth/2fa/setup", { password: memberInput.password }), 200).json();
  const code = totpCode(setup.secret, currentStep());
  const recovery = expectStatus(await member.post("/api/auth/2fa/enable", { code }), 200).json().recoveryCodes as string[];

  expectError(await device(owner, "PATCH", `/api/admin/users/${memberId}`, { email: "changed@example.test" }), 400, "invalid_input");
  expectError(await device(owner, "DELETE", `/api/tokens/${foreignToken.apiToken.id}`), 404, "not_found");
  expectError(await device(owner, "DELETE", `${PATH}/${await deviceId(other)}`), 404, "not_found");
  for (const row of inventory.filter(({ key, admitted }) => adminRoute.test(key) && !admitted)) {
    const blocked = await device(owner, row.method, row.url.replace(":id", memberId), row.method === "GET" || row.method === "DELETE" ? undefined : {});
    expectError(blocked, 403, "mobile_route_not_allowed");
  }

  const ids = await admin.personalWorkspace();
  const created = expectStatus(
    await device(owner, "POST", "/api/tokens", { name: "Own token", workspaceIds: [ids], readOnly: true, expiresInDays: null }),
    200,
  ).json();
  const ownSecret = expectStatus(await device(owner, "POST", "/api/auth/2fa/setup", {}), 200).json().secret;
  const ownRecovery = expectStatus(await device(owner, "POST", "/api/auth/2fa/enable", { code: totpCode(ownSecret, currentStep()) }), 200).json().recoveryCodes;
  const account = expectStatus(await device(owner, "GET", "/api/admin/users"), 200);
  expect(account.json().users.find((user: { id: string }) => user.id === memberId)).not.toHaveProperty("twoFactor");
  expect((await admin.get("/api/admin/users")).json().users.find((user: { id: string }) => user.id === memberId).twoFactor).toBe(true);
  expect((await device(owner, "GET", "/api/admin/audit?action=account.two_factor_enabled")).json().events).toEqual([]);
  expect((await device(owner, "GET", "/api/admin/audit/export?action=account.token_created")).body).not.toContain("Private token");

  const credentialViews = await Promise.all([
    ...admittedAccountAdmin.filter(({ key, method }) => adminRoute.test(key) && method === "GET").map(({ url }) => device(owner, "GET", url)),
    device(owner, "GET", "/api/admin/setup"),
  ]);
  const tokenList = expectStatus(await device(owner, "GET", "/api/tokens"), 200);
  const twoFactor = expectStatus(await device(owner, "GET", "/api/auth/2fa"), 200);
  const serialized = [
    tokenList.body,
    twoFactor.body,
    ...credentialViews.map((res) => res.body),
    JSON.stringify(app.db.select().from(auditEvents).all()),
    JSON.stringify(app.db.$client.prepare("SELECT * FROM mobile_command_receipts").all()),
  ].join("\n");
  for (const value of [foreignToken.token, setup.secret, ...recovery, created.token, ownSecret, ...ownRecovery]) {
    expect(value).toBeTruthy();
    expect(serialized).not.toContain(value);
  }
  expect(tokenList.body).not.toContain(foreignToken.apiToken.id);
  expect(twoFactor.json()).toEqual({ enabled: true, recoveryCodesLeft: 10 });
  expect(
    app.db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.tokenHash, hashToken(foreignToken.token)))
      .get(),
  ).toBeDefined();
});

it("queues only preferences and shares field comparison and replay with existing commands", async () => {
  const token = await signInDevice(anon, admin);
  const sameAccount = await signInDevice(anon, admin);
  const member = await inviteUser(app, admin, memberInput);
  const foreign = await signInDevice(anon, member);
  const commands = "/api/mobile/v1/commands";
  const revise = async (on = token) => expectStatus(await device(on, "GET", ACCOUNT + "/preferences"), 200).json();
  const base = await revise();
  const make = (payload: Record<string, unknown>, fields: string[], at = Date.now()) => ({
    id: uuid(at),
    type: "preferences.set",
    dependsOn: [],
    payload: { id: "preferences", ...payload },
    base: Object.fromEntries(fields.map((field) => [field, base.fields[field].revision])),
  });
  const submit = (body: object, on = token) => device(on, "POST", commands, { incarnation: base.incarnation, commands: [body] });
  const send = async (body: object, on = token) => expectStatus(await submit(body, on), 200).json().outcomes[0];
  const clock = Date.now();
  const sidebar = make({ sidebarHidden: ["home", "home"] }, ["sidebarHidden"], clock);
  const applied = await send(sidebar);
  expect(applied).toMatchObject({ outcome: "applied", target: { id: "preferences", fields: { sidebarHidden: { value: ["home"] } } } });
  expect(expectStatus(await admin.put("/api/auth/me/sidebar", { hidden: ["trash"] }), 200).json().user.sidebarHidden).toEqual(["trash"]);
  expect(await send(sidebar)).toEqual(applied);
  expect((await revise()).fields.sidebarHidden.value).toEqual(["trash"]);
  expect(await send(make({ sidebarHidden: ["search"] }, ["sidebarHidden"], clock))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { sidebarHidden: { value: ["trash"] } } },
  });

  expectStatus(await admin.put("/api/account/email", { replies: false }), 200);
  expect(base.fields).not.toHaveProperty(["email.security"]);
  expect(await send(make({ email: { mentions: false } }, ["email.mentions"], clock))).toMatchObject({ outcome: "applied" });
  expect((await admin.get("/api/account/email")).json().prefs).toMatchObject({ reminders: true, mentions: false, replies: false });
  expect(await send(make({ locale: "en" }, ["locale"]), sameAccount)).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(await send(make({ locale: "en" }, ["locale"]), foreign)).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await revise(foreign)).fields.locale.value).toBe("en");

  const valid = make({ locale: "en" }, ["locale"]);
  expect(mobileCommandSchema.safeParse(valid).success).toBe(true);
  for (const onlineOnly of [
    { newPassword: "replacement-password" },
    { currentPassword: "old-password" },
    { emailAddress: "new@example.test" },
    { token: "token-secret" },
    { totpSecret: "totp-secret" },
    { deviceId: "other-device" },
    { name: "Online only" },
    { email: { password: "forbidden" } },
    { email: { security: false } },
  ]) {
    const attempt = { ...valid, payload: { ...valid.payload, ...onlineOnly } };
    expect(mobileCommandSchema.safeParse(attempt).success, Object.keys(onlineOnly)[0]).toBe(false);
    expectStatus(await submit(attempt), 400);
  }
});

it("queues reader settings as preference fields with the same receipts and conflict rule, and a browser edit wins", async () => {
  const token = await signInDevice(anon, admin);
  const commands = "/api/mobile/v1/commands";
  const revise = async () => expectStatus(await device(token, "GET", ACCOUNT + "/preferences"), 200).json();
  const base = await revise();
  const make = (reader: Record<string, unknown>, fields: string[], at = Date.now(), bases = base) => ({
    id: uuid(at),
    type: "preferences.set",
    dependsOn: [],
    payload: { id: "preferences", reader },
    base: Object.fromEntries(fields.map((field) => [field, bases.fields[field].revision])),
  });
  const submit = (body: object) => device(token, "POST", commands, { incarnation: base.incarnation, commands: [body] });
  const send = async (body: object) => expectStatus(await submit(body), 200).json().outcomes[0];
  const browserSettings = async () => expectStatus(await admin.get("/api/me/reader-settings"), 200).json().settings;

  // Unset settings read as null: the default applies, color labels in the reader's language.
  const defaults = await browserSettings();
  for (const field of ["reader.defaultZoom", "reader.quoteTarget", "reader.dimPagesInDarkMode", "reader.showOthersAnnotations", "reader.defaultColor"]) {
    expect(base.fields[field].value, field).toBeNull();
  }
  expect(base.fields["reader.colorLabels.yellow"].value).toBeNull();
  expect(base.fields["reader.colorLabels.gray"].value).toBeNull();

  const clock = Date.now();
  const zoom = make({ defaultZoom: 1.25 }, ["reader.defaultZoom"], clock);
  const applied = await send(zoom);
  expect(applied).toMatchObject({ outcome: "applied", target: { id: "preferences", fields: { "reader.defaultZoom": { value: 1.25 } } } });
  expect(await send(zoom)).toEqual(applied);
  expect(await send(make({ colorLabels: { purple: "Theorem" } }, ["reader.colorLabels.purple"], clock))).toMatchObject({ outcome: "applied" });
  const after = await browserSettings();
  expect(after).toMatchObject({ defaultZoom: 1.25, colorLabels: { purple: "Theorem" } });
  expect(after.colorLabels.yellow).toBe(defaults.colorLabels.yellow);
  expect((await revise()).fields["reader.colorLabels.yellow"].value).toBeNull();

  // A browser edit after the iPad read its base wins over the iPad's older edit of the same setting.
  expectStatus(await admin.put("/api/me/reader-settings", { quoteTarget: "ask" }), 200);
  expect(await send(make({ quoteTarget: "side-pane" }, ["reader.quoteTarget"], clock))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { "reader.quoteTarget": { value: "ask" } } },
  });
  // A browser edit of another setting, or one that changes nothing, does not touch this setting's revision.
  expectStatus(await admin.put("/api/me/reader-settings", { dimPagesInDarkMode: false, defaultZoom: 1.25 }), 200);
  expect(await send(make({ defaultColor: "green" }, ["reader.defaultColor"], clock))).toMatchObject({ outcome: "applied" });
  const latest = await revise();
  expect(latest.fields["reader.defaultZoom"].revision).toBe(applied.target.fields["reader.defaultZoom"].revision);
  expect(await browserSettings()).toMatchObject({ quoteTarget: "ask", dimPagesInDarkMode: false, defaultColor: "green", defaultZoom: 1.25 });

  // Settings of newer browser clients stay as they are, and the command accepts only the known settings.
  expectStatus(await admin.put("/api/me/reader-settings", { futureOption: { a: 1 } }), 200);
  expect(await send(make({ showOthersAnnotations: false }, ["reader.showOthersAnnotations"], Date.now(), latest))).toMatchObject({ outcome: "applied" });
  expect(await browserSettings()).toMatchObject({ futureOption: { a: 1 }, showOthersAnnotations: false });
  for (const reader of [
    { futureOption: 1 },
    { colorLabels: { brown: "x" } },
    { defaultZoom: 50 },
    { colorLabels: { red: "x".repeat(61) } },
    { quoteTarget: null },
  ]) {
    const attempt = make(reader, [], Date.now(), latest);
    expect(mobileCommandSchema.safeParse(attempt).success, JSON.stringify(reader)).toBe(false);
    expectStatus(await submit(attempt), 400);
  }
});

it("applies a carried-over reader setting only on an exact base, so a value chosen meanwhile stays", async () => {
  const first = await signInDevice(anon, admin);
  const second = await signInDevice(anon, admin);
  const commands = "/api/mobile/v1/commands";
  const revise = async (on: TokenPair) => expectStatus(await device(on, "GET", ACCOUNT + "/preferences"), 200).json();
  type Revisions = { incarnation: string; fields: Record<string, { revision: string }> };
  const carry = (bases: Revisions, reader: Record<string, unknown>, field: string, extra: Record<string, unknown> = { exactBases: true }) => ({
    id: uuid(Date.now()),
    type: "preferences.set",
    dependsOn: [],
    payload: { id: "preferences", reader, ...extra },
    base: { [field]: bases.fields[field]!.revision },
  });
  const send = async (on: TokenPair, bases: Revisions, body: object) =>
    expectStatus(await device(on, "POST", commands, { incarnation: bases.incarnation, commands: [body] }), 200).json().outcomes[0];
  const settings = async () => expectStatus(await admin.get("/api/me/reader-settings"), 200).json().settings;

  // The iPad read "never chosen"; the browser chooses before the carried value arrives, which is newer than the browser's change.
  const read = await revise(first);
  expectStatus(await admin.put("/api/me/reader-settings", { quoteTarget: "ask" }), 200);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await send(first, read, carry(read, { quoteTarget: "side-pane" }, "reader.quoteTarget"))).toMatchObject({
    outcome: "conflicted",
    current: { fields: { "reader.quoteTarget": { value: "ask" } } },
  });
  expect((await settings()).quoteTarget).toBe("ask");

  // Two iPads carry over different values one after the other: the first fills the setting, the second conflicts.
  const [firstBase, secondBase] = [await revise(first), await revise(second)];
  const firstCarry = carry(firstBase, { defaultZoom: 1.25 }, "reader.defaultZoom");
  const applied = await send(first, firstBase, firstCarry);
  expect(applied).toMatchObject({ outcome: "applied", target: { fields: { "reader.defaultZoom": { value: 1.25 } } } });
  expect(await send(second, secondBase, carry(secondBase, { defaultZoom: 1.5 }, "reader.defaultZoom"))).toMatchObject({ outcome: "conflicted" });
  expect((await settings()).defaultZoom).toBe(1.25);
  // An exact replay returns the same receipt; the same ID with a changed payload is refused and changes nothing.
  expect(await send(first, firstBase, firstCarry)).toEqual(applied);
  expect(await send(first, firstBase, { ...firstCarry, payload: { ...firstCarry.payload, reader: { defaultZoom: 2 } } })).toMatchObject({
    outcome: "refused",
    reason: "id_reused",
  });
  expect((await settings()).defaultZoom).toBe(1.25);

  // An ordinary edit, as queued before this option existed, keeps the time rule: newer than the browser's change, it applies.
  const before = await revise(first);
  expectStatus(await admin.put("/api/me/reader-settings", { defaultColor: "red" }), 200);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await send(first, before, carry(before, { defaultColor: "blue" }, "reader.defaultColor", {}))).toMatchObject({ outcome: "applied" });
  expect((await settings()).defaultColor).toBe("blue");
  expect(mobileCommandSchema.safeParse(carry(before, { defaultColor: "blue" }, "reader.defaultColor", { exactBases: false })).success).toBe(false);
});

it("creates and revokes an agent connection for the same account and signs it out everywhere", async () => {
  const token = await signInDevice(anon, admin);
  const second = await signInDevice(anon, admin);
  const redirect = "https://agent.example.test/callback";
  const registered = expectStatus(await anon.post("/api/oauth/register", { client_name: "Agent", redirect_uris: [redirect] }), 201).json();
  const body = {
    clientId: registered.client_id,
    redirectUri: redirect,
    codeChallenge: s256(VERIFIER),
    workspaceIds: [await admin.personalWorkspace()],
    readOnly: true,
  };
  expectError(await device(token, "POST", "/api/oauth/authorize", body), 403, "step_up_required");
  await grant(token);
  const consent = expectStatus(await device(token, "POST", "/api/oauth/authorize", body), 200);
  const code = new URL(consent.json().redirectUrl).searchParams.get("code");
  expectStatus(
    await anon.post("/api/oauth/token", { grant_type: "authorization_code", client_id: body.clientId, code, redirect_uri: redirect, code_verifier: VERIFIER }),
    200,
  );
  const connection = expectStatus(await device(token, "GET", "/api/tokens"), 200).json().tokens[0];
  expect(connection).toMatchObject({ app: true, name: "Agent" });
  expectStatus(await device(token, "DELETE", `/api/tokens/${connection.id}`), 200);
  expect((await device(token, "GET", "/api/tokens")).json().tokens).toEqual([]);

  expectStatus(await device(token, "POST", "/api/auth/logout-everywhere"), 200);
  for (const current of [token, second]) expectError(await device(current, "GET", PATH), 401, "session_revoked");
  expectStatus(await admin.get("/api/auth/me"), 401);
});

it("requires the first factor of a browser challenge to start during the step-up flow", async () => {
  const token = await signInDevice(anon, admin);
  const setup = expectStatus(await admin.post("/api/auth/2fa/setup", { password: ADMIN.password }), 200).json();
  const recovery = expectStatus(await admin.post("/api/auth/2fa/enable", { code: totpCode(setup.secret, currentStep()) }), 200).json().recoveryCodes;
  const browser = new Browser();
  const login = async () => expectStatus(await browser.send("POST", "/api/auth/login", ADMIN), 200);
  expect((await login()).json()).toEqual({ twoFactorRequired: true });
  const flow = await start(token);
  // Make the previous challenge's ordering explicit even when both requests share one millisecond.
  app.db.$client.prepare("UPDATE login_challenges SET created_at = ?").run(Date.now() - 1_000);
  expectStatus(await browser.step(flow, "sign-in"), 200);
  expectStatus(await browser.send("POST", "/api/auth/login/2fa", { code: recovery[0] }), 200);
  expectError(await browser.step(flow, "approve"), 403, "step_up_required");

  expect((await login()).json()).toEqual({ twoFactorRequired: true });
  expectError(await browser.step(flow, "approve"), 403, "step_up_required");
  expectStatus(await browser.send("POST", "/api/auth/login/2fa", { code: recovery[1] }), 200);
  const callback = new URL(expectStatus(await browser.step(flow, "approve"), 200).json().redirectUrl);
  expectStatus(await exchange(token, callback.searchParams.get("code")!), 200);
});

it("limits profile writes and avatar reads to the device's account", async () => {
  const member = await inviteUser(app, admin, memberInput);
  const token = await signInDevice(anon, member);
  const other = await admin.id();
  const id = await member.id();
  const dir = avatarsDir(app.config.dataDir);
  mkdirSync(dir, { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgAB48G6WAAAAABJRU5ErkJggg==", "base64");
  for (const owner of [id, other]) {
    const avatar = `${owner}.png`;
    writeFileSync(path.join(dir, avatar), png);
    app.db.update(users).set({ avatar }).where(eq(users.id, owner)).run();
  }
  expect(expectStatus(await device(token, "GET", `/api/users/${id}/avatar`), 200).rawPayload).toEqual(png);
  expectStatus(await member.get(`/api/users/${other}/avatar`), 200);
  expectError(await device(token, "GET", `/api/users/${other}/avatar`), 404, "not_found");
  expectError(await device(token, "PATCH", "/api/auth/me", { newPassword: "new-password", currentPassword: memberInput.password }), 400, "invalid_input");
  expectError(await device(token, "PATCH", "/api/auth/me", { email: "other@example.test", currentPassword: memberInput.password }), 400, "invalid_input");
  const updated = expectStatus(await device(token, "PATCH", "/api/auth/me", { name: "Updated", locale: "es", dateOrder: "dmy" }), 200);
  expect(updated.json().user).toMatchObject({ id, name: "Updated", email: memberInput.email, locale: "es", dateOrder: "dmy" });
});

it("lets operators change instance settings without changing another account's credentials", async () => {
  const member = await inviteUser(app, admin, memberInput);
  const memberId = await member.id();
  const token = await signInDevice(anon, admin);
  await grant(token, ADMIN, "administration-users");
  await grant(token, ADMIN, "administration-settings");
  const load = () =>
    app.db
      .select({
        email: users.email,
        passwordHash: users.passwordHash,
        totpSecret: users.totpSecret,
        recoveryCodes: users.recoveryCodes,
        ssoSubject: users.ssoSubject,
      })
      .from(users)
      .where(eq(users.id, memberId))
      .get();
  const before = load();

  for (const row of admittedAccountAdmin.filter(({ key, method }) => adminRoute.test(key) && method !== "GET")) {
    const url = row.url.replace(":id", row.url.includes("/users/") ? memberId : "unknown");
    const result = await device(
      token,
      row.method,
      url,
      row.method === "DELETE"
        ? undefined
        : {
            userId: memberId,
            email: "replacement@example.test",
            password: "replacement-password",
            totpSecret: "replacement-secret",
            recoveryCodes: ["not-a-code"],
            ssoSubject: "other-account",
          },
    );
    expect(result.statusCode, row.key).toBeLessThan(500);
    expect(result.body, row.key).not.toContain(before!.passwordHash);
    expect(load(), row.key).toEqual(before);
  }
  const settings = expectStatus(await device(token, "PUT", "/api/admin/settings", { appName: "Example iPad" }), 200).json().settings;
  expect(settings.appName).toBe("Example iPad");
});

it("rechecks a device after staging an upload or a show-once secret", async () => {
  const avatar = await signInDevice(anon, admin);
  const logo = await signInDevice(anon, admin);
  const totp = await signInDevice(anon, admin);
  await grant(logo, ADMIN, "administration-settings");
  await grant(totp);
  const id = await admin.id();
  const revoke = (sessionId: string) => revokeDevices(app.db, null, { userId: id, sessionId }, "user_revoked");
  const part = '--image\r\nContent-Disposition: form-data; name="file"; filename="file.png"\r\nContent-Type: image/png\r\n\r\n';
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgAB48G6WAAAAABJRU5ErkJggg==", "base64");
  const upload = Buffer.concat([Buffer.from(part), png, Buffer.from("\r\n--image--\r\n")]);
  const headers = { "content-type": "multipart/form-data; boundary=image" };

  const avatarId = await deviceId(avatar);
  const imageExtension = images.imageExtension;
  vi.spyOn(images, "imageExtension").mockImplementationOnce((bytes) => {
    revoke(avatarId);
    return imageExtension(bytes);
  });
  expectError(await device(avatar, "POST", "/api/auth/me/avatar", upload, headers), 401, "session_revoked");
  expect((await admin.get("/api/auth/me")).json().user.avatarUrl).toBeNull();

  const logoId = await deviceId(logo);
  const logoExtension = branding.logoExtension;
  vi.spyOn(branding, "logoExtension").mockImplementationOnce((bytes) => {
    revoke(logoId);
    return logoExtension(bytes);
  });
  expectError(await device(logo, "POST", "/api/admin/branding/logo", upload, headers), 401, "session_revoked");
  expect((await admin.get("/api/branding")).json().branding.logoUrl).toBeNull();

  const totpId = await deviceId(totp);
  vi.spyOn(QRCode, "toString").mockImplementationOnce(() => {
    revoke(totpId);
    return Promise.resolve("<svg />");
  });
  expectError(await device(totp, "POST", "/api/auth/2fa/setup", {}), 401, "session_revoked");
  expect(app.db.select({ pending: users.totpPending }).from(users).where(eq(users.id, id)).get()?.pending).toBeNull();
});

it("requires its own grant for each action class", async () => {
  const token = await signInDevice(anon, admin);
  const other = await signInDevice(anon, admin);
  const otherId = await deviceId(other);
  const member = await inviteUser(app, admin, memberInput);
  const memberId = await member.id();
  const request = (method: string, url: string, body?: unknown) => device(token, method, url, body);
  const refusal = async (actionClass: MobileStepUpActionClass, method: string, url: string, body?: unknown) => {
    const response = expectStatus(await request(method, url, body), 403);
    expect(response.json()).toMatchObject({ error: "step_up_required", actionClass });
  };

  expectError(await device(token, "POST", STEP + "/start", { ...stepInput, actionClass: "install-plugin" }), 400, "invalid_input");
  const memberToken = await signInDevice(anon, member);
  expectError(
    await device(memberToken, "POST", STEP + "/start", { ...stepInput, actionClass: "administration-users" }, { cookie: admin.cookie }),
    403,
    "forbidden",
  );

  await grant(token);
  expectStatus(await request("DELETE", `${PATH}/${otherId}`), 204);
  const tokenInput = { name: "Scoped token", workspaceIds: [await admin.personalWorkspace()], readOnly: true, expiresInDays: null };
  expectStatus(await request("POST", "/api/tokens", tokenInput), 200);
  await refusal("account-deletion", "DELETE", ACCOUNT);
  await refusal("administration-users", "PATCH", `/api/admin/users/${memberId}`, { role: "admin" });
  await refusal("administration-settings", "PUT", "/api/admin/settings", { appName: "Changed" });

  await grant(token, ADMIN, "administration-users");
  expect(expectStatus(await request("PATCH", `/api/admin/users/${memberId}`, { role: "admin" }), 200).json().user.role).toBe("admin");
  expectStatus(await request("POST", "/api/admin/invitations", { role: "admin" }), 200);
  await refusal("administration-settings", "PUT", "/api/admin/settings", { appName: "Changed" });

  await grant(token, ADMIN, "administration-settings");
  expectStatus(await request("PUT", "/api/admin/settings", { appName: "Changed" }), 200);
  expectStatus(await request("POST", "/api/tokens", tokenInput), 200);
  await refusal("account-deletion", "DELETE", ACCOUNT);

  // The account-deletion grant does not confer administrator access or other grants.
  await grant(memberToken, memberInput, "account-deletion");
  const requestToken = await device(memberToken, "POST", "/api/tokens", { ...tokenInput, workspaceIds: [await member.personalWorkspace()] });
  expect(expectStatus(requestToken, 403).json()).toMatchObject({ error: "step_up_required", actionClass: "account-security" });
  expectStatus(await device(memberToken, "DELETE", ACCOUNT), 200);

  app.db
    .update(users)
    .set({ role: "member" })
    .where(eq(users.id, await admin.id()))
    .run();
  expectError(await request("PUT", "/api/admin/settings", { appName: "After demotion" }), 403, "forbidden");
});

it("shows the recorded iPad and class, permits decline, and expires at exactly five minutes", async () => {
  const token = await signInDevice(anon, admin, { deviceName: "Avery's iPad" });
  const browser = new Browser();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const input = { ...stepInput, actionClass: "administration-settings" as const };
  const started = expectStatus(await device(token, "POST", STEP + "/start", input), 200).json();
  expect(Date.parse(started.expiresAt) - now).toBe(300_000);
  const flow = new URL(started.authorizationUrl).searchParams.get("flow")!;
  expect(expectStatus(await browser.step(flow, "details"), 200).json()).toEqual({ deviceName: "Avery's iPad", actionClass: "administration-settings" });
  expectStatus(await browser.step(flow, "sign-in"), 200);
  expectStatus(await browser.send("POST", "/api/auth/login", ADMIN), 200);
  const declined = new URL(expectStatus(await browser.step(flow, "cancel"), 200).json().redirectUrl);
  expect(Object.fromEntries(declined.searchParams)).toEqual({ state: input.state, iss: ORIGIN, error: "step_up_declined" });
  expectStatus(await browser.step(flow, "approve"), 404);
  expect(expectStatus(await device(token, "PUT", "/api/admin/settings", {}), 403).json()).toMatchObject({
    error: "step_up_required",
    actionClass: "administration-settings",
  });

  const expires = await start(token, input);
  expectStatus(await browser.step(expires, "sign-in"), 200);
  expectStatus(await browser.send("POST", "/api/auth/login", ADMIN), 200);
  clock.mockReturnValue(now + 299_999);
  expectStatus(await browser.step(expires, "details"), 200);
  clock.mockReturnValue(now + 300_000);
  expectStatus(await browser.step(expires, "approve"), 404);
  expectStatus(await browser.step(expires, "details"), 404);

  clock.mockReturnValue(now);
  const granted = await grant(token, ADMIN, "administration-settings");
  expect(granted.json()).toEqual({ actionClass: "administration-settings", expiresAt: new Date(now + 300_000).toISOString() });
  clock.mockReturnValue(now + 299_999);
  expectStatus(await device(token, "PUT", "/api/admin/settings", {}), 200);
  clock.mockReturnValue(now + 300_000);
  expect(expectStatus(await device(token, "PUT", "/api/admin/settings", {}), 403).json()).toMatchObject({
    error: "step_up_required",
    actionClass: "administration-settings",
  });
});

it("keeps show-once invitation links and step-up flow tokens out of receipts and request logs", async () => {
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  await app.close();
  app.db.$client.close();
  app = await makeApp(undefined, {}, { logger: { level: "trace", stream } });
  admin = await setupAdmin(app);
  anon = new Client(app);
  const idp = await startFakeOidc();
  try {
    const token = await signInDevice(anon, admin);
    await grant(token, ADMIN, "administration-users");
    const now = Date.now();
    const invitation = expectStatus(await device(token, "POST", "/api/admin/invitations", { role: "admin" }), 200).json();
    expect(invitation.invitation.role).toBe("admin");
    expect(Date.parse(invitation.invitation.expiresAt) - now).toBeGreaterThanOrEqual(7 * 24 * 60 * 60_000);
    const inviteSecret = new URL(invitation.url).pathname.split("/").pop()!;
    const list = expectStatus(await device(token, "GET", "/api/admin/invitations"), 200);
    expect(list.body).not.toContain(inviteSecret);
    await anon.get(new URL(invitation.url).pathname);
    expectStatus(await anon.get(`/api/invitations/${inviteSecret}`), 200);
    expectStatus(
      await anon.post(`/api/invitations/${inviteSecret}/accept`, {
        name: "Invited Admin",
        email: "invited@example.test",
        password: "invited-password",
      }),
      200,
    );
    expect(JSON.stringify(app.db.$client.prepare("SELECT * FROM invitations").all())).not.toContain(inviteSecret);
    expect(JSON.stringify(app.db.$client.prepare("SELECT * FROM mobile_command_receipts").all())).not.toContain(inviteSecret);
    expect(JSON.stringify(app.db.select().from(auditEvents).all())).not.toContain(inviteSecret);

    expectStatus(await admin.put("/api/admin/sso", { label: "Example", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }), 200);
    const flow = await start(token);
    const browser = new Browser();
    expectStatus(await browser.step(flow, "sign-in"), 200);
    const next = `/oauth/mobile-step-up?flow=${flow}&complete=1`;
    expectStatus(await browser.send("GET", `/api/auth/sso/start?next=${encodeURIComponent(next)}`), 302);
    await browser.send("GET", `/oauth/mobile-step-up?flow=${flow}`);
    const normalizedNext = `/unused/../oauth/mobile-step-up?flow=${flow}&complete=1`;
    expectStatus(await browser.send("GET", `/api/auth/sso/start?next=${encodeURIComponent(normalizedNext)}`), 302);
    expect(logs.join("")).toContain("incoming request");
    for (const secret of [inviteSecret, flow, token.access_token]) expect(logs.join("")).not.toContain(secret);
  } finally {
    await idp.close();
  }
});

it("filters actors with only credential events from the device audit selector", async () => {
  const token = await signInDevice(anon, admin);
  const actor = await createUser(app.db, { ...memberInput, role: "member", locale: "en" });
  const browser = new Client(app);
  expectStatus(await browser.post("/api/auth/login", memberInput), 200);
  const path = "/api/admin/audit/actors";
  expect((await admin.get(path)).json().actors).toContainEqual(expect.objectContaining({ id: actor.id }));
  expect((await device(token, "GET", path)).json().actors).not.toContainEqual(expect.objectContaining({ id: actor.id }));
});

it("uses the caller's account for all four parameterized legacy credential handlers", async () => {
  const token = await signInDevice(anon, admin);
  await grant(token);
  const alice = await inviteUser(app, admin, memberInput);
  const aliceId = await alice.id();
  const credential = randomUUID();
  app.db
    .insert(passkeys)
    .values({ id: credential, userId: aliceId, name: "Alice's key", credentialId: credential, publicKey: Buffer.from("fixture") })
    .run();
  expectError(await device(token, "PATCH", `/api/auth/passkeys/${credential}`, { name: "Changed" }), 404, "not_found");
  expectError(await device(token, "DELETE", `/api/auth/passkeys/${credential}`), 404, "not_found");
  expect(app.db.select({ name: passkeys.name }).from(passkeys).where(eq(passkeys.id, credential)).get()?.name).toBe("Alice's key");

  const foreign = expectStatus(
    await alice.post("/api/tokens", { name: "Alice's token", workspaceIds: [await alice.personalWorkspace()], readOnly: true, expiresInDays: null }),
    200,
  ).json();
  expectError(await device(token, "DELETE", `/api/tokens/${foreign.apiToken.id}`), 404, "not_found");

  const disconnect = vi.spyOn(app.plugins, "disconnectAccount").mockResolvedValueOnce(undefined);
  expectStatus(await device(token, "DELETE", "/api/plugins/accounts/fixture", { userId: aliceId }), 200);
  expect(disconnect).toHaveBeenCalledExactlyOnceWith("fixture", await admin.id());
});

it("sets what somebody watches by themselves and every kind of e-mail, with the same receipts and conflict rule", async () => {
  const token = await signInDevice(anon, admin);
  const revise = async () => expectStatus(await device(token, "GET", ACCOUNT + "/preferences"), 200).json();
  const base = await revise();
  expect(Object.fromEntries(Object.entries<{ value: unknown }>(base.fields).flatMap(([field, { value }]) => (/^(email|watch)\./.test(field) ? [[field, value]] : [])))).toEqual({
    "email.assigned": true,
    "email.mentions": true,
    "email.replies": true,
    "email.watched": false,
    "email.reminders": true,
    "watch.created": true,
    "watch.assigned": true,
    "watch.commented": true,
    "watch.mentioned": true,
  });
  const make = (payload: Record<string, unknown>, field: string, from = base) => ({
    id: uuid(Date.now()),
    type: "preferences.set",
    dependsOn: [],
    payload: { id: "preferences", ...payload },
    base: { [field]: from.fields[field].revision },
  });
  const submit = (body: object) => device(token, "POST", "/api/mobile/v1/commands", { incarnation: base.incarnation, commands: [body] });
  const send = async (body: object) => expectStatus(await submit(body), 200).json().outcomes[0];
  const watching = async () => expectStatus(await admin.get("/api/account/watching"), 200).json().prefs;
  const off = make({ watch: { created: false } }, "watch.created");
  const applied = await send(off);
  expect(applied).toMatchObject({ outcome: "applied", target: { fields: { "watch.created": { value: false } } } });
  expect(await watching()).toEqual({ created: false, assigned: true, commented: true, mentioned: true });
  expect(await send(make({ email: { watched: true } }, "email.watched"))).toMatchObject({ outcome: "applied" });
  expect((await admin.get("/api/account/email")).json().prefs).toEqual({ assigned: true, mentions: true, replies: true, watched: true, reminders: true });
  // Changed in the browser since: the same again answers as before, and a change on the old base gives way.
  const old = make({ watch: { assigned: false } }, "watch.assigned");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expectStatus(await admin.put("/api/account/watching", { created: true, assigned: false }), 200);
  expectStatus(await admin.put("/api/account/watching", { assigned: true }), 200);
  expect(await send(off)).toEqual(applied);
  expect(await send(old)).toMatchObject({ outcome: "conflicted", current: { fields: { "watch.assigned": { value: true } } } });
  expect(await watching()).toEqual({ created: true, assigned: true, commented: true, mentioned: true });
  for (const payload of [{ watch: { manual: false } }, { watch: { created: 1 } }, { email: { security: false } }]) expectStatus(await submit(make(payload, "watch.created")), 400);
  // Nobody else's.
  const other = await inviteUser(app, admin, { name: "Other", email: "other-prefs@example.test", password: "other-password" });
  expect((await other.get("/api/account/watching")).json().prefs).toEqual({ created: true, assigned: true, commented: true, mentioned: true });
});
