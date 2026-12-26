import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { LOCALES, type Locale } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { CHAT_LIMIT_MS } from "../src/ai/chat.js";
import { createAiService } from "../src/ai/service.js";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { aiProviderRequests, auditEvents, plugins, users, workspaceOwnership } from "../src/db/schema.js";
import { patchPolicy, readPolicy, type PolicyScope } from "../src/policy.js";
import { periodUsage } from "../src/usage-limits.js";
import { insertUser } from "../src/users.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";

const A = "/api/plugins/assistant";
const origin = "https://provider.example.test";
const credential = "fixture-provider-credential";
const model = "example-text";
const passage = "The supplied passage, kept out of every record.";
const answer = ["A fixture ", "answer."];
const usage = { prompt_tokens: 40, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 10 } };
const settledUsage = { inputTokens: 40, cachedInputTokens: 10, outputTokens: 6 };
const rate = { id: "rate-1", perMillion: { input: 100, cachedInput: 10, output: 400 } };

type Call = { path: string; headers: Headers; body: any; signal: AbortSignal | null | undefined };
type Outcome = { status: string; usage?: typeof settledUsage };
type Line = { text?: string; end?: string; code?: string; status?: string; message?: string };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
});

/** A streamed reply written by the test, which fails like a real one when the caller hangs up. */
function streamed(signal?: AbortSignal | null) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
  const raw = (text: string) => controller.enqueue(Buffer.from(text));
  const send = (event: object) => raw(`data: ${JSON.stringify(event)}\n\n`);
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    raw,
    send,
    text: (content: string) => send({ choices: [{ delta: { content }, finish_reason: null }] }),
    finish(reason = "stop") {
      send({ choices: [{ delta: {}, finish_reason: reason }] });
      send({ choices: [], usage });
      raw("data: [DONE]\n\n");
      controller.close();
    },
    cut: () => controller.close(),
  };
}

function whole(signal?: AbortSignal | null, reason?: string) {
  const stream = streamed(signal);
  for (const part of answer) stream.text(part);
  stream.finish(reason);
  return stream.response;
}
const refused = (status: number, code: string, request_id?: string) =>
  Response.json({ error: { message: "Fixture refusal", type: "error", code, ...(request_id ? { request_id } : {}) } }, { status });

