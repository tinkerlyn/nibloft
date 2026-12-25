import { Writable } from "node:stream";
import { ssoSettingsInput } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { machineAudit, machineIdempotency, teams, users } from "../src/db/schema.js";
import { ssoIdentities } from "../src/db/sso-schema.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

const rateLimit = vi.hoisted(() => {
  vi.stubEnv("MACHINE_API_RATE_LIMIT", "20");
  return 20;
});

const action = "accounts:identity-check";
const keys = "/api/admin/machine-keys";
const accounts = "/api/machine/v1/accounts";
const subject = "Test-Subject";
const issuer = "https://identity.example.test";
const identity = { issuer, subject, clientId: "instance-oidc-client" };
const accountId = "alice-local";
const otherId = "other-local";
let app: FastifyInstance;
let admin: Client;
let logs: string[];

beforeEach(async () => {
  logs = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  app = await makeApp(undefined, {}, { logger: { level: "trace", stream } });
  admin = await setupAdmin(app);
  for (const id of [accountId, otherId])
    app.db
      .insert(users)
      .values({ id, name: id, email: `${id}@example.test`, passwordHash: "fixture" })
      .run();
  app.db.insert(ssoIdentities).values({ userId: accountId, issuer, subject }).run();
  configureProvider();
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});
afterAll(() => vi.unstubAllEnvs());

function configureProvider({ issuer, clientId } = identity) {
  app.sso.save(ssoSettingsInput.parse({ label: "Example OIDC", issuer, clientId, clientSecret: "fixture" }));
}

async function issue(scope: { kind: "instance" } | { kind: "account" | "team"; id: string } = { kind: "instance" }, actions = [action]) {
  const response = await admin.post(keys, { name: "Identity verifier", scope, actions });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as { secret: string; key: { id: string } };
}

function check(secret: string, id = accountId, payload: object | string = identity, headers: Record<string, string> = {}, query = "") {
  return app.inject({
    method: "POST",
    url: `${accounts}/${id}/identity-check${query}`,
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
    payload,
  });
}

function expectAnswer(response: LightMyRequestResponse, status: number, body: object) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toEqual(body);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["idempotent-replayed"]).toBeUndefined();
}

const matched = { matched: true };
const notFound = { error: "not_found", message: expect.any(String) };

it("checks an exact confirmed binding, returns uniform misses and never adopts an unconfirmed subject", async () => {
  const { secret } = await issue();
  expectAnswer(await check(secret), 200, matched);
  app.db.update(users).set({ ssoSubject: subject, scimExternalId: subject, emailVerified: true }).where(eq(users.id, otherId)).run();
  const missing = await check(secret, "missing");
  expectAnswer(missing, 404, notFound);
  for (const response of [
    await check(secret, otherId),
    await check(secret, accountId, { ...identity, issuer: "https://other.example.test" }),
    await check(secret, accountId, { ...identity, issuer: `${issuer}/` }),
    await check(secret, accountId, { ...identity, subject: subject.toLowerCase() }),
    await check(secret, accountId, { ...identity, clientId: "another-client" }),
  ]) {
    expectAnswer(response, 404, missing.json());
  }
  expect(app.db.select().from(ssoIdentities).all()).toEqual([{ userId: accountId, issuer, subject }]);
});

it("checks current configuration on every request and rejects a replaced issuer even with the current client", async () => {
  const { secret } = await issue();
  const headers = { "idempotency-key": "do-not-replay" };
  expectAnswer(await check(secret, accountId, identity, headers), 200, matched);
  const newClient = { ...identity, clientId: "replacement-client" };
  configureProvider(newClient);
  expectAnswer(await check(secret, accountId, identity, headers), 404, notFound);
  expectAnswer(await check(secret, accountId, newClient, headers), 200, matched);
  const newProvider = { ...newClient, issuer: "https://replacement.example.test" };
  configureProvider(newProvider);
  expectAnswer(await check(secret, accountId, newClient, headers), 404, notFound);
  expectAnswer(await check(secret, accountId, newProvider, headers), 404, notFound);
  app.sso.remove();
  expectAnswer(await check(secret, accountId, identity, headers), 404, notFound);
  expect(app.db.select().from(machineIdempotency).all()).toEqual([]);
});

it("uses the exact persisted issuer, including discovery's trailing slash and Entra's canonical tenant issuer", async () => {
  const { secret } = await issue();
  const withSlash = { ...identity, issuer: `${issuer}/` };
  app.db.update(ssoIdentities).set({ issuer: withSlash.issuer }).run();
  expectAnswer(await check(secret, accountId, withSlash), 200, matched);
  expectAnswer(await check(secret), 404, notFound);

  const tenant = "c56a4180-65aa-42ec-a945-5fd21dec0538";
  const objectId = "b56a4180-65aa-42ec-a945-5fd21dec0538";
  const entra = { ...identity, issuer: `https://login.microsoftonline.com/${tenant}/v2.0`, subject: objectId };
  configureProvider({ ...entra, issuer: entra.issuer.replace(tenant, tenant.toUpperCase()) });
  app.db.update(ssoIdentities).set({ issuer: entra.issuer, subject: objectId }).run();
  expectAnswer(await check(secret, accountId, entra), 200, matched);
  expectAnswer(await check(secret, accountId, { ...entra, subject: objectId.toUpperCase() }), 404, notFound);
});

