import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import * as passwords from "../src/auth/password.js";
import { newToken } from "../src/auth/tokens.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { canonicalPayloadHash } from "../src/page-creation.js";
import { decryptSecret, secretKey } from "../src/secrets.js";
import { CODE_MS } from "../src/mobile/sessions/grants.js";
import { ABSOLUTE_MS, ACCESS_SECONDS, IDLE_MS } from "../src/mobile/sessions/store.js";
import { ADMIN, Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const url = "/api/setup";
const nativeInput = { ...ADMIN, device: { deviceName: "Setup iPad", platform: "iPadOS", appVersion: "1.0" } };
let app: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (app) {
    await app.close();
    app.db.$client.close();
    app = undefined;
  }
});

const setupHeaders = () => ({
  "x-nibloft-setup": "device",
  "x-nibloft-setup-proof": newToken(),
  "idempotency-key": timeOrderedId(),
});

const count = (table: "users" | "workspaces" | "sessions" | "mobile_device_sessions" | "mobile_first_run") =>
  app!.db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
const audit = () => app!.db.$client.prepare("SELECT action, details FROM audit_events ORDER BY id").all();
const refresh = (client: Client, body: TokenPair) =>
  client.post("/api/oauth/token", {
    client_id: MOBILE_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: body.refresh_token,
    refresh_request_id: newToken(),
  });

it("exposes only the browser setup status and requires a device session for protected first-run reads", async () => {
  app = await makeApp();
  const client = new Client(app);
  const browser = await client.get(url);
  const native = await client.request("GET", url, undefined, { "x-nibloft-setup": "device" });
  expect(native.body).toBe(browser.body);
  expect(native.json()).toEqual({ needsSetup: true, mail: false, sso: null, passkeys: "http://localhost:3000" });
  for (const path of ["/api/onboarding", "/api/admin/setup", "/api/workspaces/hidden/members"]) {
    expect((await client.get(path)).statusCode, path).toBe(401);
  }
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(true);
});

it("bootstraps exactly one device and account and replays its original encrypted reply", async () => {
  app = await makeApp();
  const client = new Client(app);
  const exact = setupHeaders();
  const notices = vi.spyOn(app.mailer, "deviceNoticeLater");
  const [first, replay] = await Promise.all([client.post(url, nativeInput, exact), client.post(url, nativeInput, exact)]);
  expect([first.statusCode, replay.statusCode], [first.body, replay.body].join("\n")).toEqual([200, 200]);
  expect(replay.body).toBe(first.body);
  expect(first.headers["cache-control"]).toBe("no-store");
  expect(first.headers["set-cookie"]).toBeUndefined();
  expect((await client.post(url, { ...nativeInput, email: "racer@example.test" }, setupHeaders())).json().error).toBe("already_setup");
  const result = first.json();
  expect(result).toMatchObject({
    user: { role: "admin", disabled: false, emailVerified: true, locale: "fr" },
    access_token: expect.stringMatching(/^nm_at_/),
    refresh_token: expect.stringMatching(/^nm_rt_/),
    token_type: "Bearer",
    expires_in: ACCESS_SECONDS,
  });
  expect([count("users"), count("workspaces"), count("sessions"), count("mobile_device_sessions"), count("mobile_first_run")]).toEqual([1, 1, 0, 1, 1]);
  expect(audit()).toEqual([
    { action: "account.created", details: '{"via":"setup","role":"admin"}' },
    { action: "account.device_session_created", details: null },
  ]);
  expect(notices).toHaveBeenCalledTimes(1);
  const sessionTiming = app.db.$client
    .prepare("SELECT expires_at - created_at AS idle, absolute_expires_at - created_at AS absolute, sso_issuer AS sso FROM mobile_device_sessions")
    .get();
  expect(sessionTiming).toEqual({ idle: IDLE_MS, absolute: ABSOLUTE_MS, sso: null });
  const stored = app.db.$client.prepare("SELECT * FROM mobile_first_run").get();
  expect(stored).toMatchObject({ outcome: expect.stringMatching(/^enc:v1:/) });
  for (const secret of [ADMIN.password, result.access_token, result.refresh_token, exact["x-nibloft-setup-proof"]])
    expect(JSON.stringify(stored)).not.toContain(secret);
  expect((await client.post(url, nativeInput, { ...exact, "x-nibloft-setup-proof": newToken() })).json().error).toBe("already_setup");
  expect((await client.post(url, { ...nativeInput, name: "Changed" }, exact)).json().error).toBe("idempotency_key_reused");
  const auth = bearer(result.access_token);
  const current = await client.request("GET", PATH + "/current", undefined, auth);
  expect(current.json()).toMatchObject({ user: result.user, session: { deviceName: "Setup iPad" } });
  expect((await client.request("GET", "/api/onboarding", undefined, auth)).json()).toMatchObject({ setup: true, tour: true });
  expect((await client.get(url)).json().needsSetup).toBe(false);
  expect((await refresh(client, result)).statusCode).toBe(200);
  expect((await client.post(url, nativeInput, exact)).json().error).toBe("already_setup");
});

