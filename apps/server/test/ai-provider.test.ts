import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { Writable } from "node:stream";
import type { LightMyRequestResponse } from "fastify";
import { expect, it, afterEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { newToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { aiProviderRequests, groupMembers, usageCounters } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { insertUser } from "../src/users.js";
import { periodUsage } from "../src/usage-limits.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, PATH as deviceSessionsApi, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const browserApi = "/api/ai/v1";
const deviceApi = "/api/mobile/v1/ai";
const callback = "/api/machine/v1/ai/verify-actor";
const origin = "https://provider.example.test";
const fixtureCredential = "fixture-provider-credential";
const model = "example-text";
const input = "The supplied passage 🔖";
const upstreamConfirmation = "exact fixture confirmation";
const usage = { inputTokens: 10, cachedInputTokens: 2, outputTokens: 4 };
const answer = "A fixture answer.";
const monthlyInstance = { kind: "instance" } as const;

type Call = { path: string; assertion: string; instanceId: string; body: Record<string, string> };
type Quote = { quoteId: string; confirmation: string };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of cleanups.splice(0)) await dispose();
});

function result(response: LightMyRequestResponse, status: number, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers["cache-control"]).toBe("no-store");
  if (error) expect(response.json()).toMatchObject({ error });
  return response.json();
}
const json = (body: object, status = 200) => Response.json(body, { status });
const inference = (call: Call) => json({ quoteId: call.body.quoteId, status: "settled", usage, answer, unexpected: fixtureCredential });
const confirmationOf = (resourceId: string, quote: Quote) => ({ resourceId, quoteId: quote.quoteId, confirmation: quote.confirmation, input });

function quoteResponse(quoteId: string, at: number) {
  return json(
    {
      quoteId,
      confirmation: upstreamConfirmation,
      model,
      expiresAt: at + 60_000,
      inputTokenUpperBound: 80,
      outputTokenLimit: 20,
      maxCredits: 3,
      customerRate: { id: "fixture-rate", perMillion: { input: 1, cachedInput: 0, output: 2 }, secret: fixtureCredential },
    },
    201,
  );
}