it("requires a separately issued action and confines account keys to their bound account", async () => {
  const scoped = await issue({ kind: "account", id: accountId });
  expectAnswer(await check(scoped.secret), 200, matched);
  expectAnswer(await check(scoped.secret, otherId), 404, notFound);
  expectAnswer(await check(scoped.secret, "missing"), 404, notFound);
  expect((await app.inject({ url: `${accounts}/${accountId}/policy`, headers: { authorization: `Bearer ${scoped.secret}` } })).statusCode).toBe(403);

  const legacy = await issue({ kind: "instance" }, ["accounts:read", "accounts:write", "audit:read"]);
  const actionDenied = { error: "machine_action_not_allowed", message: expect.any(String) };
  expectAnswer(await check(legacy.secret), 403, actionDenied);
  expectAnswer(await check(legacy.secret, "missing"), 403, actionDenied);
  const rotated = await admin.post(`${keys}/${legacy.key.id}/rotate`, { overlapMinutes: 0 });
  expect(rotated.statusCode).toBe(200);
  expectAnswer(await check(rotated.json().secret), 403, actionDenied);

  app.db.insert(teams).values({ id: "local-team", name: "Local team" }).run();
  const teamScope = { kind: "team" as const, id: "local-team" };
  expect((await admin.post(keys, { name: "Invalid grant", scope: teamScope, actions: [action] })).statusCode).toBe(400);
  expectAnswer(await check((await issue(teamScope, ["members:read"])).secret), 404, notFound);
  const invalidKey = { error: "machine_key_invalid", message: expect.any(String) };
  const url = `${accounts}/${accountId}/identity-check`;
  expectAnswer(await admin.post(url, identity), 401, invalidKey);
  expectAnswer(await check(app.sso.newScimToken(), accountId, identity, { cookie: admin.cookie }), 401, invalidKey);
  for (const request of [{ url: `${url}?access_token=${scoped.secret}` }, { url, headers: { cookie: `nibloft_session=${scoped.secret}` } }]) {
    expectAnswer(await app.inject({ method: "POST", payload: identity, ...request }), 401, invalidKey);
  }
});

it("hides disabled, deleted and guest-ineligible accounts under either key scope", async () => {
  const fleet = await issue();
  const scoped = await issue({ kind: "account", id: accountId });
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, accountId)).run();
  expectAnswer(await check(scoped.secret), 200, matched);
  saveInstanceSettings(app.db, { ...getInstanceSettings(app.db), allowGuests: false });
  expectAnswer(await check(scoped.secret), 404, notFound);
  expectAnswer(await check(fleet.secret), 404, notFound);

  app.db.update(users).set({ role: "member", disabled: true }).where(eq(users.id, accountId)).run();
  expectAnswer(await check(scoped.secret), 404, notFound);
  expectAnswer(await check(fleet.secret), 404, notFound);
  expect((await app.inject({ url: "/api/machine/v1/instance", headers: { authorization: `Bearer ${scoped.secret}` } })).statusCode).toBe(401);
  app.db.delete(users).where(eq(users.id, accountId)).run();
  expectAnswer(await check(scoped.secret), 404, notFound);
  expectAnswer(await check(fleet.secret), 404, notFound);
});

it("does not expose inputs in responses, audit details or logs even when parsing fails", async () => {
  const { secret, key } = await issue();
  const privateValue = "do-not-log-this-input";
  const headers = { "idempotency-key": privateValue };
  const responses = [
    await check(secret, accountId, identity, headers),
    await check(secret, accountId, { ...identity, subject: privateValue }),
    await check(secret, accountId, { ...identity, [privateValue]: privateValue }),
    await check(secret, accountId, `{"subject":"${privateValue}", broken}`),
    await check(secret, accountId, identity, {}, `?subject=${privateValue}`),
  ];
  vi.spyOn(app.sso, "get").mockImplementationOnce(() => {
    throw new Error(privateValue);
  });
  responses.push(await check(secret));
  expectAnswer(responses[0]!, 200, matched);
  expectAnswer(responses[1]!, 404, notFound);
  expectAnswer(responses[2]!, 400, { error: "invalid_input", message: expect.any(String) });
  expectAnswer(responses[3]!, 400, { error: "request_error", message: expect.any(String) });
  expectAnswer(responses[4]!, 400, { error: "invalid_input", message: expect.any(String) });
  expectAnswer(responses[5]!, 500, { error: "internal", message: expect.any(String) });

  const entries = app.db.select().from(machineAudit).where(eq(machineAudit.keyId, key.id)).all();
  expect(entries).toHaveLength(responses.length);
  expect(entries).toContainEqual(expect.objectContaining({ action, event: "account.identity_checked", status: 200, scopeKind: "account", scopeId: accountId }));
  expect(entries.every((entry) => entry.details === null && entry.idempotencyKey === null && entry.targetId === null)).toBe(true);
  const output = JSON.stringify([responses.map(({ body }) => body), entries, logs]);
  for (const value of [...Object.values(identity), privateValue, secret]) expect(output).not.toContain(value);
  expect(app.db.select().from(machineIdempotency).all()).toEqual([]);
});

it("enforces the existing per-key rate limit and immediate rotation and revocation", async () => {
  const { secret, key } = await issue({ kind: "account", id: accountId });
  for (let i = 0; i < rateLimit; i++) expectAnswer(await check(secret), 200, matched);
  const throttled = await check(secret);
  expectAnswer(throttled, 429, { error: "too_many_requests", message: expect.any(String) });
  expect(throttled.headers["retry-after"]).toBe("60");
  const rotated = await admin.post(`${keys}/${key.id}/rotate`, { overlapMinutes: 0 });
  const invalid = { error: "machine_key_invalid", message: expect.any(String) };
  expect(rotated.statusCode).toBe(200);
  expectAnswer(await check(secret), 401, invalid);
  expectAnswer(await check(rotated.json().secret), 200, matched);
  expect((await admin.delete(`${keys}/${rotated.json().key.id}`)).statusCode).toBe(200);
  expectAnswer(await check(rotated.json().secret), 401, invalid);
});
