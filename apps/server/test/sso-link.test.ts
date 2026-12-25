import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSession } from "../src/auth/sessions.js";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { auditEvents, sessions, ssoIdentities, users } from "../src/db/schema.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

const PATH = "/api/auth/sso/link";
const CALLBACK = "/api/auth/sso/callback";
const REVIEW = "/account/security?ssoLink=review";
const FAILED = "/account/security?ssoLink=failed";
const password = "alice-password";
let app: FastifyInstance;
let admin: Client;
let alice: Client;
let aliceId: string;
let provider: FakeOidc;

const settings = () => ({
  label: "Example Provider", issuer: provider.issuer, clientId: provider.clientId, clientSecret: provider.clientSecret, linkByEmail: true,
});
const bindings = () => app.db.select().from(ssoIdentities).all();
const review = async (client = alice) => (await client.get(PATH)).json().review;

async function begin(client = alice, secret = password, extra = {}) {
  const { provider } = (await client.get(PATH)).json();
  return client.post(`${PATH}/start`, { revision: provider.revision, password: secret, ...extra });
}

async function authorize(client = alice, passwordAttempt = password, subject = "alice-at-provider") {
  const start = await begin(client, passwordAttempt);
  expect(start.statusCode).toBe(200);
  const { url } = start.json();
  expect(new URL(url).searchParams.get("max_age")).toBe("0");
  return provider.authorize(url, { sub: subject, auth_time: Math.floor(Date.now() / 1000) });
}

beforeEach(async () => {
  provider = await startFakeOidc();
  app = await makeApp(undefined, { SSO_STRICT_LINKING: "true" });
  admin = await setupAdmin(app);
  alice = await inviteUser(app, admin, { email: "alice@example.test", name: "Alice", password, locale: "en" });
  aliceId = await alice.id();
  expect((await admin.put("/api/admin/sso", settings())).statusCode).toBe(200);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await provider.close();
});

it("links a legacy account only after reviewing both fresh proofs, and keeps its local session and identity", async () => {
  app.db.update(users).set({ ssoSubject: "historical", emailVerified: true }).where(eq(users.id, aliceId)).run();
  const login = await app.inject("/api/auth/sso/start");
  const original = login.cookies.find((cookie) => cookie.name === "nibloft_sso")!;
  const loginGrant = provider.authorize(login.headers.location!, { sub: "historical", email: "alice@example.test", email_verified: true });
  const denied = await app.inject({ url: `${CALLBACK}?${loginGrant}`, headers: { cookie: `nibloft_sso=${original.value}` } });
  expect(denied.headers.location).toBe("/login?sso_error=not_linked");
  expect(bindings()).toEqual([]);
  expect((await begin(alice, "wrong-password")).statusCode).toBe(400);

  const localCookie = alice.cookie;
  const before = app.db.select().from(sessions).all();
  const grant = await authorize();
  const returned = await alice.get(`${CALLBACK}?${grant}&next=/elsewhere&invite=unrelated`);
  expect(returned.headers.location).toBe(REVIEW);
  expect(returned.cookies).toEqual([]);
  expect(returned.headers["cache-control"]).toBe("no-store");
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(FAILED);
  const pending = await review();
  expect(pending).toMatchObject({ issuer: provider.issuer, subject: "alice-at-provider", email: null });
  expect(bindings()).toEqual([]);
  expect(await review(admin)).toBeNull();
  expect((await admin.post(`${PATH}/confirm`, { confirmation: pending.confirmation, accept: true })).statusCode).toBe(409);
  const results = await Promise.all([true, true].map((accept) => alice.post(`${PATH}/confirm`, { confirmation: pending.confirmation, accept })));
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
  expect(results.flatMap((result) => result.cookies)).toEqual([]);
  expect(app.db.select().from(sessions).all()).toEqual(before);
  expect(alice.cookie).toBe(localCookie);
  expect(bindings()).toEqual([{ userId: aliceId, issuer: provider.issuer, subject: "alice-at-provider" }]);
  expect(app.db.select().from(users).where(eq(users.id, aliceId)).get()?.ssoSubject).toBe("historical");
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "sso.identity_linked")).all()).toHaveLength(1);

  const signIn = await app.inject("/api/auth/sso/start");
  const newGrant = provider.authorize(signIn.headers.location!, { sub: "alice-at-provider" });
  const client = new Client(app);
  await client.request("GET", `${CALLBACK}?${newGrant}`, undefined, { cookie: `nibloft_sso=${signIn.cookies[0]!.value}` });
  expect(await client.id()).toBe(aliceId);
  expect((await begin(alice)).statusCode).toBe(409);
});