it("allows only one first admin when a browser and a device race", async () => {
  app = await makeApp();
  const browser = new Client(app);
  const client = new Client(app);
  const [web, device] = await Promise.all([browser.post(url, ADMIN), client.post(url, { ...nativeInput, email: "device@example.test" }, setupHeaders())]);
  expect([web.statusCode, device.statusCode].sort()).toEqual([200, 409]);
  expect([count("users"), count("workspaces"), count("mobile_first_run")]).toEqual([1, 1, 1]);
  expect(audit().filter((entry) => (entry as { action: string }).action === "account.created")).toHaveLength(1);
  // An empty installation keeps its original browser recovery flow and closes native bootstrap.
  app.db.$client.exec("DELETE FROM users");
  expect((await client.get(url)).json().needsSetup).toBe(true);
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(false);
  expect((await client.post(url, nativeInput, setupHeaders())).json().error).toBe("already_setup");
  expect((await browser.post(url, ADMIN)).statusCode).toBe(200);
  expect(count("users")).toBe(1);
});

it("leaves bootstrap open if the account, device or receipt fails to commit", async () => {
  app = await makeApp();
  const client = new Client(app);
  const headers = setupHeaders();
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_bootstrap_receipt BEFORE UPDATE ON mobile_first_run
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END
  `);
  try {
    expect((await client.post(url, nativeInput, headers)).statusCode).toBe(500);
    expect([count("users"), count("workspaces"), count("mobile_device_sessions"), count("mobile_first_run")]).toEqual([0, 0, 0, 0]);
    expect(audit()).toEqual([]);
    expect((await client.get(url)).json().needsSetup).toBe(true);
  } finally {
    app.db.$client.exec("DROP TRIGGER fail_bootstrap_receipt");
  }
  expect((await client.post(url, nativeInput, headers)).statusCode).toBe(200);
});

function v7At(ms: number) {
  const hex = ms.toString(16).padStart(12, "0");
  const random = randomUUID();
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${random.slice(15)}`;
}

it("checks bootstrap validation, freshness, origin and the desktop token on the browser route", async () => {
  const desktopToken = "fixture-desktop-token".repeat(2);
  app = await makeApp(undefined, { NIBLOFT_DESKTOP_TOKEN: desktopToken });
  const client = new Client(app);
  const exact = setupHeaders();
  expect((await client.post(url, nativeInput, exact)).statusCode).toBe(404);
  const headers = { ...exact, "x-nibloft-desktop-token": desktopToken };
  expect((await client.post(url, nativeInput, { ...headers, origin: "https://cross-origin.example" })).json().error).toBe("bad_origin");
  expect((await client.post(url, JSON.stringify(nativeInput), { ...headers, "content-type": "text/plain" })).statusCode).toBe(415);
  expect((await client.post(url, { ...nativeInput, password: "short" }, headers)).json().error).toBe("invalid_input");
  expect((await client.post(url, { ...nativeInput, device: { deviceName: "bad\u202ename" } }, headers)).json().error).toBe("invalid_input");
  expect((await client.post(url, nativeInput, { ...headers, "x-nibloft-setup-proof": "bad" })).json().error).toBe("invalid_input");
  for (const delta of [-CODE_MS - 1000, CODE_MS + 1000]) {
    expect((await client.post(url, nativeInput, { ...headers, "idempotency-key": v7At(Date.now() + delta) })).json().error).toBe("expired");
  }
  expect(count("users")).toBe(0);
  expect((await client.post(url, nativeInput, headers)).statusCode).toBe(200);
  expect((await client.post(url, nativeInput, exact)).statusCode).toBe(404);
});

it("shares the browser and device setup IP budget without allocating receipts for refusals", async () => {
  app = await makeApp();
  const client = new Client(app);
  for (let i = 0; i < 10; i++) {
    const headers = i % 2 ? setupHeaders() : undefined;
    expect((await client.post(url, { name: "" }, headers)).statusCode).toBe(400);
  }
  const limited = await client.post(url, nativeInput, setupHeaders());
  expect(limited.statusCode, limited.body).toBe(429);
  expect(limited.headers["retry-after"]).toBeDefined();
  expect(count("mobile_first_run")).toBe(0);
});

it("refuses recovery after the bootstrap window or a restored generation", async () => {
  app = await makeApp();
  const client = new Client(app);
  const headers = setupHeaders();
  expect((await client.post(url, nativeInput, headers)).statusCode).toBe(200);
  const previous = app.db.$client.prepare("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get();
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run("b".repeat(32));
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(previous);
  expect((await client.post(url, nativeInput, headers)).statusCode).toBe(200);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + CODE_MS + 1000);
  try {
    expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  } finally {
    vi.restoreAllMocks();
  }
});

it("follows the operator's device sign-in availability", async () => {
  app = await makeApp(undefined, { MOBILE_OAUTH_REDIRECT_URIS: "nibloft://oauth/callback" });
  const client = new Client(app);
  const descriptor = (await client.get("/api/mobile/discovery")).json();
  expect(descriptor.operations.spaceAdmin.bootstrap).toBe(false);
  expect((await client.post(url, nativeInput, setupHeaders())).statusCode).toBe(404);
  expect(count("users")).toBe(0);
  expect((await client.post(url, ADMIN)).statusCode).toBe(200);
});

it("lets operators disable device bootstrap while keeping browser setup and device sign-in available", async () => {
  const origin = "https://nibloft.example.test";
  app = await makeApp(undefined, { APP_URL: origin, MOBILE_BOOTSTRAP: "false" });
  const client = new Client(app);
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(false);
  expect((await client.get(url)).json().needsSetup).toBe(true);

  const refused = await client.post(url, nativeInput, setupHeaders());
  expect(refused.statusCode, refused.body).toBe(404);
  expect(refused.json().error).toBe("not_found");
  expect([count("users"), count("mobile_device_sessions"), count("mobile_first_run")]).toEqual([0, 0, 0]);

  const browser = await setupAdmin(app);
  expect(browser.cookie).toBeTruthy();
  await expect(signInDevice(client, browser, {}, origin)).resolves.toMatchObject({ access_token: expect.stringMatching(/^nm_at_/) });
});

it("rechecks account existence after hashing two browser setup requests", async () => {
  app = await makeApp();
  const first = new Client(app);
  const second = new Client(app);
  const responses = await Promise.all([first.post(url, ADMIN), second.post(url, { ...ADMIN, email: "second@example.test" })]);
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  expect([count("users"), count("sessions")]).toEqual([1, 1]);
});

it("serializes desktop ticket initialization with device bootstrap", async () => {
  const token = "fixture-desktop-token".repeat(2);
  app = await makeApp(undefined, { NIBLOFT_DESKTOP_TOKEN: token });
  const client = new Client(app);
  const desktopHeaders = { "x-nibloft-desktop-token": token };
  const makeTicket = async () => (await client.post("/api/desktop/ticket", {}, desktopHeaders)).json().ticket;
  const [a, b] = await Promise.all([makeTicket(), makeTicket()]);
  const responses = await Promise.all([
    client.get(`/api/desktop/session?ticket=${a}`),
    client.get(`/api/desktop/session?ticket=${b}`),
    client.post(url, nativeInput, { ...setupHeaders(), ...desktopHeaders }),
  ]);
  expect(responses.slice(0, 2).map(({ statusCode }) => statusCode)).toEqual([302, 302]);
  expect([200, 409]).toContain(responses[2]!.statusCode);
  expect([count("users"), count("sessions")]).toEqual([1, 2]);
  expect((await client.get(url)).json().needsSetup).toBe(false);
});

it("does not recover a bootstrap session after the account changes security state", async () => {
  app = await makeApp();
  const client = new Client(app);
  const headers = setupHeaders();
  const first = await client.post(url, nativeInput, headers);
  expect(first.statusCode).toBe(200);
  app.db.$client.exec("UPDATE users SET totp_secret = 'existing-factor'");
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  app.db.$client.exec("UPDATE users SET totp_secret = NULL, role = 'member'");
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  app.db.$client.exec("UPDATE users SET role = 'admin', disabled = 1");
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
});

const receiptRow = (instance: FastifyInstance) =>
  instance.db.$client
    .prepare<[], { payload_hash: string | null; proof_hash: string | null; outcome: string | null }>(
      "SELECT payload_hash, proof_hash, outcome FROM mobile_first_run WHERE id = 1",
    )
    .get();

it.each([
  { label: "original", password: ADMIN.password },
  { label: "alternate", password: "alternate bootstrap password" },
])("stores the same password-free fingerprint with the $label password", async ({ password }) => {
  app = await makeApp();
  const client = new Client(app);
  const headers = setupHeaders();
  const result = await client.post(url, { ...nativeInput, password }, headers);
  expect(result.statusCode).toBe(200);
  const stored = receiptRow(app)!;
  const { name, email, locale, device } = nativeInput;
  const body = { name, email, locale, device };
  const fingerprint = createHmac("sha256", secretKey(app.config.appSecret, "mobile-bootstrap-request"))
    .update(canonicalPayloadHash({ method: "POST", route: url, params: {}, query: {}, body }))
    .digest("hex");
  expect(stored.payload_hash).toBe(fingerprint);
  const decoded = decryptSecret(secretKey(app.config.appSecret, "mobile-bootstrap-receipt"), stored.outcome!);
  expect(JSON.parse(decoded!).payloadHash).toBe(fingerprint);
  const changed = await client.post(url, { ...nativeInput, password: "changed password" }, headers);
  expect(changed.json().error).toBe("idempotency_key_reused");
  expect(receiptRow(app)).toEqual(stored);
});

it.each(["replay", "periodic retention"] as const)("erases an expired bootstrap reply through %s and keeps the latch", async (path) => {
  app = await makeApp();
  const client = new Client(app);
  const headers = setupHeaders();
  const result = await client.post(url, nativeInput, headers);
  expect(result.statusCode).toBe(200);
  expect((await client.post(url, nativeInput, headers)).body).toBe(result.body);
  expect(receiptRow(app)).toEqual({ payload_hash: expect.any(String), proof_hash: expect.any(String), outcome: expect.any(String) });
  const now = Date.now();
  app.db.$client.prepare("UPDATE mobile_first_run SET expires_at = ? WHERE id = 1").run(now);
  if (path === "periodic retention") {
    createCommandStore(app.db, app.config.appSecret).expire(now);
  } else {
    // Cleanup also runs when the retry has a different proof and key.
    expect((await client.post(url, nativeInput, setupHeaders())).json().error).toBe("already_setup");
  }
  expect(receiptRow(app)).toEqual({ payload_hash: null, proof_hash: null, outcome: null });
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  expect((await client.post(url, nativeInput, setupHeaders())).json().error).toBe("already_setup");
  expect(count("mobile_first_run")).toBe(1);
});

it("advertises native bootstrap only before the instance is initialized", async () => {
  app = await makeApp();
  const client = new Client(app);
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(true);
  await setupAdmin(app);
  expect((await client.get(url)).json().needsSetup).toBe(false);
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(false);
});

it("does not advertise device bootstrap when accounts exist without a latch", async () => {
  app = await makeApp();
  await setupAdmin(app);
  app.db.$client.exec("DELETE FROM mobile_first_run");
  expect([count("users"), count("mobile_first_run")]).toEqual([1, 0]);

  const client = new Client(app);
  expect((await client.get("/api/mobile/discovery")).json().operations.spaceAdmin.bootstrap).toBe(false);
  const refused = await client.post(url, nativeInput, setupHeaders());
  expect(refused.statusCode, refused.body).toBe(409);
  expect(refused.json().error).toBe("already_setup");
});

it("records the first-run latch when users are inserted without the database trigger", async () => {
  app = await makeApp();
  app.db.$client.exec("DROP TRIGGER mobile_first_run_latch");
  const client = new Client(app);
  expect((await client.post(url, ADMIN)).statusCode).toBe(200);
  expect(count("mobile_first_run")).toBe(1);
});

it("rejects a stale setup key before password hashing", async () => {
  app = await makeApp();
  const hash = vi.spyOn(passwords, "hashPassword");
  const client = new Client(app);
  const headers = { ...setupHeaders(), "idempotency-key": v7At(Date.now() - CODE_MS - 1000) };
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("expired");
  expect(hash).not.toHaveBeenCalled();
});

it("rejects a setup key that expires during password hashing", async () => {
  app = await makeApp();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const hash = vi.spyOn(passwords, "hashPassword").mockImplementationOnce(async () => {
    clock.mockReturnValue(now + CODE_MS);
    return "fixture";
  });
  const client = new Client(app);
  const headers = { ...setupHeaders(), "idempotency-key": v7At(now) };
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("expired");
  expect(hash).toHaveBeenCalledOnce();
  expect(count("users")).toBe(0);
});

it.each(["expiry", "password change"] as const)("rechecks bootstrap %s after verifying a retry password", async (change) => {
  app = await makeApp();
  const instance = app;
  const client = new Client(app);
  const headers = setupHeaders();
  expect((await client.post(url, nativeInput, headers)).statusCode).toBe(200);
  const clock = vi.spyOn(Date, "now");
  vi.spyOn(passwords, "verifyPassword").mockImplementationOnce(async () => {
    if (change === "expiry") clock.mockReturnValue(Date.now() + CODE_MS);
    else instance.db.$client.prepare("UPDATE users SET password_hash = 'changed'").run();
    return true;
  });
  expect((await client.post(url, nativeInput, headers)).json().error).toBe("already_setup");
  if (change === "expiry") expect(receiptRow(instance)?.outcome).toBeNull();
});
