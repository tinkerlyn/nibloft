import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/auth/password.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { auditEvents, passwordResets, sessions, ssoIdentities, users } from "../src/db/schema.js";
import { Client, setupAdmin } from "./helpers.js";
import { approval, bearer, ORIGIN, PATH, signInDevice } from "./mobile-session-helpers.js";

const M = "/api/machine/v1";
const KEYS = "/api/admin/machine-keys";
const SMTP = { provider: "smtp", from: "nibloft@example.test", smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" } };
const SSO = { label: "Fixture", issuer: "https://idp.example.test", clientId: "fixture-client", clientSecret: "fixture-only", passwordLogin: false };
const MEMBER = { name: "Noor", email: "noor@example.test" };
const PASSWORD = "synthetic-password";
const IDENTITY_ACTION = "accounts:identity-check";
const IDENTITY = { issuer: SSO.issuer, clientId: SSO.clientId, subject: "noor-at-provider" };
const reference = (key: string) => ({ "idempotency-key": key });

let app: FastifyInstance;
let admin: Client;
let dataDir: string;
let mails: { to: string; text: string }[];

async function openApp() {
  const config = loadConfig({
    APP_SECRET: "fixture-secret-0123456789",
    APP_URL: ORIGIN,
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const db = openDb(path.join(dataDir, "instance.sqlite"));
  try {
    return await buildApp({ config, db, mailSender: async (mail) => void mails.push(mail) });
  } catch (error) {
    db.$client.close();
    throw error;
  }
}

async function closeApp() {
  await app.close();
  app.db.$client.close();
}

beforeEach(async () => {
  dataDir = makeTestTempDir("staged-accounts-");
  mails = [];
  app = await openApp();
  admin = await setupAdmin(app);
});

afterEach(async () => {
  try {
    if (app?.db.$client.open) await closeApp();
  } finally {
    await removeTestTempDir(dataDir);
  }
});

type Scope = { kind: "instance" } | { kind: "account" | "team"; id: string };

async function issue(action: string, scope: Scope = { kind: "instance" }) {
  const response = await admin.post(KEYS, { name: action, scope, actions: [action] });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as { secret: string; key: { id: string } };
}

function machine(secret: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Client(app).request(method, M + url, body, { ...bearer(secret), ...headers });
}

function stage(secret: string, key = "stage-noor", input = MEMBER) {
  return machine(secret, "POST", "/accounts/staged", input, reference(key));
}

function activate(secret: string, id: string, policyRevision: number, key = "activate-noor") {
  return machine(secret, "POST", `/accounts/${id}/activate`, { policyRevision }, reference(key));
}

function policy(secret: string, id: string, revision: number) {
  return machine(secret, "PATCH", `/accounts/${id}/policy`, { features: { publicLinks: false } }, { "if-match": `"${revision}"` });
}

function checkIdentity(secret: string, id: string, identity = IDENTITY) {
  return machine(secret, "POST", `/accounts/${id}/identity-check`, identity);
}

function accountId(response: LightMyRequestResponse): string {
  expect(response.statusCode, response.body).toBe(201);
  return response.json().account.id;
}

function readUser(id: string) {
  return app.db.select().from(users).where(eq(users.id, id)).get();
}

it("projects pending activation only for a staged member in the browser admin user list", async () => {
  await admin.put("/api/admin/mail", SMTP);
  const { secret } = await issue("accounts:write");
  const pending = accountId(await stage(secret));
  const canceled = accountId(await stage(secret, "stage-canceled", { name: "Canceled", email: "canceled@example.test" }));
  app.db.insert(users).values({ id: "ordinary-disabled", name: "Disabled", email: "disabled@example.test", passwordHash: "fixture", disabled: true }).run();

  const listPath = "/api/admin/users";
  expect((await new Client(app).get(listPath)).statusCode).toBe(401);
  expect((await new Client(app).request("GET", listPath, undefined, bearer(secret))).statusCode).toBe(401);
  expect((await admin.patch(`${listPath}/${canceled}`, { disabled: true })).statusCode).toBe(200);
  const response = await admin.get(listPath);
  expect(response.statusCode).toBe(200);
  const projected = response.json().users;
  expect(projected.filter((user: { pendingActivation?: boolean }) => user.pendingActivation)).toEqual([
    expect.objectContaining({ id: pending, role: "member", disabled: true, pendingActivation: true }),
  ]);
  expect(projected).toContainEqual(expect.objectContaining({ id: canceled, disabled: true }));
  expect(projected).toContainEqual(expect.objectContaining({ id: "ordinary-disabled", disabled: true }));
  expect(response.body).not.toContain("provisioningState");

  const policyWriter = await issue("policy:write", { kind: "account", id: pending });
  expect((await policy(policyWriter.secret, pending, 0)).statusCode).toBe(200);
  expect((await activate(secret, pending, 1)).statusCode).toBe(200);
  const active = (await admin.get(listPath)).json().users.find((user: { id: string }) => user.id === pending);
  expect(active.disabled).toBe(false);
  expect(active).not.toHaveProperty("pendingActivation");
});

function nativePassword(client: Client, password: string) {
  return client.post(PATH + "/password", {
    clientId: MOBILE_CLIENT_ID,
    email: MEMBER.email,
    password,
    device: { deviceName: "Test iPad", platform: "iPadOS", appVersion: "1.0" },
  });
}

async function assertAdmissionBlocked(id: string) {
  const visitor = new Client(app);
  expect((await visitor.post("/api/auth/forgot", { email: MEMBER.email })).json()).toEqual({ ok: true });
  expect((await visitor.post("/api/auth/reset", { token: "invalid-reset-token", password: PASSWORD })).statusCode).toBe(404);
  expect((await visitor.post("/api/auth/login", { email: MEMBER.email, password: PASSWORD })).json()).toMatchObject({ error: "disabled" });
  expect((await nativePassword(visitor, PASSWORD)).json()).toMatchObject({ error: "disabled" });
  expect((await visitor.post(PATH + "/authorize", approval, { origin: ORIGIN })).statusCode).toBe(401);
  expect(app.db.select().from(passwordResets).where(eq(passwordResets.userId, id)).all()).toEqual([]);
  expect(app.db.select().from(sessions).where(eq(sessions.userId, id)).all()).toEqual([]);
  await app.mailer.idle();
  expect(mails).toEqual([]);
}

it("starts disabled in the original INSERT and stays closed through a refusal and a restart", async () => {
  await admin.put("/api/admin/mail", SMTP);
  const writer = (await issue("accounts:write")).secret;
  app.db.$client.exec(`
    CREATE TRIGGER check_initial_staged_account BEFORE INSERT ON users
    WHEN NEW.email = 'noor@example.test' AND (NEW.disabled <> 1 OR NEW.provisioning_state IS NOT 'staged')
    BEGIN SELECT RAISE(ABORT, 'staged account started enabled'); END;
  `);
  const created = await stage(writer);
  const id = accountId(created);
  expect(created.json()).toEqual({
    account: { id, role: "member", disabled: true, createdAt: expect.any(String) },
    activation: "pending",
  });
  expect(created.cookies).toEqual([]);
  expect((await stage(writer)).headers["idempotent-replayed"]).toBe("true");
  expect((await stage(writer, "stage-other")).json().error).toBe("email_taken");
  const instancePolicy = (await issue("policy:write")).secret;
  expect((await machine(instancePolicy, "PATCH", "/instance/policy", { features: { publicLinks: false } }, { "if-match": '"0"' })).statusCode).toBe(200);
  expect((await activate(writer, id, 0)).json().error).toBe("account_policy_required");

  // Give the fixture a known password so the admissions exercise the disabled check after password verification.
  app.db
    .update(users)
    .set({ passwordHash: await hashPassword(PASSWORD) })
    .where(eq(users.id, id))
    .run();
  await assertAdmissionBlocked(id);
  await closeApp();
  app = await openApp();
  expect(readUser(id)).toMatchObject({ disabled: true, provisioningState: "staged", emailVerified: false });
  expect((await activate(writer, id, 0)).json().error).toBe("account_policy_required");
  await assertAdmissionBlocked(id);
});

it("uses independent policy keys, compares the live account revision, and admits ordinary recovery only after activation", async () => {
  await admin.put("/api/admin/mail", SMTP);
  const writer = (await issue("accounts:write")).secret;
  const id = accountId(await stage(writer));
  const otherId = accountId(await stage(writer, "stage-other", { name: "Other", email: "other@example.test" }));
  const scope = { kind: "account", id } as const;
  const read = await issue("policy:read", scope);
  const write = await issue("policy:write", scope);
  const rotate = await admin.post(`${KEYS}/${read.key.id}/rotate`, { overlapMinutes: 0 });
  expect(rotate.statusCode, rotate.body).toBe(200);
  const reader = rotate.json().secret as string;
  const forbiddenKey = await admin.post(KEYS, { name: "Overbroad", scope, actions: ["policy:read", "usage:read"] });
  expect(forbiddenKey.statusCode).toBe(404);
  expect((await machine(reader, "GET", `/accounts/${id}/policy`)).headers.etag).toBe('"0"');
  expect((await machine(reader, "GET", `/accounts/${otherId}/policy`)).statusCode).toBe(404);
  expect((await policy(reader, id, 0)).statusCode).toBe(403);
  expect((await policy(writer, id, 0)).statusCode).toBe(403);
  expect((await machine(writer, "GET", `/accounts/${id}/policy`)).statusCode).toBe(403);
  expect((await machine(write.secret, "GET", `/accounts/${id}/policy`)).statusCode).toBe(403);
  expect((await activate(write.secret, id, 1)).statusCode).toBe(404);
  expect((await activate((await issue("policy:write")).secret, id, 1)).statusCode).toBe(403);
  expect((await stage(reader)).statusCode).toBe(404);
  expect((await admin.post(M + "/accounts/staged", MEMBER, reference("no-key"))).statusCode).toBe(401);
  expect((await machine(writer, "POST", "/accounts/staged", MEMBER)).statusCode).toBe(428);
  const withPassword = await machine(writer, "POST", "/accounts/staged", { ...MEMBER, password: PASSWORD }, reference("password"));
  expect(withPassword.statusCode).toBe(400);
  expect(withPassword.body).not.toContain(PASSWORD);
  expect((await machine(writer, "POST", "/accounts", { ...MEMBER, staged: true })).statusCode).toBe(400);
  expect((await machine(writer, "POST", `/accounts/${id}/activate`, { policyRevision: 1 })).statusCode).toBe(428);

  expect((await policy(write.secret, id, 0)).headers.etag).toBe('"1"');
  expect((await policy(write.secret, id, 1)).headers.etag).toBe('"2"');
  expect((await activate(writer, otherId, 2)).json().error).toBe("account_policy_required");
  const stale = await activate(writer, id, 1);
  expect(stale.statusCode).toBe(412);
  expect(stale.json()).toMatchObject({ error: "policy_revision_conflict", revision: 2 });
  expect(readUser(id)?.disabled).toBe(true);
  expect((await machine(reader, "GET", `/accounts/${id}/policy`)).json()).toMatchObject({ revision: 2, features: { publicLinks: false } });
  const activated = await activate(writer, id, 2);
  expect(activated.statusCode, activated.body).toBe(200);
  expect(activated.json()).toEqual({ account: { id, disabled: false }, activation: "password_reset", policyRevision: 2 });
  await closeApp();
  app = await openApp();
  const replay = await activate(writer, id, 2);
  expect(replay.body).toBe(activated.body);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect((await activate(writer, id, 2, "fresh-activation")).json().error).toBe("account_activation_unavailable");
  expect((await policy(write.secret, id, 2)).headers.etag).toBe('"3"');
  expect((await activate(writer, id, 2)).statusCode).toBe(412);
  expect((await activate(writer, id, 3)).statusCode).toBe(422);
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.enabled")).all()).toHaveLength(1);
  expect(activated.cookies).toEqual([]);
  expect(mails).toEqual([]);

  const visitor = new Client(app);
  await visitor.post("/api/auth/forgot", { email: MEMBER.email });
  await app.mailer.idle();
  expect(mails).toHaveLength(1);
  expect(mails[0]?.to).toBe(MEMBER.email);
  const token = /\/reset\/([\w-]+)/.exec(mails[0]!.text)![1];
  expect((await visitor.post("/api/auth/reset", { token, password: PASSWORD })).statusCode).toBe(200);
  expect((await visitor.post("/api/auth/login", { email: MEMBER.email, password: PASSWORD })).json().user).toMatchObject({ id, emailVerified: false });
  expect((await nativePassword(new Client(app), PASSWORD)).statusCode).toBe(200);
  const device = await signInDevice(new Client(app), visitor);
  expect((await new Client(app).request("GET", PATH + "/current", undefined, bearer(device.access_token))).statusCode).toBe(200);
});

it("discovers and rotates a staged identity-only key before activation and requires a separately confirmed SSO link", async () => {
  expect((await admin.put("/api/admin/mail", SMTP)).statusCode).toBe(200);
  expect((await admin.put("/api/admin/sso", { ...SSO, passwordLogin: true })).statusCode).toBe(200);
  const writer = (await issue("accounts:write")).secret;
  const id = accountId(await stage(writer));
  const otherId = accountId(await stage(writer, "stage-other", { name: "Other", email: "other@example.test" }));
  const scope = { kind: "account", id } as const;
  const grant = { name: "Verifier", scope, actions: [IDENTITY_ACTION, IDENTITY_ACTION] };
  expect((await new Client(app).post(KEYS, grant, bearer(writer))).statusCode).toBe(401);
  expect((await admin.post(KEYS, grant, { origin: "https://other.example.test" })).statusCode).toBe(403);
  for (const action of ["policy:read", "policy:write", "usage:read", "audit:read", "backup:run"]) {
    expect((await admin.post(KEYS, { ...grant, actions: [IDENTITY_ACTION, action] })).statusCode).toBe(404);
  }
  const issued = await admin.post(KEYS, grant);
  expect(issued.statusCode, issued.body).toBe(200);
  const original = issued.json();
  const discovery = await machine(original.secret, "GET", "/instance");
  expect(discovery.statusCode).toBe(200);
  expect(discovery.headers["cache-control"]).toBe("no-store");
  expect(discovery.json()).toMatchObject({
    api: { version: 1 },
    instanceId: (await new Client(app).get("/api/mobile/discovery")).json().instanceId,
    key: { id: original.key.id, scope, actions: [IDENTITY_ACTION], status: "active" },
  });
  expect(discovery.body).not.toContain(original.secret);
  const rotated = await admin.post(`${KEYS}/${original.key.id}/rotate`, { overlapMinutes: 0 });
  expect(rotated.statusCode, rotated.body).toBe(200);
  const { key, secret } = rotated.json();
  expect(key).toMatchObject({ scope, actions: [IDENTITY_ACTION], rotatedFrom: original.key.id });
  expect((await machine(original.secret, "GET", "/instance")).statusCode).toBe(401);
  expect((await checkIdentity(original.secret, id)).statusCode).toBe(401);
  const disposable = await issue(IDENTITY_ACTION, scope);
  expect((await machine(disposable.secret, "DELETE", "/key")).statusCode).toBe(204);
  expect((await machine(disposable.secret, "GET", "/instance")).statusCode).toBe(401);
  expect((await checkIdentity(disposable.secret, id)).statusCode).toBe(401);

  const policyWriter = await issue("policy:write", scope);
  expect((await policy(secret, id, 0)).json().error).toBe("machine_action_not_allowed");
  expect((await checkIdentity(policyWriter.secret, id)).statusCode).toBe(403);
  expect((await policy(policyWriter.secret, id, 0)).headers.etag).toBe('"1"');
  // Even an exact binding present in storage cannot attest a disabled, staged account.
  app.db.insert(ssoIdentities).values({ userId: id, issuer: IDENTITY.issuer, subject: IDENTITY.subject }).run();
  await closeApp();
  app = await openApp();
  const afterRestart = await machine(secret, "GET", "/instance");
  expect(afterRestart.statusCode).toBe(200);
  expect(afterRestart.json()).toMatchObject({ instanceId: discovery.json().instanceId, key: { id: key.id, scope, actions: [IDENTITY_ACTION] } });
  const miss = await checkIdentity(secret, id);
  expect(miss.statusCode).toBe(404);
  expect(miss.headers["cache-control"]).toBe("no-store");
  expect(miss.json()).toEqual({ error: "not_found", message: expect.any(String) });
  expect((await checkIdentity(secret, otherId)).body).toBe(miss.body);
  app.db.delete(ssoIdentities).where(eq(ssoIdentities.userId, id)).run();

  expect((await activate(writer, id, 1)).statusCode).toBe(200);
  expect((await checkIdentity(secret, id)).body).toBe(miss.body);
  expect(mails).toEqual([]);
  const person = new Client(app);
  await person.post("/api/auth/forgot", { email: MEMBER.email });
  await app.mailer.idle();
  const token = /\/reset\/([\w-]+)/.exec(mails[0]!.text)![1];
  expect((await person.post("/api/auth/reset", { token, password: PASSWORD })).statusCode).toBe(200);
  expect((await person.post("/api/auth/login", { email: MEMBER.email, password: PASSWORD })).statusCode).toBe(200);

  // Stub the external provider exchange while exercising the server's real link review and confirmation.
  const linkPath = "/api/auth/sso/link";
  const { revision } = (await person.get(linkPath)).json().provider;
  vi.spyOn(app.sso, "begin").mockResolvedValueOnce({ url: SSO.issuer + "/authorize", state: "link.fixture", nonce: "fixture", verifier: "fixture", revision });
  vi.spyOn(app.sso, "finish").mockResolvedValueOnce({ issuer: IDENTITY.issuer, subject: IDENTITY.subject, email: null, emailVerified: null, name: null });
  expect((await person.post(linkPath + "/start", { revision, password: PASSWORD })).statusCode).toBe(200);
  expect((await person.get("/api/auth/sso/callback?code=fixture&state=link.fixture")).headers.location).toBe("/account/security?ssoLink=review");
  const { confirmation } = (await person.get(linkPath)).json().review;
  expect((await checkIdentity(secret, id)).body).toBe(miss.body);
  expect((await person.post(linkPath + "/confirm", { confirmation, accept: true })).statusCode).toBe(200);
  const matched = await checkIdentity(secret, id);
  expect(matched.statusCode).toBe(200);
  expect(matched.json()).toEqual({ matched: true });
  expect((await checkIdentity(secret, id, { ...IDENTITY, clientId: "other-client" })).body).toBe(miss.body);
  expect((await checkIdentity(secret, otherId)).body).toBe(miss.body);
  expect((await machine(writer, "POST", `/accounts/${id}/disable`)).statusCode).toBe(200);
  expect((await machine(secret, "GET", "/instance")).statusCode).toBe(401);
  expect((await checkIdentity(secret, id)).body).toBe(miss.body);
});

it("requires the normal mail and password prerequisites on new stage and activation writes", async () => {
  const writer = (await issue("accounts:write")).secret;
  expect((await stage(writer)).json().error).toBe("mail_unavailable");
  await admin.put("/api/admin/mail", SMTP);
  await admin.put("/api/admin/sso", SSO);
  expect((await stage(writer)).json().error).toBe("sso_only");
  await admin.delete("/api/admin/sso");
  const id = accountId(await stage(writer));
  const policyWriter = (await issue("policy:write")).secret;
  expect((await policy(policyWriter, id, 0)).statusCode).toBe(200);
  await admin.delete("/api/admin/mail");
  expect((await activate(writer, id, 1)).json().error).toBe("mail_unavailable");
  await admin.put("/api/admin/mail", SMTP);
  await admin.put("/api/admin/sso", SSO);
  expect((await activate(writer, id, 1)).json().error).toBe("sso_only");
  expect(readUser(id)?.disabled).toBe(true);
  expect(mails).toEqual([]);
  await admin.delete("/api/admin/sso");
  app.db.$client.exec(`
    CREATE TRIGGER reject_activation_receipt BEFORE INSERT ON machine_idempotency
    WHEN NEW.idempotency_key = 'activate-noor'
    BEGIN SELECT RAISE(ABORT, 'activation receipt unavailable'); END;
  `);
  expect((await activate(writer, id, 1)).statusCode).toBe(500);
  expect(readUser(id)).toMatchObject({ disabled: true, provisioningState: "staged" });
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.enabled")).all()).toEqual([]);
  app.db.$client.exec("DROP TRIGGER reject_activation_receipt");
  expect((await activate(writer, id, 1)).statusCode).toBe(200);
});

it.each(["machine", "administrator", "SCIM"] as const)("preserves an explicit disable by %s even if the staged account was already disabled", async (via) => {
  await admin.put("/api/admin/mail", SMTP);
  const writer = (await issue("accounts:write")).secret;
  const id = accountId(await stage(writer));
  const policyKey = (await issue("policy:write", { kind: "account", id })).secret;
  const verifier = await issue(IDENTITY_ACTION, { kind: "account", id });
  expect((await policy(policyKey, id, 0)).statusCode).toBe(200);
  expect((await machine(writer, "POST", `/accounts/${id}/restore`)).statusCode).toBe(409);
  expect((await admin.patch(`/api/admin/users/${id}`, { disabled: false })).statusCode).toBe(409);
  expect((await admin.put("/api/admin/sso", { ...SSO, passwordLogin: true })).statusCode).toBe(200);
  const scimResponse = await admin.post("/api/admin/sso/scim-token");
  expect(scimResponse.statusCode, scimResponse.body).toBe(200);
  const scim = scimResponse.json().token;
  const directoryUser = `/api/scim/v2/Users/${id}`;
  const scimRestore = () => new Client(app).request("PUT", directoryUser, { active: true }, bearer(scim));
  expect((await scimRestore()).statusCode).toBe(409);
  if (via === "machine") expect((await machine(writer, "POST", `/accounts/${id}/disable`)).statusCode).toBe(200);
  if (via === "administrator") expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
  if (via === "SCIM") expect((await new Client(app).request("DELETE", directoryUser, undefined, bearer(scim))).statusCode).toBe(204);
  expect(readUser(id)).toMatchObject({ disabled: true, provisioningState: "revoked" });
  expect((await activate(writer, id, 1)).json().error).toBe("account_activation_unavailable");
  expect((await policy(policyKey, id, 1)).statusCode).toBe(401);
  expect((await machine(verifier.secret, "GET", "/instance")).statusCode).toBe(401);
  expect((await checkIdentity(verifier.secret, id)).statusCode).toBe(404);
  expect((await admin.post(KEYS, { name: "Verifier", scope: { kind: "account", id }, actions: [IDENTITY_ACTION] })).statusCode).toBe(404);
  expect((await admin.post(`${KEYS}/${verifier.key.id}/rotate`)).statusCode).toBe(404);
  expect((await admin.delete(`${KEYS}/${verifier.key.id}`)).statusCode).toBe(200);
  expect((await checkIdentity(verifier.secret, id)).statusCode).toBe(401);
  expect((await machine(writer, "POST", `/accounts/${id}/restore`)).statusCode).toBe(409);
  expect((await scimRestore()).statusCode).toBe(409);
});

it("serializes a disable racing activation and refuses replay after disable and explicit restore", async () => {
  await admin.put("/api/admin/mail", SMTP);
  const writer = await issue("accounts:write");
  const secret = writer.secret;
  const policyWriter = (await issue("policy:write")).secret;
  const first = accountId(await stage(secret));
  expect((await policy(policyWriter, first, 0)).statusCode).toBe(200);
  const verifier = await issue(IDENTITY_ACTION, { kind: "account", id: first });
  expect((await machine(secret, "POST", `/accounts/${first}/activate`, { policyRevision: 1, password: PASSWORD }, reference("invalid"))).statusCode).toBe(400);
  const [activation, disable, rotation] = await Promise.all([
    activate(secret, first, 1),
    machine(secret, "POST", `/accounts/${first}/disable`, undefined, reference("race-disable")),
    admin.post(`${KEYS}/${verifier.key.id}/rotate`, { overlapMinutes: 5 }),
  ]);
  expect([200, 409]).toContain(activation.statusCode);
  expect(disable.statusCode).toBe(200);
  expect(readUser(first)?.disabled).toBe(true);
  expect((await activate(secret, first, 1)).statusCode).toBe(409);
  expect([200, 404]).toContain(rotation.statusCode);
  for (const verifierSecret of rotation.statusCode === 200 ? [verifier.secret, rotation.json().secret] : [verifier.secret]) {
    expect((await machine(verifierSecret, "GET", "/instance")).statusCode).toBe(401);
    expect((await checkIdentity(verifierSecret, first)).statusCode).toBe(404);
  }

  const second = accountId(await stage(secret, "stage-second", { name: "Second", email: "second@example.test" }));
  expect((await policy(policyWriter, second, 0)).statusCode).toBe(200);
  expect((await activate(secret, second, 1, "activate-second")).statusCode).toBe(200);
  expect((await machine(secret, "POST", `/accounts/${second}/disable`)).statusCode).toBe(200);
  expect((await activate(secret, second, 1, "activate-second")).statusCode).toBe(409);
  expect((await machine(secret, "POST", `/accounts/${second}/restore`)).statusCode).toBe(200);
  expect((await activate(secret, second, 1, "activate-second")).statusCode).toBe(409);

  const legacy = await machine(secret, "POST", "/accounts", { name: "Legacy", email: "legacy@example.test" });
  const legacyId = accountId(legacy);
  expect(legacy.json()).toMatchObject({ account: { disabled: false }, activation: "password_reset" });
  expect((await machine(secret, "POST", `/accounts/${legacyId}/disable`)).statusCode).toBe(200);
  expect((await policy(policyWriter, legacyId, 0)).statusCode).toBe(200);
  expect((await activate(secret, legacyId, 1, "activate-legacy")).statusCode).toBe(409);
  expect(readUser(legacyId)).toMatchObject({ disabled: true, provisioningState: null });
  expect((await admin.post(KEYS, { name: "Verifier", scope: { kind: "account", id: legacyId }, actions: [IDENTITY_ACTION] })).statusCode).toBe(404);
  const third = accountId(await stage(secret, "stage-third", { name: "Third", email: "third@example.test" }));
  expect((await policy(policyWriter, third, 0)).statusCode).toBe(200);
  expect((await admin.delete(`${KEYS}/${writer.key.id}`)).statusCode).toBe(200);
  expect((await activate(secret, third, 1, "activate-third")).statusCode).toBe(401);
  expect(readUser(third)?.disabled).toBe(true);
});
