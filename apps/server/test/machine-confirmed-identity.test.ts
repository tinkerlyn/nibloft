import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { DESKTOP_CLIENT_ID } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { accountMailboxes, auditEvents, machineAudit, machineIdempotency, sessions, ssoIdentities, users, workspaces } from "../src/db/schema.js";
import { Client, setupAdmin } from "./helpers.js";
import { approval, bearer, ORIGIN, PATH, signInDevice } from "./mobile-session-helpers.js";
import { startFakeOidc, type FakeOidc } from "./oidc-fake.js";

const KEYS = "/api/admin/machine-keys";
const CONFIRM = "accounts:identity-confirm";
const MEMBER = { name: "Noor", email: "noor@example.test" };
const SUBJECT = "Noor-at-provider";
const SMTP = { provider: "smtp", from: "nibloft@example.test", smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" } };
const reference = (key: string) => ({ "idempotency-key": key });

let app: FastifyInstance;
let admin: Client;
let provider: FakeOidc;
let dataDir: string;
let mails: unknown[];
/** Holds both actions. */
let writer: string;

async function openApp() {
  const config = loadConfig({
    APP_SECRET: "fixture-secret-0123456789",
    APP_URL: ORIGIN,
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    SSO_STRICT_LINKING: "true",
  });
  const db = openDb(path.join(dataDir, "instance.sqlite"));
  return buildApp({ config, db, mailSender: async (mail) => void mails.push(mail) });
}

async function closeApp() {
  await app.close();
  app.db.$client.close();
}

async function restart() {
  await closeApp();
  app = await openApp();
}

/** Members can't use a password here, and no e-mail is set up. */
async function configureProvider(changes: object = {}) {
  const { issuer, clientId, clientSecret } = provider;
  const saved = await admin.put("/api/admin/sso", { label: "Example ID", issuer, clientId, clientSecret, passwordLogin: false, ...changes });
  expect(saved.statusCode, saved.body).toBe(200);
}

beforeEach(async () => {
  dataDir = makeTestTempDir("confirmed-identity-");
  mails = [];
  provider = await startFakeOidc();
  app = await openApp();
  admin = await setupAdmin(app);
  await configureProvider();
  writer = await issue(["accounts:write", CONFIRM]);
});

afterEach(async () => {
  try {
    if (app?.db.$client.open) await closeApp();
  } finally {
    await provider.close();
    await removeTestTempDir(dataDir);
  }
});

async function issue(actions: string[], scope: object = { kind: "instance" }) {
  const response = await admin.post(KEYS, { name: "Fixture", scope, actions });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().secret as string;
}

const identity = (changes: object = {}) => ({ issuer: provider.issuer, subject: SUBJECT, clientId: provider.clientId, ...changes });
const confirmed = () => ({ ...MEMBER, identity: identity(), emailConfirmed: true });

function machine(secret: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Client(app).request(method, "/api/machine/v1" + url, body, { ...bearer(secret), ...headers });
}
const create = (body: unknown, secret = writer) => machine(secret, "POST", "/accounts", body);
const stage = (body: unknown = confirmed(), key = "stage-noor", secret = writer) => machine(secret, "POST", "/accounts/staged", body, reference(key));
const activate = (id: string, extra: object = { identity: identity() }, key = "activate-noor", secret = writer) =>
  machine(secret, "POST", `/accounts/${id}/activate`, { policyRevision: 1, ...extra }, reference(key));

async function applyPolicy(id: string) {
  const secret = await issue(["policy:write"]);
  const response = await machine(secret, "PATCH", `/accounts/${id}/policy`, { features: { publicLinks: false } }, { "if-match": '"0"' });
  expect(response.headers.etag, response.body).toBe('"1"');
}

function idOf(response: LightMyRequestResponse): string {
  expect(response.statusCode, response.body).toBe(201);
  return response.json().account.id;
}

function expectRefused(response: LightMyRequestResponse, status: number, error: string) {
  expect({ status: response.statusCode, error: response.json().error }).toEqual({ status, error });
  expect(response.body).not.toContain(SUBJECT);
}

/** A sign-in through the provider in a new browser: where it ends, and that browser. */
async function signIn(who: Parameters<FakeOidc["authorize"]>[1] = { sub: SUBJECT }) {
  const start = await app.inject("/api/auth/sso/start");
  const grant = provider.authorize(start.headers.location!, who);
  const browser = new Client(app);
  const returned = await browser.request("GET", `/api/auth/sso/callback?${grant}`, undefined, { cookie: `nibloft_sso=${start.cookies[0]!.value}` });
  return { to: returned.headers.location, browser };
}

const readUser = (id: string) => app.db.select().from(users).where(eq(users.id, id)).get();
const bindings = () => app.db.select().from(ssoIdentities).all();
/** Everything that making an account writes. */
const written = () => ({
  users: app.db.select().from(users).all(),
  bindings: bindings(),
  spaces: app.db.select().from(workspaces).all(),
  receipts: app.db.select().from(machineIdempotency).all(),
});

it("goes from staging over policy and activation to a first sign-in, without a password, a link step or e-mail", async () => {
  const staged = await stage();
  const id = idOf(staged);
  expect(staged.json()).toEqual({ account: { id, role: "member", disabled: true, createdAt: expect.any(String) }, activation: "pending" });
  expect(readUser(id)).toMatchObject({ role: "member", disabled: true, provisioningState: "staged", email: MEMBER.email, emailVerified: true });
  expect(bindings()).toEqual([{ userId: id, issuer: provider.issuer, subject: SUBJECT }]);
  await applyPolicy(id);
  const checker = await issue(["accounts:identity-check"]);
  const check = () => machine(checker, "POST", `/accounts/${id}/identity-check`, identity());

  const expectClosed = async () => {
    const { to, browser } = await signIn({ sub: SUBJECT, email: MEMBER.email, email_verified: true });
    expect(to).toBe("/login?sso_error=disabled");
    expect((await browser.get("/api/auth/me")).statusCode).toBe(401);
    expect((await browser.post(PATH + "/authorize", approval, { origin: ORIGIN })).statusCode).toBe(401);
    expect((await check()).statusCode).toBe(404);
    expect(app.db.select().from(sessions).where(eq(sessions.userId, id)).all()).toEqual([]);
  };
  await expectClosed();
  await restart();
  await expectClosed();

  const activated = await activate(id);
  expect(activated.statusCode, activated.body).toBe(200);
  expect(activated.json()).toEqual({ account: { id, disabled: false }, activation: "sso", policyRevision: 1 });
  const accounts = app.db.select().from(users).all().length;
  const { to, browser } = await signIn();
  expect(to).toBe("/");
  expect((await browser.get("/api/auth/me")).json().user).toMatchObject({ id, role: "member", emailVerified: true });
  expect((await check()).json()).toEqual({ matched: true });

  const device = await signInDevice(new Client(app), browser);
  expect((await new Client(app).request("GET", PATH + "/current", undefined, bearer(device.access_token))).statusCode).toBe(200);
  const codeVerifier = randomBytes(32).toString("base64url");
  const redirectUri = "http://127.0.0.1:53682/callback";
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const desktop = await browser.post(
    "/api/auth/desktop/authorize",
    { ...approval, clientId: DESKTOP_CLIENT_ID, redirectUri, codeChallenge, state: "desktop-state-123", deviceName: "Laptop", platform: "darwin" },
    { origin: ORIGIN },
  );
  expect(desktop.statusCode, desktop.body).toBe(200);
  const code = new URL(desktop.json().redirectUrl).searchParams.get("code");
  const desktopSession = await app.inject({ method: "POST", url: "/api/auth/desktop/token", payload: { code, codeVerifier, redirectUri } });
  expect(desktopSession.statusCode, desktopSession.body).toBe(200);

  expect(app.db.select().from(users).all()).toHaveLength(accounts);
  expect(mails).toEqual([]);
  // The caller's word makes the address verified. It isn't the proof that a message reached the mailbox.
  expect(app.db.select().from(accountMailboxes).all()).toEqual([]);
});

it("makes an active account that can sign in at once, and leaves the address unverified unless the request confirms it", async () => {
  const created = await create({ ...MEMBER, identity: identity() });
  const id = idOf(created);
  expect(created.json()).toEqual({ account: { id, role: "member", disabled: false, createdAt: expect.any(String) }, activation: "sso" });
  expect(readUser(id)?.emailVerified).toBe(false);
  const { to, browser } = await signIn({ sub: SUBJECT, email: MEMBER.email, email_verified: true });
  expect(to).toBe("/");
  expect(await browser.id()).toBe(id);
  expect(readUser(id)?.emailVerified).toBe(false);

  const other = { name: "Other", email: "other@example.test", identity: identity({ subject: "other" }) };
  expect(readUser(idOf(await create({ ...other, emailConfirmed: false })))?.emailVerified).toBe(false);
  const third = { name: "Third", email: "third@example.test", identity: identity({ subject: "third" }), emailConfirmed: true };
  expect(readUser(idOf(await create(third)))?.emailVerified).toBe(true);
});

it("needs the new action next to accounts:write, on an instance key", async () => {
  const before = written();
  const old = await issue(["accounts:write"]);
  const alone = await issue([CONFIRM]);
  for (const secret of [old, alone]) {
    expectRefused(await create(confirmed(), secret), 403, "machine_action_not_allowed");
    expectRefused(await stage(confirmed(), "stage-noor", secret), 403, "machine_action_not_allowed");
  }
  expectRefused(await create(MEMBER, alone), 403, "machine_action_not_allowed");
  expect(written()).toEqual(before);
  const refused = app.db.select().from(machineAudit).where(eq(machineAudit.event, "request.refused")).all();
  expect(refused.map((line) => line.action).sort()).toEqual([CONFIRM, CONFIRM, "accounts:write", "accounts:write", "accounts:write"].sort());

  const id = idOf(await stage());
  await applyPolicy(id);
  expectRefused(await activate(id, undefined, "activate-old", old), 403, "machine_action_not_allowed");
  // Without the action, a key can't turn the identity on by leaving it out either.
  expectRefused(await activate(id, {}, "activate-old", old), 409, "account_identity_mismatch");
  expect(readUser(id)?.disabled).toBe(true);

  const scope = { kind: "account", id: await admin.id() };
  expect((await admin.post(KEYS, { name: "Scoped", scope, actions: [CONFIRM] })).statusCode).toBe(400);
  const team = await machine(await issue(["teams:write"]), "POST", "/teams", { name: "Team" });
  const teamScope = { kind: "team", id: team.json().team.id };
  expect((await admin.post(KEYS, { name: "Scoped", scope: teamScope, actions: [CONFIRM] })).statusCode).toBe(400);
});

it("never touches an existing account, and creates nothing when it refuses", async () => {
  const existing = idOf(await create({ name: "Existing", email: "existing@example.test", identity: identity({ subject: "existing" }) }));
  const unlinked = "unlinked-account";
  app.db.insert(users).values({ id: unlinked, name: "Unlinked", email: "unlinked@example.test", passwordHash: "fixture", disabled: true }).run();
  await admin.post("/api/admin/invitations", { email: "invited@example.test", role: "member" });
  const before = written();
  const cases: [body: object, status: number, error: string][] = [
    [{ ...confirmed(), email: "existing@example.test" }, 409, "email_taken"],
    [{ ...confirmed(), email: "UNLINKED@example.test" }, 409, "email_taken"],
    [{ ...confirmed(), email: "invited@example.test" }, 409, "invitation_pending"],
    [{ ...confirmed(), identity: identity({ subject: "existing" }) }, 409, "identity_taken"],
    // The same provider, written with the slash it could advertise.
    [{ ...confirmed(), identity: identity({ subject: "existing", issuer: `${provider.issuer}/` }) }, 409, "identity_taken"],
    [{ ...confirmed(), identity: identity({ issuer: "https://other.example.test" }) }, 409, "identity_provider_mismatch"],
    [{ ...confirmed(), identity: identity({ clientId: "other-client" }) }, 409, "identity_provider_mismatch"],
    [{ ...confirmed(), identity: identity({ subject: " " }) }, 400, "invalid_input"],
    [{ ...confirmed(), identity: identity({ email: MEMBER.email }) }, 400, "invalid_input"],
    [{ ...confirmed(), identity: { issuer: provider.issuer, subject: SUBJECT } }, 400, "invalid_input"],
    [{ ...confirmed(), identity: null }, 400, "invalid_input"],
    [{ ...confirmed(), emailConfirmed: "true" }, 400, "invalid_input"],
    [{ ...MEMBER, emailConfirmed: true }, 400, "invalid_input"],
    [{ ...MEMBER, emailConfirmed: false }, 400, "invalid_input"],
    [{ ...confirmed(), role: "admin" }, 400, "invalid_input"],
    [{ ...confirmed(), role: "guest" }, 400, "invalid_input"],
  ];
  for (const [body, status, error] of cases) {
    expectRefused(await create(body), status, error);
    expectRefused(await stage(body), status, error);
  }
  expect((await admin.delete("/api/admin/sso")).statusCode).toBe(200);
  expectRefused(await create(confirmed()), 409, "identity_provider_mismatch");
  expect(written()).toEqual(before);
  expect(bindings().map((binding) => binding.userId)).toEqual([existing]);
});

it("takes Entra's canonical issuer and object ID only", async () => {
  const tenant = "c56a4180-65aa-42ec-a945-5fd21dec0538";
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  await configureProvider({ issuer: issuer.replace(tenant, tenant.toUpperCase()) });
  const oid = "b56a4180-65aa-42ec-a945-5fd21dec0538";
  const body = (changes: object) => ({ ...MEMBER, identity: identity({ issuer, subject: oid, ...changes }) });
  expectRefused(await create(body({ issuer: `${issuer}/` })), 409, "identity_provider_mismatch");
  expectRefused(await create(body({ issuer: issuer.replace(tenant, tenant.toUpperCase()) })), 409, "identity_provider_mismatch");
  expectRefused(await create(body({ subject: oid.toUpperCase() })), 400, "invalid_input");
  expectRefused(await create(body({ subject: "pairwise-subject" })), 400, "invalid_input");
  const id = idOf(await create(body({})));
  expect(bindings()).toEqual([{ userId: id, issuer, subject: oid }]);
});

it("makes the account and its identity together or not at all, and lets one of two simultaneous requests have an identity", async () => {
  const before = written();
  app.db.$client.exec("CREATE TRIGGER no_identity BEFORE INSERT ON sso_identities BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  expectRefused(await stage(), 500, "internal");
  expect(written()).toEqual(before);
  app.db.$client.exec("DROP TRIGGER no_identity");

  const results = await Promise.all([stage(), create({ ...confirmed(), email: "second@example.test" })]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
  expect(results.find((result) => result.statusCode === 409)!.json().error).toBe("identity_taken");
  expect(bindings()).toHaveLength(1);
});

it("replays the same request, refuses another identity under its key, and keeps subject and address out of the activity logs", async () => {
  const first = await stage();
  const id = idOf(first);
  const replay = await stage();
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(replay.body).toBe(first.body);
  expectRefused(await stage({ ...confirmed(), identity: identity({ subject: "someone-else" }) }), 422, "idempotency_key_reused");
  expectRefused(await stage({ ...confirmed(), emailConfirmed: false }), 422, "idempotency_key_reused");
  expectRefused(await stage(MEMBER), 422, "idempotency_key_reused");
  expect(bindings()).toEqual([{ userId: id, issuer: provider.issuer, subject: SUBJECT }]);

  await applyPolicy(id);
  const activated = await activate(id);
  const again = await activate(id);
  expect(again.headers["idempotent-replayed"]).toBe("true");
  expect(again.body).toBe(activated.body);
  expectRefused(await activate(id, { identity: identity({ subject: "someone-else" }) }), 422, "idempotency_key_reused");

  const lines = app.db.select().from(machineAudit).where(eq(machineAudit.targetId, id)).all();
  expect(lines.find((line) => line.event === "account.staged")).toMatchObject({
    action: "accounts:write",
    details: { role: "member", identity: true, emailConfirmed: true },
  });
  expect(lines.find((line) => line.event === "account.activated")).toMatchObject({ action: "accounts:write", details: { policyRevision: 1, identity: true } });
  const logs = JSON.stringify([
    app.db.select().from(machineAudit).all(),
    app.db.select().from(auditEvents).all(),
    app.db.select().from(machineIdempotency).all(),
  ]);
  expect(logs).not.toContain(SUBJECT);
  expect(logs).not.toContain(MEMBER.email);
});

it("doesn't activate an identity whose provider or client is no longer the one set", async () => {
  const id = idOf(await stage());
  await applyPolicy(id);
  const stillStaged = () => expect(readUser(id)).toMatchObject({ disabled: true, provisioningState: "staged" });

  await configureProvider({ issuer: "https://other.example.test" });
  expectRefused(await activate(id), 409, "identity_provider_mismatch");
  expectRefused(await activate(id, { identity: identity({ issuer: "https://other.example.test" }) }), 409, "account_identity_mismatch");
  stillStaged();
  await configureProvider({ clientId: "other-client" });
  expectRefused(await activate(id), 409, "identity_provider_mismatch");
  stillStaged();
  await admin.delete("/api/admin/sso");
  expectRefused(await activate(id), 409, "identity_provider_mismatch");
  // Leaving the identity out would turn it on without anyone vouching for the provider.
  await admin.put("/api/admin/mail", SMTP);
  expectRefused(await activate(id, {}), 409, "account_identity_mismatch");
  stillStaged();

  await configureProvider();
  expectRefused(await activate(id, { identity: identity({ subject: "someone-else" }) }), 409, "account_identity_mismatch");
  stillStaged();
  expect((await activate(id)).json().activation).toBe("sso");
  expect((await signIn()).to).toBe("/");
});

it("follows disable and restore, and a disable while staged cancels activation", async () => {
  const id = idOf(await stage());
  await applyPolicy(id);
  expect((await activate(id)).statusCode).toBe(200);
  const { browser } = await signIn();
  expect((await machine(writer, "POST", `/accounts/${id}/disable`)).statusCode).toBe(200);
  expect((await browser.get("/api/auth/me")).statusCode).toBe(401);
  expect((await signIn()).to).toBe("/login?sso_error=disabled");
  expectRefused(await activate(id), 409, "account_activation_unavailable");
  expect((await machine(writer, "POST", `/accounts/${id}/restore`)).statusCode).toBe(200);
  const back = await signIn();
  expect(back.to).toBe("/");
  expect(await back.browser.id()).toBe(id);

  const other = idOf(await stage({ name: "Other", email: "other@example.test", identity: identity({ subject: "other" }) }, "stage-other"));
  await applyPolicy(other);
  expect((await machine(writer, "POST", `/accounts/${other}/disable`)).statusCode).toBe(200);
  expectRefused(await activate(other, { identity: identity({ subject: "other" }) }, "activate-other"), 409, "account_activation_unavailable");
  expect((await machine(writer, "POST", `/accounts/${other}/restore`)).statusCode).toBe(409);
  expect((await signIn({ sub: "other" })).to).toBe("/login?sso_error=disabled");
});

it("answers bodies without an identity as before, also for a key with the new action", async () => {
  expectRefused(await create(MEMBER), 409, "mail_unavailable");
  await admin.put("/api/admin/mail", SMTP);
  expectRefused(await stage(MEMBER), 409, "sso_only");
  await configureProvider({ passwordLogin: true });

  const created = await create(MEMBER);
  const id = idOf(created);
  const { createdAt } = created.json().account;
  expect(created.body).toBe(`{"account":{"id":"${id}","role":"member","disabled":false,"createdAt":"${createdAt}"},"activation":"password_reset"}`);
  const staged = await stage({ name: "Other", email: "other@example.test" });
  const otherId = idOf(staged);
  const otherCreatedAt = staged.json().account.createdAt;
  expect(staged.body).toBe(`{"account":{"id":"${otherId}","role":"member","disabled":true,"createdAt":"${otherCreatedAt}"},"activation":"pending"}`);
  await applyPolicy(otherId);
  // An identity can't be added at activation.
  expectRefused(await activate(otherId), 409, "account_identity_mismatch");
  const activated = await activate(otherId, {});
  expect(activated.body).toBe(`{"account":{"id":"${otherId}","disabled":false},"activation":"password_reset","policyRevision":1}`);
  expect(bindings()).toEqual([]);
  expect([id, otherId].map((account) => readUser(account)?.emailVerified)).toEqual([false, false]);
  const lines = app.db.select().from(machineAudit).where(eq(machineAudit.targetId, otherId)).all();
  const detailsOf = (event: string) => lines.find((line) => line.event === event)?.details;
  expect(detailsOf("account.staged")).toEqual({ role: "member" });
  expect(detailsOf("account.activated")).toEqual({ policyRevision: 1 });
  expect((await signIn({ sub: SUBJECT, email: MEMBER.email, email_verified: true })).to).toBe("/login?sso_error=not_linked");
});
