import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { auditEvents, loginChallenges, sessions, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { s256 } from "../src/oauth.js";
import { createUser } from "../src/users.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { approveDevice, bearer, exchangeDevice, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";

const ACCOUNT = "/api/mobile/v1/account";
const LIST = ACCOUNT + "/browser-sessions";
const OTHERS = ACCOUNT + "/end-other-sessions";
const STEP = ACCOUNT + "/step-up";
const memberInput = { name: "Member", email: "member@example.test", password: "member-password", locale: "en" };
const guestInput = { name: "Guest", email: "guest@example.test", password: "guest-password", locale: "en" };
const ownerInput = { name: "Owner", email: "owner@example.test", password: "owner-password", locale: "en" };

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

const device = (token: TokenPair, method: string, url: string, body?: unknown) => anon.request(method, url, body, bearer(token.access_token));

function expectStatus(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  return response;
}

function expectError(response: LightMyRequestResponse, status: number, error: string) {
  expect(expectStatus(response, status).json().error).toBe(error);
  return response;
}

async function browserFor(credentials: { email: string; password: string }) {
  const browser = new Client(app);
  expectStatus(await browser.post("/api/auth/login", credentials), 200);
  return browser;
}

/** The real step-up ceremony: a fresh browser sign-in approves the flow, and the device exchanges the code. */
async function stepUp(token: TokenPair, credentials: { email: string; password: string }) {
  const begin = expectStatus(
    await device(token, "POST", STEP + "/start", {
      redirectUri: REDIRECT,
      state: "step-state",
      codeChallengeMethod: "S256",
      codeChallenge: s256(VERIFIER),
      actionClass: "account-security",
    }),
    200,
  );
  const flow = new URL(begin.json().authorizationUrl).searchParams.get("flow")!;
  const cookies = new Map<string, string>();
  const send = async (url: string, payload: object) => {
    const cookie = Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; ");
    const response = await app.inject({ method: "POST", url, payload, headers: { origin: ORIGIN, cookie } });
    for (const { name, value } of response.cookies) {
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
  expectStatus(await send(STEP + "/browser", { flow, action: "sign-in" }), 200);
  expectStatus(await send("/api/auth/login", credentials), 200);
  const approved = expectStatus(await send(STEP + "/browser", { flow, action: "approve" }), 200);
  const code = new URL(approved.json().redirectUrl).searchParams.get("code");
  expectStatus(await device(token, "POST", STEP + "/exchange", { code, codeVerifier: VERIFIER, redirectUri: REDIRECT }), 200);
}

async function listed(token: TokenPair) {
  const response = expectStatus(await device(token, "GET", LIST), 200);
  expect(response.headers["cache-control"]).toBe("no-store");
  return response.json().browserSessions as { id: string; createdAt: string; expiresAt: string }[];
}

function cookieHash(client: Client | string) {
  const cookie = typeof client === "string" ? client : client.cookie;
  return hashToken(cookie.slice("nibloft_session=".length));
}

it("advertises the session controls", async () => {
  const discovery = expectStatus(await anon.get("/api/mobile/discovery"), 200).json();
  expect(discovery.operations.accountAdmin.otherSessions).toBe(true);
});

it("lists the account's browser sessions as the web does, with stable IDs and nothing secret", async () => {
  const token = await signInDevice(anon, admin);
  const second = await browserFor(ADMIN);
  const member = await inviteUser(app, admin, memberInput);
  const first = await listed(token);
  expect(first).toHaveLength(2);
  expect(await listed(token)).toEqual(first);
  for (const entry of first) {
    expect(Object.keys(entry).sort()).toEqual(["createdAt", "expiresAt", "id"]);
    expect(entry.id).toMatch(/^[A-Za-z0-9_-]{32}$/);
  }
  // The same entries, times and order as the web's own list, which the browser reads with its cookie.
  const web = expectStatus(await admin.get(PATH), 200).json().browserSessions as { createdAt: string; expiresAt: string }[];
  expect(first.map(({ createdAt, expiresAt }) => ({ createdAt, expiresAt })).sort((a, b) => a.createdAt.localeCompare(b.createdAt))).toEqual(
    web.map(({ createdAt, expiresAt }) => ({ createdAt, expiresAt })).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  );
  // Neither the cookies nor the digests the server looks them up by appear.
  const body = (await device(token, "GET", LIST)).body;
  for (const client of [admin, second]) {
    expect(body).not.toContain(client.cookie.slice("nibloft_session=".length));
    expect(body).not.toContain(cookieHash(client));
  }
  // Another account's browser and an expired session are not listed.
  app.db
    .update(sessions)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(sessions.tokenHash, cookieHash(second)))
    .run();
  expect(await listed(token)).toHaveLength(1);
  expect((await listed(await signInDevice(anon, member))).length).toBe(1);
});

it("refuses browser cookies, personal API tokens and agent tokens", async () => {
  const token = await signInDevice(anon, admin);
  const id = (await listed(token))[0]!.id;
  const space = await admin.personalWorkspace();
  const created = expectStatus(await admin.post("/api/tokens", { name: "Personal", workspaceIds: [space], readOnly: false, expiresInDays: null }), 200);
  const personal = bearer(created.json().token);
  for (const [method, url] of [
    ["GET", LIST],
    ["DELETE", `${LIST}/${id}`],
    ["POST", OTHERS],
  ] as const) {
    expectError(await admin.request(method, url, method === "POST" ? {} : undefined), 401, "unauthorized");
    expectError(await anon.request(method, url, method === "POST" ? {} : undefined, personal), 401, "unauthorized");
    expectError(await anon.request(method, url, method === "POST" ? {} : undefined), 401, "unauthorized");
  }
  expectStatus(await admin.get("/api/auth/me"), 200);
});

it("ends one browser session only after step-up and only the caller's own", async () => {
  const token = await signInDevice(anon, admin);
  const other = await signInDevice(anon, admin);
  const known = new Set((await listed(token)).map((entry) => entry.id));
  const target = await browserFor(ADMIN);
  const id = (await listed(token)).find((entry) => !known.has(entry.id))!.id;
  const member = await inviteUser(app, admin, memberInput);
  const memberToken = await signInDevice(anon, member);

  const refused = expectError(await device(token, "DELETE", `${LIST}/${id}`), 403, "step_up_required");
  expect(refused.json().actionClass).toBe("account-security");
  expectStatus(await target.get("/api/auth/me"), 200);

  await stepUp(token, ADMIN);
  // A grant belongs to the device that earned it.
  expectError(await device(other, "DELETE", `${LIST}/${id}`), 403, "step_up_required");
  // Another account's browser session is not found, even with a grant, and stays signed in.
  const memberBrowserId = (await listed(memberToken))[0]!.id;
  expectError(await device(token, "DELETE", `${LIST}/${memberBrowserId}`), 404, "not_found");
  expectError(await device(token, "DELETE", `${LIST}/${randomUUID()}`), 404, "not_found");
  expectStatus(await member.get("/api/auth/me"), 200);

  const before = app.db.select().from(sessions).all().length;
  const ended = expectStatus(await device(token, "DELETE", `${LIST}/${id}`), 204);
  expect(ended.headers["cache-control"]).toBe("no-store");
  expect(app.db.select().from(sessions).all()).toHaveLength(before - 1);
  expect((await listed(token)).map((entry) => entry.id)).not.toContain(id);
  expectError(await device(token, "DELETE", `${LIST}/${id}`), 404, "not_found");
  // Exactly that browser session ended. The first browser, the devices and the other account stay signed in.
  expectStatus(await target.get("/api/auth/me"), 401);
  expectStatus(await admin.get("/api/auth/me"), 200);
  for (const current of [token, other, memberToken]) expectStatus(await device(current, "GET", "/api/auth/me"), 200);
  const entry = app.db.select().from(auditEvents).where(eq(auditEvents.action, "auth.logout")).all().at(-1);
  expect(entry?.details).toEqual({ browserSession: id });
  expect(entry?.actorId).toBe(await admin.id());
});

it("ends every other session and keeps the calling device signed in", async () => {
  const token = await signInDevice(anon, admin);
  const other = await signInDevice(anon, admin);
  const browser = await browserFor(ADMIN);
  const member = await inviteUser(app, admin, memberInput);
  const memberToken = await signInDevice(anon, member);
  const space = await admin.personalWorkspace();
  const apiToken = expectStatus(await admin.post("/api/tokens", { name: "Kept", workspaceIds: [space], readOnly: true, expiresInDays: null }), 200).json()
    .token;
  // An approval the browser has given but no device has exchanged yet.
  const pending = await approveDevice(admin);
  // A password sign-in waiting for its second factor.
  const adminId = await admin.id();
  app.db
    .insert(loginChallenges)
    .values({ tokenHash: hashToken(randomUUID()), userId: adminId, expiresAt: new Date(Date.now() + 60_000) } as typeof loginChallenges.$inferInsert)
    .run();

  expectError(await device(token, "POST", OTHERS, {}), 403, "step_up_required");
  await stepUp(token, ADMIN);
  expectError(await device(token, "POST", OTHERS, { keep: "all" }), 400, "invalid_input");
  const done = expectStatus(await device(token, "POST", OTHERS, {}), 200);
  expect(done.headers["cache-control"]).toBe("no-store");
  // The admin's two browsers plus the ceremony's sign-in, and the other device.
  expect(done.json()).toEqual({ ok: true, ended: { browserSessions: 3, deviceSessions: 1 } });

  expectStatus(await device(token, "GET", "/api/auth/me"), 200);
  expect(await listed(token)).toEqual([]);
  expectError(await device(other, "GET", "/api/auth/me"), 401, "session_revoked");
  for (const client of [admin, browser]) expectStatus(await client.get("/api/auth/me"), 401);
  expect(app.db.select().from(loginChallenges).where(eq(loginChallenges.userId, adminId)).all()).toEqual([]);
  expect((await exchangeDevice(anon, pending.searchParams.get("code"))).statusCode).toBe(400);
  // Personal API tokens and agent connections stay, as after the web's sign-out everywhere.
  expectStatus(await anon.request("GET", "/api/auth/me", undefined, bearer(apiToken)), 200);
  // Nothing of another account ends.
  expectStatus(await member.get("/api/auth/me"), 200);
  expectStatus(await device(memberToken, "GET", "/api/auth/me"), 200);
  const entry = app.db.select().from(auditEvents).where(eq(auditEvents.action, "auth.logout")).all().at(-1);
  expect(entry?.details).toEqual({ everywhere: true, exceptDeviceSession: (await device(token, "GET", PATH + "/current")).json().session.id });
  // Ending the others again is harmless.
  expect(expectStatus(await device(token, "POST", OTHERS), 200).json().ended).toEqual({ browserSessions: 0, deviceSessions: 0 });
});

it("gives every role the same controls and refuses disabled accounts and ended devices", async () => {
  const owner = await inviteUser(app, admin, ownerInput);
  const member = await inviteUser(app, admin, memberInput);
  await createUser(app.db, { ...guestInput, role: "guest", locale: "en" });
  const guest = await browserFor(guestInput);
  const shared = randomUUID();
  app.db.insert(workspaces).values({ id: shared, name: "Shared", kind: "shared" }).run();
  app.db
    .insert(workspaceMembers)
    .values([{ workspaceId: shared, userId: await owner.id(), role: "owner" }])
    .run();
  const accounts = [
    ["administrator", admin, ADMIN],
    ["space owner", owner, ownerInput],
    ["member", member, memberInput],
    ["guest", guest, guestInput],
  ] as const;
  for (const [role, browser, credentials] of accounts) {
    const token = await signInDevice(anon, browser);
    const other = await signInDevice(anon, browser);
    const ended = await signInDevice(anon, browser);
    expectStatus(await device(token, "DELETE", `${PATH}/${(await device(ended, "GET", PATH + "/current")).json().session.id}`), 403);
    expectStatus(await browser.delete(`${PATH}/${(await device(ended, "GET", PATH + "/current")).json().session.id}`), 204);
    for (const [method, url] of [
      ["GET", LIST],
      ["POST", OTHERS],
    ] as const) {
      expectError(await device(ended, method, url, method === "POST" ? {} : undefined), 401, "session_revoked");
    }
    const sessionsBefore = await listed(token);
    expect(sessionsBefore.length, role).toBe(1);
    await stepUp(token, credentials);
    const browsers = await listed(token);
    expect(browsers.length, role).toBe(2);
    const original = browsers.find((entry) => entry.id === sessionsBefore[0]!.id)!;
    expectStatus(await device(token, "DELETE", `${LIST}/${original.id}`), 204);
    expectStatus(await browser.get("/api/auth/me"), 401);
    expect(expectStatus(await device(token, "POST", OTHERS, {}), 200).json().ended, role).toEqual({ browserSessions: 1, deviceSessions: 1 });
    expectError(await device(other, "GET", "/api/auth/me"), 401, "session_revoked");
    expectStatus(await device(token, "GET", "/api/auth/me"), 200);
    expectStatus(await browser.post("/api/auth/login", credentials), 200);
  }

  // A disabled account's devices end with it and cannot use the controls.
  const memberToken = await signInDevice(anon, member);
  await stepUp(memberToken, memberInput);
  const memberId = (await device(memberToken, "GET", "/api/auth/me")).json().user.id;
  expectStatus(await admin.patch(`/api/admin/users/${memberId}`, { disabled: true }), 200);
  expect(app.db.select({ disabled: users.disabled }).from(users).where(eq(users.id, memberId)).get()?.disabled).toBe(true);
  for (const [method, url] of [
    ["GET", LIST],
    ["POST", OTHERS],
  ] as const) {
    expectError(await device(memberToken, method, url, method === "POST" ? {} : undefined), 401, "session_revoked");
  }
});