it("requires a fresh provider authentication in this session and rejects abandoned or old consent", async () => {
  for (const auth_time of [undefined, Math.floor(Date.now() / 1000) - 5]) {
    const url = (await begin()).json().url;
    const grant = provider.authorize(url, { sub: "alice", auth_time });
    expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(FAILED);
  }
  const grant = await authorize();
  const anotherBrowser = new Client(app);
  expect((await anotherBrowser.post("/api/auth/login", { email: "alice@example.test", password })).statusCode).toBe(200);
  expect((await anotherBrowser.get(`${CALLBACK}?${grant}`)).headers.location).toBe(FAILED);
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(REVIEW);
  const abandoned = await review();
  const newGrant = await authorize();
  expect((await alice.get(`${CALLBACK}?${newGrant}`)).headers.location).toBe(REVIEW);
  const latest = await review();
  expect((await alice.post(`${PATH}/confirm`, { confirmation: abandoned.confirmation, accept: true })).statusCode).toBe(409);
  expect((await alice.post(`${PATH}/confirm`, { confirmation: latest.confirmation, accept: false })).statusCode).toBe(200);
  expect((await alice.post(`${PATH}/confirm`, { confirmation: latest.confirmation, accept: true })).statusCode).toBe(409);
  expect(bindings()).toEqual([]);
});

it("expires both the provider return and the review after the local proof times out", async () => {
  const now = Date.now();
  const grant = await authorize();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60_000);
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(FAILED);
  clock.mockRestore();
  const freshGrant = await authorize();
  expect((await alice.get(`${CALLBACK}?${freshGrant}`)).headers.location).toBe(REVIEW);
  const pending = await review();
  vi.spyOn(Date, "now").mockReturnValue(pending.expiresAt);
  expect(await review()).toBeNull();
  expect((await alice.post(`${PATH}/confirm`, { confirmation: pending.confirmation, accept: true })).statusCode).toBe(409);
  expect(bindings()).toEqual([]);
});

it("rejects consent across provider revisions before local proof, during authorization and at confirmation", async () => {
  const previous = (await alice.get(PATH)).json().provider.revision;
  const originalGrant = await authorize();
  const replacement = await startFakeOidc();
  try {
    expect((await admin.put("/api/admin/sso", { ...settings(), issuer: replacement.issuer })).statusCode).toBe(200);
    expect((await begin(alice, password, { revision: previous })).statusCode).toBe(409);
    expect((await alice.get(`${CALLBACK}?${originalGrant}`)).headers.location).toBe(FAILED);
    expect((await admin.put("/api/admin/sso", settings())).statusCode).toBe(200);
  } finally {
    await replacement.close();
  }
  const grant = await authorize();
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(REVIEW);
  const pending = await review();
  expect((await admin.put("/api/admin/sso", { ...settings(), label: "Revised" })).statusCode).toBe(200);
  expect((await alice.post(`${PATH}/confirm`, { confirmation: pending.confirmation, accept: true })).statusCode).toBe(409);
  expect(bindings()).toEqual([]);
});

it("uses the account's second factor and consumes recovery codes", async () => {
  const setup = (await alice.post("/api/auth/2fa/setup", { password })).json();
  const enabled = await alice.post("/api/auth/2fa/enable", { code: totpCode(setup.secret, currentStep()) });
  expect(enabled.statusCode).toBe(200);
  const code = enabled.json().recoveryCodes[0];
  expect((await begin()).statusCode).toBe(400);
  const start = await begin(alice, password, { code });
  expect(start.statusCode).toBe(200);
  expect((await begin(alice, password, { code })).statusCode).toBe(400);
  const grant = provider.authorize(start.json().url, { sub: "alice", auth_time: Math.floor(Date.now() / 1000) });
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(FAILED);
  expect(bindings()).toEqual([]);
  const ready = await begin(alice, password, { code: enabled.json().recoveryCodes[1] });
  expect(ready.statusCode).toBe(200);
  const freshGrant = provider.authorize(ready.json().url, { sub: "alice", auth_time: Math.floor(Date.now() / 1000) });
  expect((await alice.get(`${CALLBACK}?${freshGrant}`)).headers.location).toBe(REVIEW);
  expect((await alice.post(`${PATH}/confirm`, { confirmation: (await review()).confirmation, accept: true })).statusCode).toBe(200);
});

it("refuses disabled accounts and checks the local credential again before saving", async () => {
  const grant = await authorize();
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(REVIEW);
  const pending = await review();
  app.db.update(users).set({ passwordHash: "changed-credential" }).where(eq(users.id, aliceId)).run();
  expect((await alice.post(`${PATH}/confirm`, { confirmation: pending.confirmation, accept: true })).statusCode).toBe(409);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, aliceId)).run();
  expect((await alice.post(`${PATH}/start`, { password, revision: "any" })).statusCode).toBe(401);
  expect(bindings()).toEqual([]);
});

it("keeps a confirmed identity when two different local accounts try to link the same provider identity", async () => {
  const adminGrant = await authorize(admin, ADMIN.password, "shared");
  const aliceGrant = await authorize(alice, password, "shared");
  expect((await admin.get(`${CALLBACK}?${adminGrant}`)).headers.location).toBe(REVIEW);
  expect((await alice.get(`${CALLBACK}?${aliceGrant}`)).headers.location).toBe(REVIEW);
  const adminReview = await review(admin);
  const aliceReview = await review();
  expect((await admin.post(`${PATH}/confirm`, { confirmation: adminReview.confirmation, accept: true })).statusCode).toBe(200);
  expect((await alice.post(`${PATH}/confirm`, { confirmation: aliceReview.confirmation, accept: true })).statusCode).toBe(409);
  expect(bindings()).toEqual([{ userId: await admin.id(), issuer: provider.issuer, subject: "shared" }]);
});