async function refreshDevice(anon: Client, device: TokenPair): Promise<TokenPair> {
  const response = await anon.post("/api/oauth/token", {
    grant_type: "refresh_token",
    client_id: MOBILE_CLIENT_ID,
    refresh_token: device.refresh_token,
    refresh_request_id: newToken(),
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function fixture({ configured = true, disk = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nibloft-ai-test-"));
  const file = disk ? path.join(dir, "test.sqlite") : ":memory:";
  const clock = { time: Date.now() };
  const time = () => clock.time;
  const period = () => new Date(time()).toISOString().slice(0, 7);
  const calls: Call[] = [];
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  let respond: ((call: Call) => Response | Promise<Response> | undefined) | undefined;
  const start = () =>
    buildApp({
      db: openDb(file),
      config: loadConfig({
        APP_SECRET: "fixture-app-secret-0123456789",
        APP_URL: "http://localhost:3000",
        DATA_DIR: dir,
        DEMO_PAGE: "false",
        UPDATE_CHECK: "false",
        ...(configured ? { AI_PROVIDER_ORIGIN: origin, AI_PROVIDER_CREDENTIAL: fixtureCredential } : {}),
      }),
      aiTransport: async (url, init) => {
        expect(url.origin).toBe(origin);
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("error");
        const headers = new Headers(init.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${fixtureCredential}`);
        expect(headers.get("cookie")).toBe(null);
        const call = {
          path: url.pathname,
          instanceId: headers.get("x-ai-instance")!,
          assertion: headers.get("x-ai-actor")!,
          body: JSON.parse(String(init.body)),
        };
        expect(call.assertion).toMatch(/^[A-Za-z0-9_-]{43}$/);
        calls.push(call);
        const response = respond?.(call);
        if (response) return response;
        switch (url.pathname) {
          case "/v1/models":
            return json({
              models: [{ id: model, mode: "own-key", contextTokens: 100, outputTokens: 20, availability: "available", credential: fixtureCredential }],
            });
          case "/v1/quotes":
            return quoteResponse(randomUUID(), time());
          case "/v1/requests":
            return inference(call);
          default:
            return json({ error: "not-found" }, 404);
        }
      },
      aiClock: time,
      logger: { level: "trace", stream },
    });
  let app = await start();
  async function close() {
    await app.close();
    app.db.$client.close();
  }
  cleanups.push(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  const space = await owner.personalWorkspace();
  const resourceId = await owner.createPage(space, "Text inference fixture");
  async function issue(actions: string[]) {
    const reply = await owner.post("/api/admin/machine-keys", { name: "Fixture integration", scope: { kind: "instance" }, actions });
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json() as { key: { id: string }; secret: string };
  }
  const cookie = owner.cookie;
  const browser = (op: string, body: object, headers = {}) => new Client(app).post(`${browserApi}/${op}`, body, { cookie, ...headers });
  const machine = (key: string, body: object) => new Client(app).post(callback, body, bearer(key));
  const evidence = ({ instanceId, assertion, body }: Call) => ({ instanceId, assertion, resourceId: body.resourceId });
  const getQuote = async () => result(await browser("quotes", { resourceId, model, input }), 201) as Quote;
  const report = (scope = monthlyInstance as Parameters<typeof periodUsage>[1], month = period()) => periodUsage(app.db, scope, month);
  return {
    get app() {
      return app;
    },
    owner,
    ownerId,
    space,
    resourceId,
    clock,
    calls,
    logs,
    issue,
    browser,
    machine,
    evidence,
    getQuote,
    report,
    setRespond: (handler: typeof respond) => {
      respond = handler;
    },
    async restart() {
      if (!disk) throw new Error("Restart requires a disk fixture.");
      await close();
      app = await start();
    },
  };
}

function waiting() {
  let enter!: (call: Call) => void;
  let finish!: (response: Response) => void;
  const started = new Promise<Call>((resolve) => {
    enter = resolve;
  });
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return {
    started,
    finish,
    respond: (call: Call) => {
      enter(call);
      return response;
    },
  };
}

it("leaves all provider endpoints unregistered by default and rejects origins with paths or credentials", async () => {
  const { app, calls } = await fixture({ configured: false });
  for (const route of [`${browserApi}/models`, `${deviceApi}/models`, callback]) expect(app.hasRoute({ method: "POST", url: route })).toBe(false);
  for (const invalid of [
    "http://example.test",
    "https://user@example.test",
    "https://example.test/v1",
    "https://example.test?test",
    "https://example.test\\other",
  ]) {
    expect(() => loadConfig({ AI_PROVIDER_ORIGIN: invalid, AI_PROVIDER_CREDENTIAL: fixtureCredential })).toThrow("AI_PROVIDER_ORIGIN");
  }
  expect(calls).toHaveLength(0);
});

it("uses the actual client session and page, forwards a strict contract, and returns a single transient answer", async () => {
  const f = await fixture();
  const { app, owner, space, resourceId } = f;
  const anon = new Client(app);
  const { token } = (await owner.post("/api/tokens", { name: "Fixture personal token", workspaceIds: [space], readOnly: false })).json();
  const before = f.report().api;
  result(await anon.post(`${browserApi}/models`, { resourceId }), 401);
  result(await f.browser("models", { resourceId }, bearer(token)), 401);
  result(await owner.post(`${deviceApi}/models`, { resourceId }), 401);
  result(await f.browser("models", { resourceId }, { origin: "https://other.example.test" }), 403, "bad_origin");
  result(await f.browser("models", { resourceId: "unavailable" }), 404);
  result(await f.browser("models", { resourceId, userId: f.ownerId }), 400, "invalid_input");
  result(await f.browser("quotes", { resourceId, model, input: "🔖".repeat(2049) }), 400, "invalid_input");
  result(await f.browser("quotes", { resourceId, model, input: "\ud800" }), 400, "invalid_input");
  expect(f.calls).toHaveLength(0);
  expect(f.report().api).toEqual(before);

  const native = bearer((await signInDevice(anon, owner)).access_token);
  result(await f.browser("models", { resourceId }, native), 403, "mobile_route_not_allowed");
  const discovery = result(await anon.post(`${deviceApi}/models`, { resourceId }, native), 200);
  expect(discovery).toEqual({ models: [{ id: model, mode: "own-key", contextTokens: 100, outputTokens: 20, availability: "available" }] });
  expect(f.calls[0]?.body).toEqual({ resourceId });

  const quote = result(await anon.post(`${deviceApi}/quotes`, { resourceId, model, input }, native), 201);
  expect(quote).toMatchObject({ model, inputTokenUpperBound: 80, outputTokenLimit: 20, maxCredits: 3 });
  expect(quote.customerRate).toEqual({ id: "fixture-rate", perMillion: { input: 1, cachedInput: 0, output: 2 } });
  const confirm = (body: object) => anon.post(`${deviceApi}/requests`, body, native);
  const confirmation = confirmationOf(resourceId, quote);
  result(await f.browser("requests", confirmation), 404);
  result(await confirm({ ...confirmation, input: `${input} ` }), 409, "confirmation_mismatch");
  expect(f.report().ai.requests).toBe(0);
  const initial = result(await confirm(confirmation), 200);
  expect(initial).toEqual({ quoteId: quote.quoteId, status: "settled", usage, answer });
  const retry = result(await confirm(confirmation), 200);
  expect(retry).toEqual({ quoteId: quote.quoteId, status: "settled", usage });
  const sent = f.calls.filter((call) => call.path === "/v1/requests");
  expect(sent.map((call) => call.body)).toEqual([{ ...confirmation, confirmation: upstreamConfirmation }]);
  expect(f.report({ kind: "account", id: f.ownerId }).ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 4 });
  const persisted = JSON.stringify(app.db.select().from(aiProviderRequests).all());
  for (const transient of [input, answer, upstreamConfirmation, quote.confirmation, fixtureCredential]) expect(persisted).not.toContain(transient);
});

it("keeps supplied text, provider faults, answers, and machine and actor credentials out of request logs", async () => {
  const f = await fixture();
  const key = await f.issue(["ai:verify-actor"]);
  const quote = await f.getQuote();
  result(await f.browser("requests", confirmationOf(f.resourceId, quote)), 200);
  const original = f.calls.at(-1)!;
  const fault = "fixture provider fault must stay private";
  f.setRespond(() => {
    throw new Error(fault);
  });
  result(await f.browser("models", { resourceId: f.resourceId }), 503, "provider_unavailable");
  result(await f.machine(key.secret, f.evidence(original)), 404);
  const marker = "unexpected-sensitive-query";
  result(await f.browser(`models?input=${marker}`, { resourceId: f.resourceId }), 400, "invalid_input");
  const logged = f.logs.join("");
  expect(logged).toContain("incoming request");
  for (const value of [original.assertion, key.secret, f.owner.cookie, fixtureCredential, fault, input, answer, quote.confirmation, marker]) {
    expect(logged).not.toContain(value);
  }
});

it("requires a scoped, live machine key and expires in-flight assertions; a verified callback exposes only grant metadata", async () => {
  const f = await fixture();
  const { resourceId } = f;
  const provider = await f.issue(["ai:verify-actor"]);
  const unrelated = await f.issue(["policy:read"]);
  const blocked = waiting();
  f.setRespond(blocked.respond);
  const pending = f.browser("models", { resourceId });
  try {
    const call = await blocked.started;
    const evidence = f.evidence(call);
    result(await f.machine(unrelated.secret, evidence), 403, "machine_action_not_allowed");
    result(await f.owner.post(callback, evidence), 401, "machine_key_invalid");
    result(await f.machine(provider.secret, { ...evidence, resourceId: "another-page" }), 404);
    result(await f.machine(provider.secret, { ...evidence, instanceId: "another-instance" }), 404);
    const grant = result(await f.machine(provider.secret, evidence), 200);
    expect(grant).toEqual({
      instanceId: call.instanceId,
      actorId: f.ownerId,
      memberId: f.ownerId,
      owner: { kind: "account", id: f.ownerId },
      membershipRevision: null,
      groupIds: [],
      resourceId,
      sessionRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      permissionRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      observedAt: f.clock.time,
      expiresAt: f.clock.time + 45_000,
    });
    const suffix = "test-sensitive-marker";
    result(await f.machine(provider.secret, { ...evidence, [suffix]: true }), 400, "invalid_input");
    expect((await f.owner.delete(`/api/admin/machine-keys/${provider.key.id}`)).statusCode).toBe(200);
    result(await f.machine(provider.secret, evidence), 401, "machine_key_invalid");
    const replacement = await f.issue(["ai:verify-actor"]);
    result(await f.machine(replacement.secret, evidence), 200);
    f.clock.time += 45_000;
    result(await f.machine(replacement.secret, evidence), 404);
  } finally {
    blocked.finish(json({ models: [] }));
  }
  result(await pending, 409, "stale_quote");
  const original = f.calls[0]!;
  const newKey = await f.issue(["ai:verify-actor"]);
  result(await f.machine(newKey.secret, f.evidence(original)), 404);
});

it("rechecks inherited read permission after transport, detects grant reversal, and refuses after the live cookie ends", async () => {
  const f = await fixture();
  const { app, owner, space, resourceId } = f;
  const reader = app.db.transaction((tx) =>
    insertUser(tx, { name: "Fixture viewer", email: "reader@example.test", role: "member", locale: "en", passwordHash: "fixture" }),
  );
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, reader.id).token}`;
  const child = await owner.createPage(space, "Child", resourceId);
  const share = () => owner.put(`/api/pages/${resourceId}/shares`, { userId: reader.id, role: "viewer" });
  expect((await share()).statusCode).toBe(200);
  const quote = result(await browser.post(`${browserApi}/quotes`, { resourceId: child, model, input }), 201);
  const revoke = () => owner.delete(`/api/pages/${resourceId}/shares/${reader.id}`);
  expect((await revoke()).statusCode).toBe(200);
  expect((await share()).statusCode).toBe(200);
  result(await browser.post(`${browserApi}/requests`, confirmationOf(child, quote)), 409, "stale_quote");
  const approved = result(await browser.post(`${browserApi}/quotes`, { resourceId: child, model, input }), 201);

  const key = await f.issue(["ai:verify-actor"]);
  const blocked = waiting();
  f.setRespond(blocked.respond);
  const pending = browser.post(`${browserApi}/requests`, confirmationOf(child, approved));
  const call = await blocked.started;
  try {
    result(await f.machine(key.secret, f.evidence(call)), 200);
    expect((await browser.post("/api/auth/logout")).statusCode).toBe(200);
    result(await f.machine(key.secret, f.evidence(call)), 404);
  } finally {
    blocked.finish(inference(call));
  }
  result(await pending, 401);
  expect(f.report({ kind: "account", id: f.ownerId }).ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 4 });
  expect(f.report({ kind: "account", id: reader.id }).ai.requests).toBe(0);
});

it("binds team grants to the exact team, membership episode, groups, and current policy", async () => {
  const f = await fixture();
  const { app, owner, ownerId } = f;
  const key = await f.issue(["ai:verify-actor", "teams:write", "members:write"]);
  const anon = new Client(app);
  const team = async (name: string) => {
    const response = await anon.post("/api/machine/v1/teams", { name, ownerId }, bearer(key.secret));
    expect(response.statusCode, response.body).toBe(201);
    return response.json().team.id as string;
  };
  const teamId = await team("Primary fixture team");
  const otherTeam = await team("Other fixture team");
  const group = async (id: string) => {
    const response = await owner.post(`/api/teams/${id}/groups`, { name: "Readers" });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().group.id as string;
  };
  const groupId = await group(teamId);
  const otherGroup = await group(otherTeam);
  const teamSpace = await owner.post(`/api/teams/${teamId}/workspaces`, { name: "Team inference space" });
  expect(teamSpace.statusCode, teamSpace.body).toBe(200);
  const resourceId = await owner.createPage(teamSpace.json().workspace.id, "Team document");
  app.db
    .insert(groupMembers)
    .values([
      { groupId, userId: ownerId },
      { groupId: otherGroup, userId: ownerId },
    ])
    .run();

  const device = bearer((await signInDevice(anon, owner)).access_token);
  const blocked = waiting();
  f.setRespond(blocked.respond);
  const models = anon.post(`${deviceApi}/models`, { resourceId }, device);
  const first = await blocked.started;
  try {
    const before = result(await f.machine(key.secret, f.evidence(first)), 200);
    expect(before).toMatchObject({ owner: { kind: "team", id: teamId }, memberId: ownerId, groupIds: [groupId], membershipRevision: expect.any(String) });
    app.db
      .delete(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, ownerId)))
      .run();
    result(await f.machine(key.secret, f.evidence(first)), 404);
    app.db.insert(groupMembers).values({ groupId, userId: ownerId }).run();
    result(await f.machine(key.secret, f.evidence(first)), 404);
  } finally {
    blocked.finish(json({ models: [] }));
  }
  result(await models, 409, "stale_quote");
  f.setRespond(undefined);

  const quote = result(await f.browser("quotes", { resourceId, model, input }), 201);
  patchPolicy(app.db, { kind: "team", id: teamId }, 0, { features: { ai: false } });
  result(await f.browser("requests", confirmationOf(resourceId, quote)), 403, "ai_off");
  expect(f.report().ai.requests).toBe(0);
  expect(f.calls.map((call) => call.path)).toEqual(["/v1/models", "/v1/quotes"]);
});

it("keeps a quote for a person whose own rights didn't change, and not once theirs did", async () => {
  const f = await fixture();
  const { app, owner, ownerId } = f;
  const key = await f.issue(["teams:write", "members:write"]);
  const machine = async (method: string, url: string, body: object) => {
    const response = await new Client(app).request(method, `/api/machine/v1/teams${url}`, body, bearer(key.secret));
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json();
  };
  const colleague = app.db.transaction((tx) =>
    insertUser(tx, { name: "Fixture colleague", email: "colleague@example.test", role: "member", locale: "en", passwordHash: "fixture" }),
  );
  const { team } = await machine("POST", "", { name: "Fixture team", ownerId });
  const space = await owner.post(`/api/teams/${team.id}/workspaces`, { name: "Fixture space" });
  const resourceId = await owner.createPage(space.json().workspace.id, "Team document");
  const quote = async () => result(await f.browser("quotes", { resourceId, model, input }), 201) as Quote;
  const scope = { kind: "team", id: team.id } as const;

  const prepared = await quote();
  await machine("PUT", `/${team.id}/members/${colleague.id}`, { role: "member" });
  await machine("PUT", `/${team.id}/members/${colleague.id}`, { role: "admin" });
  // Plugins only concern requests that come through the Assistant.
  patchPolicy(app.db, scope, 0, { limits: { activeMembers: 10, aiRequestsPerDay: 5 }, features: { plugins: false } });
  patchPolicy(app.db, { kind: "instance" }, 0, { limits: { storageBytes: 1_000_000_000 } });
  expect(result(await f.browser("requests", confirmationOf(resourceId, prepared)), 200)).toMatchObject({ answer });

  const stopped = await quote();
  patchPolicy(app.db, scope, 1, { features: { ai: false } });
  patchPolicy(app.db, scope, 2, { features: { ai: null } });
  result(await f.browser("requests", confirmationOf(resourceId, stopped)), 409, "stale_quote");
  // The new daily limit counts where the request is admitted.
  const last = await quote();
  patchPolicy(app.db, scope, 3, { limits: { aiRequestsPerDay: 1 } });
  result(await f.browser("requests", confirmationOf(resourceId, last)), 429, "daily_limit");
});

it("keeps a provider-bound device receipt recoverable across bearer refresh without accepting stale credentials or quotes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const today = new Date();
  const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1);
  const admittedAt = midnight - 1_000;
  vi.setSystemTime(admittedAt);
  const f = await fixture();
  const { app, resourceId } = f;
  const anon = new Client(app);
  const device = await signInDevice(anon, f.owner);
  const sibling = await signInDevice(anon, f.owner, { deviceName: "Another device" });
  const key = await f.issue(["ai:verify-actor"]);
  const devicePost = (op: string, body: object, token = device.access_token) => anon.post(`${deviceApi}/${op}`, body, bearer(token));
  const verify = (call: Call) => f.machine(key.secret, f.evidence(call));
  const bindings = new Map<string, string>();
  const verified = new Map<string, string>();
  const settled = new Set<string>();
  const blocked = waiting();
  f.setRespond(async (call) => {
    const callback = await verify(call);
    if (callback.statusCode !== 200) return json({ error: "not-found" }, 404);
    const { sessionRevision } = callback.json<{ sessionRevision: string }>();
    verified.set(call.assertion, sessionRevision);
    if (call.path === "/v1/models") return json({ models: [] });
    if (call.path === "/v1/quotes") {
      const quoteId = randomUUID();
      bindings.set(quoteId, sessionRevision);
      return quoteResponse(quoteId, f.clock.time);
    }
    const { quoteId } = call.body;
    if (bindings.get(quoteId) !== sessionRevision) return json({ error: "not-found" }, 404);
    if (call.path === "/v1/status") return settled.has(quoteId) ? inference(call) : json({ quoteId, status: "dispatched" });

    const reply = await blocked.respond(call);
    settled.add(quoteId);
    // The provider records usage even if its final verification prevents answer delivery.
    const final = await verify(call);
    return final.statusCode === 200 ? reply : json({ quoteId, status: "dispatched" });
  });

  const quoteBody = { resourceId, model, input };
  const quote = result(await devicePost("quotes", quoteBody), 201) as Quote;
  const unconfirmed = result(await devicePost("quotes", quoteBody), 201) as Quote;
  const confirmation = confirmationOf(resourceId, quote);
  const statusBody = { resourceId, quoteId: quote.quoteId };
  result(await devicePost("models", { resourceId }, sibling.access_token), 200);
  const siblingCall = f.calls.at(-1)!;
  expect(verified.get(siblingCall.assertion)).toBeDefined();
  expect(verified.get(siblingCall.assertion)).not.toBe(bindings.get(quote.quoteId));
  const dispatch = devicePost("requests", confirmation);
  const call = await blocked.started;
  let successor: TokenPair;
  try {
    const grant = result(await verify(call), 200);
    expect(grant.sessionRevision).toBe(bindings.get(quote.quoteId));
    successor = await refreshDevice(anon, device);
    result(await verify(call), 404);
    result(await devicePost("status", statusBody), 401);
    result(await devicePost("status", statusBody, sibling.access_token), 404);
    result(await devicePost("requests", confirmationOf(resourceId, unconfirmed), successor.access_token), 409, "stale_quote");
  } finally {
    blocked.finish(inference(call));
  }
  result(await dispatch, 401);
  const receipt = () => app.db.select().from(aiProviderRequests).where(eq(aiProviderRequests.quoteId, quote.quoteId)).get();
  expect(receipt()).toMatchObject({ status: "pending", admittedAt, usage: null });

  vi.setSystemTime(midnight + 1_000);
  f.clock.time = Date.now();
  const status = () => devicePost("status", statusBody, successor.access_token);
  const completed = { quoteId: quote.quoteId, status: "settled", usage };
  for (const response of await Promise.all([status(), status()])) expect(result(response, 200)).toEqual(completed);
  expect(result(await devicePost("requests", confirmation, successor.access_token), 200)).toEqual(completed);
  expect(receipt()).toMatchObject({ ...completed, admittedAt });
  const statusCalls = f.calls.filter((entry) => entry.path === "/v1/status");
  expect(statusCalls.length).toBeGreaterThan(0);
  for (const check of statusCalls) {
    expect(check.assertion).not.toBe(call.assertion);
    expect(verified.get(check.assertion)).toBe(bindings.get(quote.quoteId));
  }
  expect(f.calls.filter((entry) => entry.path === "/v1/requests")).toHaveLength(1);

  const day = new Date(admittedAt).toISOString().slice(0, 10);
  for (const scopeKey of ["instance", `account:${f.ownerId}`]) {
    const counters = app.db
      .select({ bucket: usageCounters.bucket, metric: usageCounters.metric, value: usageCounters.value })
      .from(usageCounters)
      .where(and(eq(usageCounters.scopeKey, scopeKey), eq(usageCounters.period, "day")))
      .all()
      .filter(({ metric }) => metric !== "ai_member_requests");
    expect(counters).toHaveLength(3);
    expect(counters).toEqual(
      expect.arrayContaining([
        { bucket: day, metric: "ai_requests", value: 1 },
        { bucket: day, metric: "ai_input_tokens", value: usage.inputTokens },
        { bucket: day, metric: "ai_output_tokens", value: usage.outputTokens },
      ]),
    );
  }

  const current = result(await anon.request("GET", `${deviceSessionsApi}/current`, undefined, bearer(successor.access_token)), 200);
  expect((await f.owner.delete(`${deviceSessionsApi}/${current.session.id}`)).statusCode).toBe(204);
  result(await status(), 401, "session_revoked");
});

it("refuses recovery of a pending device receipt after the refreshed session loses its page grant", async () => {
  const f = await fixture();
  const { app, owner, resourceId } = f;
  const reader = insertUser(app.db, { name: "Fixture viewer", email: "reader@example.test", role: "member", locale: "en", passwordHash: "fixture" });
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, reader.id).token}`;
  expect((await owner.put(`/api/pages/${resourceId}/shares`, { userId: reader.id, role: "viewer" })).statusCode).toBe(200);

  const anon = new Client(app);
  const device = await signInDevice(anon, browser);
  const headers = bearer(device.access_token);
  const quote = result(await anon.post(`${deviceApi}/quotes`, { resourceId, model, input }, headers), 201);
  f.setRespond((call) => json({ quoteId: call.body.quoteId, status: "dispatched" }));
  result(await anon.post(`${deviceApi}/requests`, confirmationOf(resourceId, quote), headers), 202);

  const successor = await refreshDevice(anon, device);
  expect((await owner.delete(`/api/pages/${resourceId}/shares/${reader.id}`)).statusCode).toBe(200);
  result(await anon.post(`${deviceApi}/status`, { resourceId, quoteId: quote.quoteId }, bearer(successor.access_token)), 404);
  expect(f.calls.map(({ path }) => path)).toEqual(["/v1/quotes", "/v1/requests"]);
});

it("counts the last daily admission before dispatch under 50 concurrent confirmations and replays", async () => {
  const f = await fixture();
  const { app, resourceId } = f;
  patchPolicy(app.db, { kind: "account", id: f.ownerId }, 0, { limits: { aiRequestsPerDay: 1 } });
  const quotes = await Promise.all(Array.from({ length: 50 }, () => f.getQuote()));
  const blocked = waiting();
  f.setRespond(blocked.respond);
  const first = f.browser("requests", confirmationOf(resourceId, quotes[0]!));
  const call = await blocked.started;
  try {
    expect(f.report().ai).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
    const otherRequests = await Promise.all(quotes.slice(1).map((quote) => f.browser("requests", confirmationOf(resourceId, quote))));
    for (const reply of otherRequests) result(reply, 429, "daily_limit");
    const repeats = await Promise.all(Array.from({ length: 10 }, () => f.browser("requests", confirmationOf(resourceId, quotes[0]!))));
    for (const reply of repeats) expect(result(reply, 202)).toMatchObject({ status: "unresolved" });
  } finally {
    blocked.finish(inference(call));
  }
  result(await first, 200);
  expect(f.calls.filter((entry) => entry.path === "/v1/requests")).toHaveLength(1);
  expect(f.report().ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 4 });
});

it("settles an ambiguous admission once after restart and rejects malformed status without redispatch", async () => {
  const f = await fixture({ disk: true });
  const { resourceId } = f;
  const today = new Date(f.clock.time);
  f.clock.time = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) - 60_000;
  const quote = await f.getQuote();
  const confirmation = confirmationOf(resourceId, quote);
  const admittedMonth = new Date(f.clock.time).toISOString().slice(0, 7);
  f.setRespond(() => {
    throw new Error("fixture raw refusal with prompt");
  });
  result(await f.browser("requests", confirmation), 202);
  f.clock.time += 4 * 86_400_000;
  await f.restart();
  result(await f.browser("requests", confirmation), 202);
  const status = () => f.browser("status", { resourceId, quoteId: quote.quoteId });
  f.setRespond(() => json({ quoteId: quote.quoteId, status: "settled", usage: { ...usage, outputTokens: 21 }, answer }));
  result(await status(), 202);
  f.setRespond(undefined);
  result(await status(), 202);
  f.setRespond(inference);
  const settled = await Promise.all([status(), status()]);
  for (const reply of settled) expect(result(reply, 200)).toEqual({ quoteId: quote.quoteId, status: "settled", usage });
  expect(f.report(monthlyInstance, admittedMonth).ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 4 });
  expect(f.report().ai).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });
  expect(f.calls.filter((call) => call.path === "/v1/requests")).toHaveLength(1);
});

it("returns the daily slot after a definite provider refusal and never reuses a canceled or expired quote", async () => {
  const f = await fixture();
  patchPolicy(f.app.db, monthlyInstance, 0, { limits: { aiRequestsPerDay: 1 } });
  const [expired, refused, next] = await Promise.all([f.getQuote(), f.getQuote(), f.getQuote()]);
  f.app.db.update(aiProviderRequests).set({ expiresAt: f.clock.time }).where(eq(aiProviderRequests.quoteId, expired.quoteId)).run();
  result(await f.browser("requests", confirmationOf(f.resourceId, expired)), 409, "stale_quote");
  f.setRespond(() => json({ error: "insufficient-credits", errorDetail: fixtureCredential }, 402));
  expect(result(await f.browser("requests", confirmationOf(f.resourceId, refused)), 402)).toEqual({
    quoteId: refused.quoteId,
    status: "canceled",
    error: "insufficient-credits",
  });
  expect(f.report().ai.requests).toBe(0);
  f.setRespond(undefined);
  result(await f.browser("requests", confirmationOf(f.resourceId, next)), 200);
  expect(result(await f.browser("requests", confirmationOf(f.resourceId, refused)), 200)).toEqual({ quoteId: refused.quoteId, status: "canceled" });
  expect(f.report().ai.requests).toBe(1);
});