/** A server and its fake provider. Most tests share one, each with an account, a space and a page of its own. */
async function server({ assistant = true, disk = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nibloft-ai-assistant-"));
  const file = disk ? path.join(dir, "test.sqlite") : ":memory:";
  const clock = { time: Date.now() };
  const calls: Call[] = [];
  const logs: string[] = [];
  const initial = {
    models: [{ id: model, mode: "hosted", contextTokens: 50_000, outputTokens: 4000, availability: "available", customerRate: rate }] as object[],
    chat: (call: Call): Response | Promise<Response> => whole(call.signal),
    /** What the provider's records say about a request. Unknown ones are `not-found`. */
    outcome: (_id: string): Outcome | undefined => undefined,
  };
  const state = { ...initial };
  const start = (provider = assistant) =>
    buildApp({
      db: openDb(file),
      config: loadConfig({
        APP_SECRET: "fixture-app-secret-0123456789",
        APP_URL: "http://localhost:3000",
        DATA_DIR: dir,
        DEMO_PAGE: "false",
        AI_PROVIDER_ORIGIN: origin,
        AI_PROVIDER_CREDENTIAL: credential,
        ...(provider ? { AI_PROVIDER_ASSISTANT: "true" } : {}),
      }),
      aiClock: () => clock.time,
      aiTransport: async (url, init) => {
        expect(url.origin).toBe(origin);
        expect(init.redirect).toBe("error");
        const call = { path: url.pathname, headers: new Headers(init.headers), body: JSON.parse(String(init.body)), signal: init.signal };
        calls.push(call);
        if (call.path === "/v1/models") return Response.json({ models: state.models });
        if (call.path === "/v1/chat/completions") return state.chat(call);
        const outcome = state.outcome(call.body.quoteId);
        if (!outcome) return Response.json({ error: "not-found" }, { status: 404 });
        return Response.json({ quoteId: call.body.quoteId, ...outcome }, { status: outcome.usage || outcome.status === "canceled" ? 200 : 202 });
      },
      logger: { level: "trace", stream: new Writable({ write: (chunk, _encoding, done) => (logs.push(chunk.toString()), done()) }) },
    });
  let app = await start();
  const close = async () => {
    await app.close();
    app.db.$client.close();
  };
  const admin = await setupAdmin(app);
  expect((await admin.patch("/api/admin/plugins/assistant", { enabled: true })).statusCode).toBe(200);
  return {
    get app() {
      return app;
    },
    admin,
    clock,
    calls,
    logs,
    state,
    disk,
    close,
    async restart(provider?: boolean) {
      await close();
      app = await start(provider);
    },
    reset() {
      // A request left open by an earlier test is asked about again seconds later, which would count as a call of this one.
      app.db.update(aiProviderRequests).set({ status: "canceled" }).where(eq(aiProviderRequests.status, "pending")).run();
      calls.length = 0;
      logs.length = 0;
      Object.assign(state, initial);
      clock.time = Date.now();
    },
    async dispose() {
      await close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let common: Awaited<ReturnType<typeof server>>;
beforeAll(async () => {
  common = await server();
});
afterAll(() => common?.dispose());

async function fixture(own?: Parameters<typeof server>[0]) {
  const s = own ? await server(own) : common;
  if (own) cleanups.push(s.dispose);
  s.reset();
  const { admin, clock, calls, logs, state } = s;
  function member(name: string) {
    const email = `${name.toLowerCase()}-${randomUUID()}@example.test`;
    const user = insertUser(s.app.db, { name, email, role: "member", locale: "en", passwordHash: "fixture" });
    const cookie = `${SESSION_COOKIE}=${createSession(s.app.db, user.id).token}`;
    // The app may be another one after a restart.
    const request = (method: string, url: string, body?: unknown) => new Client(s.app).request(method, url, body, { cookie });
    const post = (url: string, body: unknown = {}) => request("POST", url, body);
    return { id: user.id, cookie, request, post, get: (url: string) => request("GET", url) };
  }
  type Person = Pick<ReturnType<typeof member>, "post" | "get">;
  const owner = member("Ada");
  const ownerId = owner.id;
  const space = (await owner.post("/api/workspaces", { name: "Fixture space" })).json().workspace.id as string;
  const createPage = async (workspaceId: string) =>
    (await owner.post("/api/pages", { workspaceId, title: "Assistant fixture", parentId: null })).json().page.id as string;
  const page = await createPage(space);
  const share = async (pageId: string, userId: string) => {
    const reply = await owner.request("PUT", `/api/pages/${pageId}/shares`, { userId, role: "editor" });
    expect(reply.statusCode, reply.body).toBe(200);
  };
  async function dailyLimit(value: number) {
    expect((await admin.patch("/api/admin/plugins/assistant", { values: { dailyLimit: value } })).statusCode).toBe(200);
    if (value && !own) cleanups.push(() => dailyLimit(0));
  }
  const confirmed = (extra: object = {}) => ({ requestId: randomUUID(), model, rateId: rate.id, outputLimit: 4000, ...extra });
  const run = (extra: object = {}, who: Person = owner) => who.post(`${A}/run`, { action: "summarize", text: passage, pageId: page, ...confirmed(), ...extra });
  const usageOf = (id = ownerId) => periodUsage(s.app.db, { kind: "account", id }, new Date(clock.time).toISOString().slice(0, 7)).ai;
  const row = (requestId: string) =>
    s.app.db
      .select()
      .from(aiProviderRequests)
      .all()
      .find((entry) => entry.quoteId === requestId);
  const chats = () => calls.filter((call) => call.path === "/v1/chat/completions");
  async function verifier() {
    const reply = await admin.post("/api/admin/machine-keys", { name: "Provider", scope: { kind: "instance" }, actions: ["ai:verify-actor"] });
    const { secret } = reply.json() as { secret: string };
    return ({ headers, body }: Call) =>
      new Client(s.app).post(
        "/api/machine/v1/ai/verify-actor",
        { instanceId: headers.get("x-ai-instance"), resourceId: headers.get("x-ai-resource") ?? body.resourceId, assertion: headers.get("x-ai-actor") },
        bearer(secret),
      );
  }
  /** Over a real connection, so that text can be read as it comes and the person can leave. */
  async function live(requestId: string, signal?: AbortSignal, who: { cookie: string } = owner, pageId = page) {
    const { app } = s;
    if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
    return fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}${A}/run`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: who.cookie },
      body: JSON.stringify({ action: "summarize", text: passage, pageId, ...confirmed({ requestId }) }),
      signal,
    });
  }
  return {
    get app() {
      return s.app;
    },
    restart: s.restart,
    admin,
    owner,
    ownerId,
    space,
    page,
    clock,
    calls,
    chats,
    logs,
    state,
    run,
    usageOf,
    row,
    member,
    share,
    createPage,
    dailyLimit,
    verifier,
    live,
    confirmed,
  };
}

const lines = (body: string) =>
  body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Line);
function problem(res: LightMyRequestResponse, status: number, error: string, message?: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json()).toMatchObject({ error, ...(message ? { message: expect.stringContaining(message) } : {}) });
}

it("is off by default and refuses an incomplete setup", () => {
  const base = { APP_SECRET: "fixture-app-secret-0123456789", AI_PROVIDER_ORIGIN: origin, AI_PROVIDER_CREDENTIAL: credential };
  expect(loadConfig(base).aiProvider).toMatchObject({ assistant: false });
  expect(loadConfig({ ...base, AI_PROVIDER_ASSISTANT: "" }).aiProvider).toMatchObject({ assistant: false });
  expect(loadConfig({ ...base, AI_PROVIDER_ASSISTANT: "true" }).aiProvider).toMatchObject({ assistant: true });
  expect(() => loadConfig({ ...base, AI_PROVIDER_ASSISTANT: "yes" })).toThrow("AI_PROVIDER_ASSISTANT");
  expect(() => loadConfig({ APP_SECRET: base.APP_SECRET, AI_PROVIDER_ASSISTANT: "true" })).toThrow("AI_PROVIDER_ASSISTANT");
});

it("leaves the Assistant's own settings alone when only text actions use the provider", async () => {
  const f = await fixture({ assistant: false });
  const listed = (await f.admin.get("/api/admin/plugins")).json().plugins.find((p: { id: string }) => p.id === "assistant");
  expect(listed.settings.map((s: { key: string }) => s.key)).toEqual(["provider", "apiKey", "model", "address", "dailyLimit", "allowGuests"]);
  expect((await f.owner.get(`${A}/info`)).json()).toMatchObject({ configured: false, provider: "Anthropic" });
  problem(await f.run(), 409, "not_configured");
  expect((await f.owner.post(`${A}/models`, { pageId: f.page })).statusCode).toBe(404);
  expect(f.calls).toHaveLength(0);
});

it("sends one identified request per click, and stores references only", async () => {
  const f = await fixture();
  const verify = await f.verifier();
  let stored: ReturnType<typeof f.row>;
  let counted = 0;
  let grant: LightMyRequestResponse | undefined;
  f.state.chat = async (call) => {
    stored = f.row(call.headers.get("idempotency-key")!);
    counted = f.usageOf().requests;
    grant = await verify(call);
    return whole(call.signal);
  };
  expect((await f.owner.get(`${A}/info`)).json()).toEqual({
    available: true,
    metered: true,
    configured: true,
    host: "provider.example.test",
    limit: 0,
    used: 0,
  });
  const listed = await f.owner.post(`${A}/models`, { pageId: f.page });
  expect(listed.json()).toEqual({
    models: [{ id: model, mode: "hosted", availability: "available", outputLimit: 4000, rate: { id: "rate-1", input: 100, cachedInput: 10, output: 400 } }],
  });

  const requestId = randomUUID();
  const res = await f.run({ requestId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers).toMatchObject({ "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  expect(lines(res.body)).toEqual([{ text: answer[0] }, { text: answer[1] }, { end: "complete" }]);

  expect(f.chats()).toHaveLength(1);
  const { headers, body } = f.chats()[0]!;
  expect(headers.get("authorization")).toBe(`Bearer ${credential}`);
  expect(headers.get("x-ai-resource")).toBe(f.page);
  expect(headers.get("x-ai-instance")).toBeTruthy();
  expect(headers.get("x-ai-actor")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(headers.get("idempotency-key")).toBe(requestId);
  expect(headers.get("cookie")).toBe(null);
  expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "stream_options"]);
  expect(body).toMatchObject({ model, max_tokens: 4000, stream: true, stream_options: { include_usage: true } });
  expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
  expect(body.messages[1].content).toContain(passage);
  expect(grant!.json()).toMatchObject({ actorId: f.ownerId, resourceId: f.page, owner: { kind: "account", id: f.ownerId } });

  // Stored and counted before it was sent, settled once with what the stream reported.
  expect(stored).toMatchObject({ status: "pending", usage: null, resourceId: f.page });
  expect(counted).toBe(1);
  expect(f.row(requestId)).toMatchObject({ status: "settled", usage: settledUsage });
  expect(f.usageOf()).toEqual({ requests: 1, inputTokens: 40, outputTokens: 6 });
  expect((await f.owner.get(`${A}/info`)).json().used).toBe(1);
  const records = JSON.stringify([f.app.db.select().from(aiProviderRequests).all(), f.app.db.select().from(auditEvents).all()]) + f.logs.join("");
  expect(records).toContain(requestId);
  for (const secret of [passage, "Summarise the passage", ...answer, credential, headers.get("x-ai-actor")!]) expect(records).not.toContain(secret);

  // The same ID is never sent or counted again.
  problem(await f.run({ requestId }), 409, "duplicate-request", "already sent once");
  expect(f.chats()).toHaveLength(1);
  expect(f.usageOf().requests).toBe(1);
});

it("chats about a page through the provider as well", async () => {
  const f = await fixture();
  const res = await f.owner.post(`${A}/chat`, {
    pageId: f.page,
    title: "Notes",
    text: "Launch on 12 March.\ud83d",
    messages: [{ role: "user", content: "When?" }],
    ...f.confirmed(),
  });
  expect(lines(res.body).at(-1)).toEqual({ end: "complete" });
  const [system, question] = f.chats()[0]!.body.messages;
  expect(system.role).toBe("system");
  // Half a character at the cut is replaced: providers refuse text that isn't well formed.
  expect(question.content).toBe('<page title="Notes">\nLaunch on 12 March.\ufffd\n</page>\n\nWhen?');
});

it("hides and refuses the Assistant's own provider settings, and never falls back to saved ones", async () => {
  const f = await fixture({ disk: true });
  const saved = { provider: "openai", model: "own-model", address: "http://127.0.0.1:1/v1", allowGuests: true };
  f.app.db.update(plugins).set({ settings: saved }).run();
  const { cookie } = f.admin;
  await f.restart();
  const admin = (method: string, url: string, body?: object) => new Client(f.app).request(method, url, body, { cookie });
  const listed = (await admin("GET", "/api/admin/plugins")).json().plugins.find((p: { id: string }) => p.id === "assistant");
  expect(listed.settings.map((s: { key: string }) => s.key)).toEqual(["dailyLimit"]);
  expect(listed.values).toEqual({ dailyLimit: 0 });
  expect(listed.description).toContain("provider.example.test");
  for (const values of [
    { provider: "ollama" },
    { apiKey: "sk-own" },
    { model: "x" },
    { address: "http://127.0.0.1" },
    { allowGuests: true },
    { apiKey: null },
  ]) {
    problem(await admin("PATCH", "/api/admin/plugins/assistant", { values }), 409, "setting_managed");
  }
  expect((await admin("PATCH", "/api/admin/plugins/assistant", { values: { dailyLimit: 5 } })).statusCode).toBe(200);
  // The earlier settings stay stored for a server that turns the mode off again.
  expect(
    f.app.db
      .select()
      .from(plugins)
      .all()
      .find((p) => p.id === "assistant")!.settings,
  ).toEqual({ ...saved, dailyLimit: 5 });
  expect((await admin("GET", `${A}/info`)).json()).toMatchObject({ metered: true, limit: 5 });

  f.state.chat = () => refused(503, "disabled");
  problem(await f.run(), 503, "disabled", "not available at the moment");
  expect(f.chats()).toHaveLength(1);
  expect(f.usageOf().requests).toBe(0);
});

it("tells administrators that the server's provider is in use, and takes the saved key back when it is not", async () => {
  const f = await fixture({ disk: true, assistant: false });
  const admin = (method: string, url: string, body?: object) => new Client(f.app).request(method, url, body, { cookie: f.admin.cookie });
  const speak = (locale: Locale) => f.app.db.update(users).set({ locale }).where(eq(users.role, "admin")).run();
  speak("en");
  const state = async () => {
    const plugin = (await admin("GET", "/api/admin/plugins")).json().plugins.find((p: { id: string }) => p.id === "assistant");
    return { plugin, setup: (await admin("GET", "/api/admin/setup")).json().assistant, info: (await admin("GET", `${A}/info`)).json() };
  };
  expect((await admin("PATCH", "/api/admin/plugins/assistant", { values: { apiKey: "sk-own", model: "own-model" } })).statusCode).toBe(200);
  const own = await state();
  expect(own.plugin.description).toContain("With your own key");
  expect(own.plugin.values).toMatchObject({ apiKey: { set: true }, model: "own-model" });
  expect(own.setup).toEqual({ installed: true, enabled: true });
  expect(own.info).toMatchObject({ configured: true, model: "own-model" });

  await f.restart(true);
  const { plugin, setup } = await state();
  expect(setup).toEqual({ installed: true, enabled: true, provider: "provider.example.test" });
  // Which provider, where it is set up, and the one setting that still counts, which is also the only one listed.
  expect(plugin.description).not.toContain("your own key");
  for (const part of ["provider.example.test", "AI_PROVIDER_", "requests per person per day"]) expect(plugin.description).toContain(part);
  expect(plugin.settings.map((s: { label: string }) => s.label)).toEqual(["Requests per person per day"]);
  problem(await admin("PATCH", "/api/admin/plugins/assistant", { values: { apiKey: "sk-other" } }), 409, "setting_managed", "AI_PROVIDER_ASSISTANT");
  for (const locale of LOCALES) {
    speak(locale);
    const { description } = (await state()).plugin;
    for (const part of ["provider.example.test", "AI_PROVIDER_"]) expect(description).toContain(part);
    expect(description).not.toContain("Anthropic");
  }
  speak("en");
  // Turned off, the assistant still says so.
  expect((await admin("PATCH", "/api/admin/plugins/assistant", { enabled: false })).statusCode).toBe(200);
  expect((await admin("GET", "/api/admin/setup")).json().assistant).toEqual({ installed: true, enabled: false, provider: "provider.example.test" });
  expect((await admin("PATCH", "/api/admin/plugins/assistant", { enabled: true })).statusCode).toBe(200);

  await f.restart(false);
  expect(await state()).toEqual(own);
});

it.each([
  [402, "insufficient-credits", 402, "no credits left"],
  [429, "budget", 429, "budget for AI use"],
  [429, "request-rate", 429, "Too many requests"],
  [409, "route-unavailable", 409, "not available at the moment"],
  [409, "key-invalid", 409, "refused the stored key"],
  [409, "key-exhausted", 409, "no quota left"],
  [422, "model-cap", 422, "too long for this model"],
  [401, "unauthenticated", 502, "refused the request"],
  [500, "a-code-nobody-listed", 502, "refused the request"],
])("gives the request back when the provider never sent it: %i %s", async (status, code, expected, message) => {
  const f = await fixture();
  f.state.chat = () => refused(status, code);
  const requestId = randomUUID();
  problem(await f.run({ requestId }), expected, code === "a-code-nobody-listed" ? "provider_error" : code, message);
  expect(f.row(requestId)).toMatchObject({ status: "canceled", usage: null });
  expect(f.usageOf().requests).toBe(0);
  expect((await f.owner.get(`${A}/info`)).json().used).toBe(0);
  expect(f.calls.map((call) => call.path)).toEqual(["/v1/models", "/v1/chat/completions"]);
});

it.each([
  ["canceled", { status: "canceled" }, { requests: 0, inputTokens: 0, outputTokens: 0 }],
  ["settled", { status: "settled", usage: settledUsage }, { requests: 1, inputTokens: 40, outputTokens: 6 }],
  ["unresolved", { status: "ambiguous" }, { requests: 1, inputTokens: 0, outputTokens: 0 }],
] as [string, Outcome, object][])("asks for the outcome of a refused request that had been sent: %s", async (status, outcome, counted) => {
  const f = await fixture();
  f.state.chat = (call) => refused(502, "unresolved", call.headers.get("idempotency-key")!);
  f.state.outcome = () => outcome;
  const requestId = randomUUID();
  const res = await f.run({ requestId });
  problem(res, 502, "unresolved", "still open");
  expect(res.json().status).toBe(status);
  const check = f.calls.at(-1)!;
  expect(check.path).toBe("/v1/status");
  expect(check.body).toEqual({ resourceId: f.page, quoteId: requestId });
  expect(check.headers.get("x-ai-actor")).not.toBe(f.chats()[0]!.headers.get("x-ai-actor"));
  expect(f.usageOf()).toEqual(counted);
  expect(f.chats()).toHaveLength(1);
});

it("counts a cut answer once, whenever its outcome becomes known", async () => {
  const f = await fixture();
  f.state.chat = (call) => {
    const stream = streamed(call.signal);
    stream.text("Half of ");
    stream.cut();
    return stream.response;
  };
  const requestId = randomUUID();
  const status = () => f.owner.post(`${A}/status`, { pageId: f.page, requestId });
  const cut = lines((await f.run({ requestId })).body);
  expect(cut).toEqual([{ text: "Half of " }, { end: "incomplete", code: "lost", status: "unresolved", message: expect.stringContaining("was lost") }]);
  expect((await status()).json()).toEqual({ status: "unresolved" });
  expect(f.usageOf()).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
  // Usage above what was asked for is no evidence.
  f.state.outcome = () => ({ status: "settled", usage: { ...settledUsage, outputTokens: 4001 } });
  expect((await status()).json()).toEqual({ status: "unresolved" });
  f.state.outcome = () => ({ status: "settled", usage: settledUsage });
  for (const res of await Promise.all([status(), status(), status()])) expect(res.json()).toEqual({ status: "settled" });
  expect(f.usageOf()).toEqual({ requests: 1, inputTokens: 40, outputTokens: 6 });
  expect(f.chats()).toHaveLength(1);

  const other = f.member("Bea");
  await f.share(f.page, other.id);
  expect((await other.post(`${A}/status`, { pageId: f.page, requestId })).statusCode).toBe(404);
});

it.each([
  ["an error in place of the end", (s: ReturnType<typeof streamed>) => (s.send({ error: { message: "x", code: "unresolved" } }), s.cut()), "unresolved"],
  ["an event that can't be read", (s: ReturnType<typeof streamed>) => (s.raw("data: {broken\n\n"), s.cut()), "lost"],
  ["the length limit", (s: ReturnType<typeof streamed>) => s.finish("length"), "cut"],
])("marks an answer as incomplete after %s", async (_name, ending, code) => {
  const f = await fixture();
  f.state.outcome = () => ({ status: "settled", usage: settledUsage });
  f.state.chat = (call) => {
    const stream = streamed(call.signal);
    stream.text("Part");
    ending(stream);
    return stream.response;
  };
  expect(lines((await f.run()).body)).toEqual([{ text: "Part" }, { end: "incomplete", code, status: "settled", message: expect.any(String) }]);
  expect(f.usageOf()).toEqual({ requests: 1, inputTokens: 40, outputTokens: 6 });
});

it("keeps a proxy's error page or an unreachable provider apart from a refusal", async () => {
  const f = await fixture();
  f.state.chat = () => new Response("<html>Bad gateway</html>", { status: 502 });
  problem(await f.run(), 502, "lost");
  expect(f.usageOf().requests).toBe(1);
  f.state.chat = () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("fixture"), { code: "ECONNRESET" }) });
  };
  problem(await f.run(), 502, "lost");
  expect(f.usageOf().requests).toBe(2);
  // Without a connection nothing can have been sent.
  f.state.chat = () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("fixture"), { code: "ECONNREFUSED" }) });
  };
  problem(await f.run(), 502, "provider_unavailable", "can't be reached");
  expect(f.usageOf().requests).toBe(2);
});

it("keeps an assertion verifiable while its answer is open, up to the limit, for 45 seconds at a time", async () => {
  const f = await fixture();
  const verify = await f.verifier();
  let stream!: ReturnType<typeof streamed>;
  const opened = new Promise<Call>((resolve) => {
    f.state.chat = (call) => {
      stream = streamed(call.signal);
      resolve(call);
      return stream.response;
    };
  });
  const started = f.clock.time;
  const pending = f.run();
  const call = await opened;
  for (const elapsed of [0, 46_000, 5 * 60_000]) {
    f.clock.time = started + elapsed;
    expect((await verify(call)).json()).toMatchObject({ observedAt: f.clock.time, expiresAt: f.clock.time + 45_000 });
  }
  stream.text("Still here. ");
  f.clock.time = started + CHAT_LIMIT_MS - 1_000;
  expect((await verify(call)).json()).toMatchObject({ expiresAt: started + CHAT_LIMIT_MS });
  f.clock.time = started + CHAT_LIMIT_MS;
  expect((await verify(call)).statusCode).toBe(404);
  stream.text("Too late.");
  const res = lines((await pending).body);
  expect(res).toEqual([
    { text: "Still here. " },
    { end: "incomplete", code: "time-limit", status: "unresolved", message: expect.stringContaining("10 minutes") },
  ]);
  expect(call.signal!.aborted).toBe(true);
});

it("ends an assertion with its answer", async () => {
  const f = await fixture();
  const verify = await f.verifier();
  await f.run();
  expect((await verify(f.chats()[0]!)).statusCode).toBe(404);
});

it.each(["share", "session", "policy"])("stops an answer when access ends in the middle of it: %s", async (what) => {
  const f = await fixture();
  const verify = await f.verifier();
  const bea = f.member("Bea");
  await f.share(f.page, bea.id);
  let stream!: ReturnType<typeof streamed>;
  let call!: Call;
  f.state.chat = (c) => {
    call = c;
    stream = streamed(c.signal);
    stream.text("Allowed. ");
    return stream.response;
  };
  const requestId = randomUUID();
  const reader = (await f.live(requestId, undefined, bea)).body!.pipeThrough(new TextDecoderStream()).getReader();
  expect(lines((await reader.read()).value!)).toEqual([{ text: "Allowed. " }]);
  expect((await verify(call)).statusCode).toBe(200);

  if (what === "share") await f.owner.request("DELETE", `/api/pages/${f.page}/shares/${bea.id}`);
  else if (what === "session") await bea.post("/api/auth/logout");
  else patchPolicy(f.app.db, { kind: "account", id: f.ownerId }, 0, { features: { ai: false } });
  expect((await verify(call)).statusCode).toBe(404);
  f.clock.time += 5_000;
  stream.text("Not for them.");
  let rest = "";
  for (let part = await reader.read(); !part.done; part = await reader.read()) rest += part.value;
  expect(lines(rest)).toEqual([{ end: "incomplete", code: "access-ended", status: "unresolved", message: expect.stringContaining("access") }]);
  expect(call.signal!.aborted).toBe(true);
  // The page's owner is charged, not the person who asked, and the request stays counted.
  expect(f.usageOf().requests).toBe(1);
  expect(f.usageOf(bea.id).requests).toBe(0);
});

/** Bea, a member of a team, reading an answer on a page of its space that is open to a group she is in. */
async function teamAnswer() {
  const f = await fixture();
  const verify = await f.verifier();
  const actions = ["accounts:write", "teams:write", "members:write"];
  const { secret } = (await f.admin.post("/api/admin/machine-keys", { name: "Teams", scope: { kind: "instance" }, actions })).json();
  const machine = async (method: string, url: string, body?: unknown) => {
    const reply = await new Client(f.app).request(method, `/api/machine/v1${url}`, body, bearer(secret));
    expect(reply.statusCode, `${method} ${url} ${reply.body}`).toBeLessThan(300);
    return reply;
  };
  const as = async (method: string, url: string, body?: unknown) => {
    const reply = await f.owner.request(method, url, body);
    expect(reply.statusCode, `${method} ${url} ${reply.body}`).toBeLessThan(300);
    return reply;
  };
  const newTeam = async (name: string) => (await machine("POST", "/teams", { name, ownerId: f.ownerId })).json().team.id as string;
  const newSpace = async (teamId: string) => (await as("POST", `/api/teams/${teamId}/workspaces`, { name: "Team space" })).json().workspace.id as string;
  const newGroup = async (teamId: string) => (await as("POST", `/api/teams/${teamId}/groups`, { name: `Group ${randomUUID()}` })).json().group.id as string;
  const [team, otherTeam] = [await newTeam("Team"), await newTeam("Other team")];
  const [space, otherSpace] = [await newSpace(team), await newSpace(otherTeam)];
  const page = await f.createPage(space);
  const [bea, cleo] = [f.member("Bea"), f.member("Cleo")];
  const [group, otherGroup] = [await newGroup(team), await newGroup(otherTeam)];
  const sql = (statement: string, ...values: unknown[]) => {
    const { changes } = f.app.db.$client.prepare(statement).run(...values);
    expect(changes, statement).toBeGreaterThan(0);
  };
  const join = (teamId: string, userId: string, role = "member") => machine("PUT", `/teams/${teamId}/members/${userId}`, { role });
  const leave = (teamId: string, userId: string) => machine("DELETE", `/teams/${teamId}/members/${userId}`);
  const enter = (groupId: string, userId: string) => sql("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", groupId, userId);
  const policy = (scope: PolicyScope, patch: object) => {
    patchPolicy(f.app.db, scope, readPolicy(f.app.db, scope).revision, patch, () => true);
  };
  for (const id of [team, otherTeam]) await join(id, bea.id);
  enter(group, bea.id);
  enter(otherGroup, bea.id);
  sql("INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES (?, ?, 'editor')", space, group);

  let call!: Call;
  let stream!: ReturnType<typeof streamed>;
  f.state.chat = (c) => {
    call = c;
    stream = streamed(c.signal);
    stream.text("First. ");
    return stream.response;
  };
  const requestId = randomUUID();
  const body = (await f.live(requestId, undefined, bea, page)).body!;
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  expect(lines((await reader.read()).value!)).toEqual([{ text: "First. " }]);
  const status = async () => (await verify(call)).statusCode;
  expect(await status()).toBe(200);
  const rest = async () => {
    let text = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) text += part.value;
    return lines(text);
  };
  const ids = { team, otherTeam, space, otherSpace, page, group, otherGroup, bea: bea.id, cleo: cleo.id, owner: f.ownerId };
  // The shared server goes on with the next test, so what it set for the whole instance has to go again.
  cleanups.push(async () => {
    policy({ kind: "instance" }, { limits: { aiRequestsPerDay: null, storageBytes: null }, features: { ai: null, plugins: null, publicLinks: null } });
  });
  return { ...ids, f, bearer: bea, stream, status, rest, sql, machine, as, join, leave, enter, policy, newGroup };
}
type TeamAnswer = Awaited<ReturnType<typeof teamAnswer>>;

it("goes on with an answer while other people's membership and unrelated settings of the team change", async () => {
  const t = await teamAnswer();
  const team = { kind: "team", id: t.team } as const;
  const unrelated: [string, () => unknown][] = [
    ["a colleague joins", () => t.join(t.team, t.cleo)],
    ["a colleague gets another role", () => t.join(t.team, t.cleo, "admin")],
    ["a colleague's account is disabled", () => t.sql("UPDATE users SET disabled = 1, name = 'Cleo C' WHERE id = ?", t.cleo)],
    ["a colleague's account is enabled", () => t.sql("UPDATE users SET disabled = 0 WHERE id = ?", t.cleo)],
    ["a colleague waits for a place", () => t.sql("UPDATE team_members SET waiting_id = 'w', waiting_since = 1 WHERE user_id = ?", t.cleo)],
    ["a colleague returns", () => t.sql("UPDATE team_members SET waiting_id = NULL, waiting_since = NULL WHERE user_id = ?", t.cleo)],
    ["a colleague enters the same group", () => t.enter(t.group, t.cleo)],
    ["a group is made and renamed", async () => t.sql("UPDATE groups SET name = 'Renamed' WHERE id = ?", await t.newGroup(t.team))],
    [
      "a colleague gets a grant of their own",
      () => t.sql("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')", t.space, t.cleo),
    ],
    ["a colleague leaves", () => t.leave(t.team, t.cleo)],
    ["someone is invited", () => t.machine("POST", `/teams/${t.team}/invitations`, { email: "someone@example.test" })],
    ["the member limit changes", () => t.policy(team, { limits: { activeMembers: 20 } })],
    ["new members need an approval", () => t.policy(team, { features: { memberApproval: true } })],
    [
      "other limits and switches of the team change",
      () => t.policy(team, { limits: { storageBytes: 10 ** 9, historyDays: 3 }, features: { publicLinks: false } }),
    ],
    ["the daily limit changes and the switch is set to what it was", () => t.policy(team, { limits: { aiRequestsPerDay: 50 }, features: { ai: true } })],
    ["plugins other than the Assistant are left out", () => t.policy(team, { pluginAllowlist: ["assistant"] })],
    ["other settings of the instance change", () => t.policy({ kind: "instance" }, { limits: { storageBytes: 10 ** 10 }, features: { publicLinks: false } })],
    ["AI is off for another team", () => t.policy({ kind: "team", id: t.otherTeam }, { features: { ai: false } })],
    ["AI is off for the person's own pages", () => t.policy({ kind: "account", id: t.bea }, { features: { ai: false } })],
    ["the role in another team changes", () => t.join(t.otherTeam, t.bea, "admin")],
    [
      "a group of another team gets a grant there",
      () => t.sql("INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES (?, ?, 'viewer')", t.otherSpace, t.otherGroup),
    ],
    ["the person changes their name", () => t.sql("UPDATE users SET name = 'Bea B' WHERE id = ?", t.bea)],
    ["a page elsewhere in the space is made and deleted", async () => t.as("DELETE", `/api/pages/${await t.f.createPage(t.space)}`)],
  ];
  for (const [name, change] of unrelated) {
    await change();
    expect(await t.status(), name).toBe(200);
  }
  t.f.clock.time += 5_000;
  t.stream.text("Second.");
  t.stream.finish();
  expect(await t.rest()).toEqual([{ text: "Second." }, { end: "complete" }]);
});

const back = (change: (t: TeamAnswer) => unknown, undo: (t: TeamAnswer) => unknown) => async (t: TeamAnswer) => {
  await change(t);
  await undo(t);
};
const settings = (scope: (t: TeamAnswer) => PolicyScope, patch: object) => (t: TeamAnswer) => t.policy(scope(t), patch);
const theTeam = (t: TeamAnswer): PolicyScope => ({ kind: "team", id: t.team });
const everyone = (): PolicyScope => ({ kind: "instance" });
const themselves = (t: TeamAnswer): PolicyScope => ({ kind: "account", id: t.bea });
const role = (name: string) => (t: TeamAnswer) => t.join(t.team, t.bea, name);
const on = { features: { ai: true, plugins: true }, limits: { aiRequestsPerDay: null } };

it.each<[string, (t: TeamAnswer) => unknown]>([
  ["they are removed from the team", (t) => t.leave(t.team, t.bea)],
  [
    "they are removed, and join again with the same access",
    back((t) => t.sql("DELETE FROM team_members WHERE user_id = ? AND team_id = ?", t.bea, t.team), role("member")),
  ],
  ["their team role changes, and changes back", back(role("admin"), role("member"))],
  [
    "they lose their place in the team, and get it back",
    back(
      (t) => t.sql("UPDATE team_members SET waiting_id = 'w', waiting_since = 1 WHERE user_id = ? AND team_id = ?", t.bea, t.team),
      (t) => t.sql("UPDATE team_members SET waiting_id = NULL, waiting_since = NULL WHERE user_id = ? AND team_id = ?", t.bea, t.team),
    ),
  ],
  ["they leave the group", (t) => t.sql("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", t.group, t.bea)],
  ["the group is deleted", (t) => t.sql("DELETE FROM groups WHERE id = ?", t.group)],
  [
    "the group's grant is lowered, and raised again",
    back(
      (t) => t.sql("UPDATE workspace_group_members SET role = 'viewer' WHERE group_id = ?", t.group),
      (t) => t.sql("UPDATE workspace_group_members SET role = 'editor' WHERE group_id = ?", t.group),
    ),
  ],
  ["the group's grant is removed", (t) => t.sql("DELETE FROM workspace_group_members WHERE group_id = ?", t.group)],
  [
    "the page goes to the trash, and comes back",
    back(
      (t) => t.as("DELETE", `/api/pages/${t.page}`),
      (t) => t.as("POST", `/api/pages/${t.page}/restore`),
    ),
  ],
  ["the page moves below another one", async (t) => t.sql("UPDATE pages SET parent_id = ? WHERE id = ?", await t.f.createPage(t.space), t.page)],
  ["the space goes to another team of theirs", (t) => t.sql("UPDATE workspace_ownership SET team_id = ? WHERE workspace_id = ?", t.otherTeam, t.space)],
  ["AI is switched off for the team", settings(theTeam, { features: { ai: false } })],
  ["AI is switched off for the team, and on again", back(settings(theTeam, { features: { ai: false } }), settings(theTeam, on))],
  ["AI is switched off for the instance", settings(everyone, { features: { ai: false } })],
  ["AI is switched off for the instance, and on again", back(settings(everyone, { features: { ai: false } }), settings(everyone, on))],
  ["the team may make no requests at all", settings(theTeam, { limits: { aiRequestsPerDay: 0 } })],
  ["plugins are off for the team", settings(theTeam, { features: { plugins: false } })],
  ["plugins are off for the instance, and on again", back(settings(everyone, { features: { plugins: false } }), settings(everyone, on))],
  ["plugins are off for their account", settings(themselves, { features: { plugins: false } })],
  ["the team leaves out the Assistant", settings(theTeam, { pluginAllowlist: ["kanban"] })],
  ["the team left out the Assistant for a moment", back(settings(theTeam, { pluginAllowlist: [] }), settings(theTeam, { pluginAllowlist: null }))],
  ["their account is disabled", (t) => t.machine("POST", `/accounts/${t.bea}/disable`)],
  ["their session ends", (t) => t.bearer.post("/api/auth/logout")],
])("stops an answer in a team when %s", async (_name, change) => {
  const t = await teamAnswer();
  await change(t);
  expect(await t.status()).toBe(404);
  t.f.clock.time += 5_000;
  t.stream.text("Not for them.");
  expect(await t.rest()).toEqual([expect.objectContaining({ end: "incomplete", code: "access-ended" })]);
});

it("hangs up on the provider when the person leaves, then asks for the outcome", async () => {
  const f = await fixture();
  const asked = new Promise<void>((resolve) => {
    f.state.outcome = () => {
      resolve();
      return { status: "settled", usage: settledUsage };
    };
  });
  let call!: Call;
  f.state.chat = (c) => {
    call = c;
    const stream = streamed(c.signal);
    stream.text("Begun");
    return stream.response;
  };
  const requestId = randomUUID();
  const person = new AbortController();
  const reader = (await f.live(requestId, person.signal)).body!.getReader();
  await reader.read();
  person.abort();
  await asked;
  expect(call.signal!.aborted).toBe(true);
  await expect.poll(() => f.row(requestId)).toMatchObject({ status: "settled", usage: settledUsage });
  expect(f.usageOf()).toEqual({ requests: 1, inputTokens: 40, outputTokens: 6 });
  expect(f.chats()).toHaveLength(1);
});

it("hangs up on a provider that hasn't answered yet when the person leaves", async () => {
  const f = await fixture();
  const opened = new Promise<Call>((resolve) => {
    f.state.chat = (call) => {
      resolve(call);
      return new Promise((_resolve, reject) => call.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    };
  });
  const person = new AbortController();
  const requestId = randomUUID();
  const response = f.live(requestId, person.signal).catch(() => null);
  const call = await opened;
  person.abort();
  await response;
  await expect.poll(() => call.signal!.aborted).toBe(true);
  await expect.poll(() => f.calls.at(-1)!.path).toBe("/v1/status");
  expect(f.row(requestId)).toMatchObject({ status: "pending" });
  expect(f.usageOf().requests).toBe(1);
});

it("settles a request that a restart left open the next time its page asks for models", async () => {
  const f = await fixture({ disk: true });
  f.state.chat = () => new Response(null, { status: 502 });
  const requestId = randomUUID();
  await f.run({ requestId });
  expect(f.row(requestId)).toMatchObject({ status: "pending" });
  await f.restart();
  f.state.outcome = () => ({ status: "canceled" });
  expect((await f.owner.post(`${A}/models`, { pageId: f.page })).statusCode).toBe(200);
  await expect.poll(() => f.row(requestId)).toMatchObject({ status: "canceled" });
  expect(f.usageOf().requests).toBe(0);
  expect(f.chats()).toHaveLength(1);
});

it("enforces the AI switch and both daily limits before anything is sent", async () => {
  const f = await fixture();
  await f.dailyLimit(1);
  expect((await f.run()).statusCode).toBe(200);
  problem(await f.run(), 429, "daily_limit", "today's 1 requests");
  await f.dailyLimit(0);
  const scope = { kind: "account", id: f.ownerId } as const;
  patchPolicy(f.app.db, scope, 0, { limits: { aiRequestsPerDay: 1 } });
  problem(await f.run(), 429, "daily_limit", "The daily request limit was reached");
  patchPolicy(f.app.db, scope, 1, { features: { ai: false } });
  problem(await f.run(), 403, "ai_off");
  problem(await f.owner.post(`${A}/models`, { pageId: f.page }), 403, "ai_off");
  expect(f.chats()).toHaveLength(1);
  expect(
    f.app.db
      .select()
      .from(aiProviderRequests)
      .all()
      .filter((row) => row.ownerId === f.ownerId),
  ).toHaveLength(1);
});

it("lets only one of several requests take the last place of the day", async () => {
  const f = await fixture();
  patchPolicy(f.app.db, { kind: "account", id: f.ownerId }, 0, { limits: { aiRequestsPerDay: 1 } });
  const codes = (await Promise.all(Array.from({ length: 5 }, () => f.run()))).map((res) => res.statusCode).sort();
  expect(codes).toEqual([200, 429, 429, 429, 429]);
  expect(f.chats()).toHaveLength(1);
});

it("needs a page with an owner who can be charged, and a member who belongs there", async () => {
  const f = await fixture();
  problem(await f.run({ pageId: undefined }), 400, "page_required", "owner of the page is charged");
  problem(await f.owner.post(`${A}/chat`, { messages: [{ role: "user", content: "Hi" }], ...f.confirmed() }), 400, "page_required");
  problem(await f.owner.post(`${A}/models`, {}), 400, "page_required");

  // Someone from outside a team may edit a page shared from one of its older spaces, but not spend for it.
  const team = await f.admin.post("/api/admin/machine-keys", { name: "Teams", scope: { kind: "instance" }, actions: ["teams:write"] });
  const created = await new Client(f.app).post("/api/machine/v1/teams", { name: "Team", ownerId: f.ownerId }, bearer(team.json().secret));
  const space = await f.owner.post(`/api/teams/${created.json().team.id}/workspaces`, { name: "Team space" });
  const teamPage = await f.createPage(space.json().workspace.id);
  f.app.db.update(workspaceOwnership).set({ teamGrantsOnly: false }).where(eq(workspaceOwnership.workspaceId, space.json().workspace.id)).run();
  const outsider = f.member("Olga");
  await f.share(teamPage, outsider.id);
  problem(await f.run({ pageId: teamPage }, outsider), 404, "not_found", "belongs to a team");
  expect((await f.run({ pageId: teamPage })).statusCode).toBe(200);
  const month = new Date(f.clock.time).toISOString().slice(0, 7);
  expect(periodUsage(f.app.db, { kind: "team", id: created.json().team.id }, month).ai.requests).toBe(1);
  expect(f.usageOf().requests).toBe(0);

  const email = `gina-${randomUUID()}@example.test`;
  const invited = await f.owner.post(`/api/pages/${f.page}/guests`, { email, role: "editor" });
  expect(invited.statusCode, invited.body).toBe(200);
  const guest = new Client(f.app);
  const token = invited.json().url.split("/invite/")[1];
  await guest.post(`/api/invitations/${token}/accept`, { name: "Gina", email, password: "gina-password", locale: "en" });
  expect((await guest.get(`${A}/info`)).json().available).toBe(false);
  problem(await f.run({}, guest), 403, "forbidden", "members only");
  expect(f.chats()).toHaveLength(1);
});

it("sends only what the person confirmed: model, rate and answer limit", async () => {
  const f = await fixture();
  problem(await f.run({ rateId: "rate-0" }), 409, "rate-changed", "rate of this model has changed");
  problem(await f.run({ model: "another" }), 409, "route-unavailable");
  problem(await f.run({ requestId: "not-an-id" }), 400, "invalid_input", "Reload the page");
  problem(await f.run({ rateId: undefined }), 400, "invalid_input");
  f.state.models = [{ id: model, mode: "own-key", contextTokens: 50_000, outputTokens: 9000, availability: "exhausted" }];
  problem(await f.run({ rateId: null }), 409, "key-exhausted");
  expect(f.chats()).toHaveLength(0);
  expect(f.usageOf().requests).toBe(0);
  f.state.models = [{ id: model, mode: "own-key", contextTokens: 50_000, outputTokens: 9000, availability: "available" }];
  expect((await f.owner.post(`${A}/models`, { pageId: f.page })).json().models).toEqual([
    { id: model, mode: "own-key", availability: "available", outputLimit: 8000, rate: null },
  ]);
  await f.run({ rateId: null, outputLimit: 8000 });
  await f.run({ rateId: null, outputLimit: 500 });
  await f.run({ rateId: null, outputLimit: 1_000_000 });
  expect(f.chats().map((call) => call.body.max_tokens)).toEqual([8000, 500, 8000]);
});

it("doesn't accept a personal token in place of the person's session", async () => {
  const f = await fixture();
  const { token } = (await f.owner.post("/api/tokens", { name: "Script", workspaceIds: [f.space], readOnly: false })).json();
  const res = await new Client(f.app).post(`${A}/run`, { action: "summarize", text: passage, pageId: f.page, ...f.confirmed() }, bearer(token));
  expect(res.statusCode).toBeGreaterThanOrEqual(401);
  expect(res.statusCode).toBeLessThanOrEqual(403);
  expect(f.calls).toHaveLength(0);
});

it("lets one person keep only a few answers open", async () => {
  const f = await fixture();
  const streams: ReturnType<typeof streamed>[] = [];
  f.state.chat = (call) => {
    streams.push(streamed(call.signal));
    return streams.at(-1)!.response;
  };
  const open = Array.from({ length: 5 }, () => f.run());
  await expect.poll(() => streams.length).toBe(5);
  problem(await f.run(), 503, "busy", "busy");
  expect(f.usageOf().requests).toBe(5);
  for (const stream of streams) stream.finish();
  for (const res of await Promise.all(open)) expect(lines(res.body)).toEqual([{ end: "complete" }]);
});

it("settles an answer that nobody reads any more once its limit is over", async () => {
  const f = await fixture();
  const config = loadConfig({ APP_SECRET: "fixture-app-secret-0123456789", AI_PROVIDER_ORIGIN: origin, AI_PROVIDER_CREDENTIAL: credential });
  const service = createAiService(f.app, config.aiProvider!, config.appSecret, async (url, init) => {
    if (url.pathname === "/v1/models") return Response.json({ models: f.state.models });
    if (url.pathname === "/v1/chat/completions") return streamed(init.signal).response;
    return Response.json({ quoteId: JSON.parse(String(init.body)).quoteId, status: "settled", usage: settledUsage });
  });
  const requestId = randomUUID();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const digest = hashToken(f.owner.cookie.slice(SESSION_COOKIE.length + 1));
    const input = { ...f.confirmed({ requestId }), resourceId: f.page, messages: [{ role: "user" as const, content: passage }], memberLimit: 0 };
    await service.chat({ kind: "browser", digest, userId: f.ownerId }, input, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(CHAT_LIMIT_MS - 1_000);
    expect(f.row(requestId)).toMatchObject({ status: "pending" });
    await vi.advanceTimersByTimeAsync(1_000);
    for (let turn = 0; turn < 50 && f.row(requestId)!.status === "pending"; turn++) await new Promise((done) => setImmediate(done));
    expect(f.row(requestId)).toMatchObject({ status: "settled" });
  } finally {
    vi.useRealTimers();
    service.close();
  }
});