it("preserves the current account's confirmed identity when a review races another binding", async () => {
  const grant = await authorize();
  expect((await alice.get(`${CALLBACK}?${grant}`)).headers.location).toBe(REVIEW);
  const { confirmation } = await review();
  const existing = { userId: aliceId, issuer: provider.issuer, subject: "confirmed-first" };
  app.db.insert(ssoIdentities).values(existing).run();
  expect((await alice.post(`${PATH}/confirm`, { confirmation, accept: true })).statusCode).toBe(409);
  expect(bindings()).toEqual([existing]);
});

it("keeps the provider return and confirmation bound to the local browser credential", async () => {
  const anonymous = new Client(app);
  const device = await signInDevice(anonymous, alice);
  const scim = await admin.post("/api/admin/sso/scim-token");
  expect(scim.statusCode, scim.body).toBe(200);
  const machine = await admin.post("/api/admin/machine-keys", {
    name: "Identity verifier", scope: { kind: "account", id: aliceId }, actions: ["accounts:identity-check"],
  });
  expect(machine.statusCode, machine.body).toBe(200);
  const ssoSession = createSession(app.db, aliceId, undefined, provider.issuer);
  const ssoCookie = `nibloft_session=${ssoSession.token}`;
  const { provider: { revision } } = (await alice.get(PATH)).json();
  const start = { revision, password };
  const grant = await authorize();
  const callback = `${CALLBACK}?${grant}`;
  const noBrowserSession: { name: string; headers: Record<string, string>; status: number }[] = [
    { name: "anonymous", headers: {}, status: 401 },
    { name: "device", headers: bearer(device.access_token), status: 403 },
    { name: "device with browser cookie", headers: { ...bearer(device.access_token), cookie: alice.cookie }, status: 403 },
    { name: "device in cookie", headers: { cookie: `nibloft_session=${device.access_token}` }, status: 401 },
    { name: "SCIM with browser cookie", headers: { ...bearer(scim.json().token), cookie: alice.cookie }, status: 401 },
    { name: "machine key with browser cookie", headers: { ...bearer(machine.json().secret), cookie: alice.cookie }, status: 401 },
  ];
  for (const { name, headers, status } of noBrowserSession) {
    for (const method of ["GET", "HEAD"]) {
      expect((await anonymous.request(method, PATH, undefined, headers)).statusCode, `${name} ${method}`).toBe(status);
    }
    expect((await anonymous.post(`${PATH}/start`, start, headers)).statusCode, name).toBe(status);
    const returned = await anonymous.request("GET", callback, undefined, headers);
    if (name === "anonymous" || name === "device in cookie") {
      expect(returned.statusCode, name).toBe(302);
      expect(returned.headers.location, name).toBe(FAILED);
    } else {
      expect(returned.statusCode, name).toBe(status);
    }
  }
  const ssoStatus = await anonymous.request("GET", PATH, undefined, { cookie: ssoCookie });
  expect(ssoStatus.statusCode).toBe(200);
  expect(ssoStatus.json()).toMatchObject({ localSession: false, review: null });
  expect((await anonymous.post(`${PATH}/start`, start, { cookie: ssoCookie })).statusCode).toBe(401);
  expect((await anonymous.request("GET", callback, undefined, { cookie: ssoCookie })).headers.location).toBe(FAILED);
  expect((await alice.get(callback)).headers.location).toBe(REVIEW);
  const { confirmation } = await review();
  for (const { name, headers, status } of [...noBrowserSession, { name: "SSO cookie", headers: { cookie: ssoCookie }, status: 401 }]) {
    expect((await anonymous.post(`${PATH}/confirm`, { confirmation, accept: true }, headers)).statusCode, name).toBe(status);
  }
  expect(bindings()).toEqual([]);
  expect((await alice.post(`${PATH}/confirm`, { confirmation, accept: true })).statusCode).toBe(200);
  expect(bindings()).toEqual([{ userId: aliceId, issuer: provider.issuer, subject: "alice-at-provider" }]);
});

it("does not accept an unrelated credential, and keeps local administrator recovery when SSO is off or password sign-in is disabled", async () => {
  const revision = (await admin.get(PATH)).json().provider.revision;
  const signedOut = new Client(app);
  expect((await signedOut.post(`${PATH}/start`, { revision, password: ADMIN.password })).statusCode).toBe(401);
  const refused = await admin.post(`${PATH}/start`, { revision, password: ADMIN.password }, { authorization: "Bearer invalid" });
  expect(refused.statusCode).toBe(401);
  expect((await admin.put("/api/admin/sso", { ...settings(), passwordLogin: false })).statusCode).toBe(200);
  expect((await signedOut.post("/api/auth/login", ADMIN)).statusCode).toBe(200);
  expect((await admin.delete("/api/admin/sso")).statusCode).toBe(200);
  expect((await signedOut.get(PATH)).json()).toBeNull();
  expect(await signedOut.id()).toBe(await admin.id());
});
