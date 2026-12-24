import { backupScheduleInput, coverSearchSettingsInput, mailSettingsInput, ssoSettingsInput, tIn, updatePluginInput } from "@nibloft/shared";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { users } from "../src/db/schema.js";
import { s256 } from "../src/oauth.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";

const STEP = "/api/mobile/v1/account/step-up";
const operatorClass = "operator-request";
const memberInput = { name: "Other <operator>", email: "other@example.test", password: "example-password", locale: "en" };
const mailSecret = "smtp-fixture-password-165";
const ssoSecret = "oidc-fixture-secret-165";
const pluginSecret = "plugin-fixture-secret-165";
const coverKey = "cover-fixture-key-165";
const smtp = {
  provider: "smtp",
  from: "Recovery <recovery@example.test>",
  smtp: { host: "relay.example.test", port: 587, user: "relay", password: mailSecret },
};
const sso = { issuer: "https://idp.example.test", label: "Example Identity", clientId: "nibloft", clientSecret: ssoSecret };
const mailRoute = "PUT /api/admin/mail";
const backupRun = "POST /api/admin/backups/run";
const backupDownload = "GET /api/admin/backup";

type Proposal = { route: string; targetId?: string; body?: object };
type Case = {
  route: string;
  prepare?: () => Promise<{ targetId?: string; body?: object; effect?: string }>;
  body?: object;
  change?: object;
  effect?: string;
  secret?: string;
  audit?: string;
};

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let logs: string[];
let dataDir: string;

beforeEach(async () => {
  logs = [];
  app = await makeApp(
    (dir) => {
      dataDir = dir;
      const plugin = path.join(dir, "plugins", "operator_fixture");
      mkdirSync(plugin, { recursive: true });
      writeFileSync(
        path.join(plugin, "manifest.json"),
        JSON.stringify({
          id: "operator_fixture",
          name: "Operator Test",
          version: "1.0.0",
          server: "server.js",
          settings: [
            { key: "endpoint", type: "text", label: "Service endpoint" },
            { key: "secret", type: "password", label: "Service password" },
          ],
        }),
      );
      writeFileSync(
        path.join(plugin, "server.js"),
        `
      export function activate(api) {
        if (api.settings.secret) {
          api.log.warn("service rejected " + api.settings.secret);
          throw new Error("failed to configure " + api.settings.secret);
        }
      }`,
      );
    },
    {},
    {
      logger: {
        level: "trace",
        stream: new Writable({
          write(chunk, _encoding, done) {
            logs.push(String(chunk));
            done();
          },
        }),
      },
    },
  );
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  rmSync(dataDir, { recursive: true, force: true });
});

class Browser {
  #cookies = new Map<string, string>();

  constructor(client?: Client) {
    if (client?.cookie) this.#cookies.set("nibloft_session", client.cookie.split("=")[1]!);
  }

  async post(url: string, payload: object, origin = ORIGIN) {
    const cookie = Array.from(this.#cookies, ([name, value]) => `${name}=${value}`).join("; ");
    const response = await app.inject({ method: "POST", url, payload, headers: { cookie, origin } });
    for (const { name, value } of response.cookies) {
      if (value) this.#cookies.set(name, value);
      else this.#cookies.delete(name);
    }
    return response;
  }

  step(flow: string, action: "details" | "confirm-request" | "sign-in" | "approve" | "cancel", origin?: string) {
    return this.post(STEP + "/browser", { flow, action }, origin);
  }
}

function status(response: LightMyRequestResponse, code: number) {
  const detail = response.headers["content-type"] === "application/zip" ? "ZIP attachment" : response.body;
  expect(response.statusCode, detail).toBe(code);
  return response;
}

function mobile(token: TokenPair, method: string, url: string, body?: unknown) {
  return anon.request(method, url, body, bearer(token.access_token));
}

function call(token: TokenPair, proposal: Proposal, suffix = "") {
  const [method, route] = proposal.route.split(" ") as [string, string];
  return mobile(token, method, route.replace(":id", proposal.targetId ?? "") + suffix, proposal.body);
}

function required(response: LightMyRequestResponse) {
  expect(status(response, 403).json()).toMatchObject({ error: "step_up_required", actionClass: operatorClass });
}

function start(token: TokenPair, request?: Proposal, actionClass = operatorClass) {
  return mobile(token, "POST", STEP + "/start", {
    state: "operator-state",
    codeChallenge: s256(VERIFIER),
    codeChallengeMethod: "S256",
    redirectUri: REDIRECT,
    actionClass,
    ...(request && { request }),
  });
}

function exchange(token: TokenPair, code: string, codeVerifier = VERIFIER) {
  return mobile(token, "POST", STEP + "/exchange", { code, codeVerifier, redirectUri: REDIRECT });
}

async function browserCode(token: TokenPair, proposal?: Proposal, browser = new Browser(), actionClass = operatorClass) {
  const begin = status(await start(token, proposal, actionClass), 200).json();
  const url = new URL(begin.authorizationUrl);
  const flow = url.searchParams.get("flow")!;
  let page: LightMyRequestResponse | undefined;
  if (proposal) {
    expect(url.pathname).toBe("/api/auth/mobile-step-up/request");
    page = status(await anon.get(url.pathname + url.search), 200);
    expect(page.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" });
    expect(page.body).toContain("&lt;iPad&gt; of Alice");
    const approved = status(await browser.step(flow, "confirm-request"), 200).json();
    expect(approved.redirectUrl).toBe(`/oauth/mobile-step-up?flow=${flow}`);
    expect(status(await browser.step(flow, "details"), 200).json()).toMatchObject({ effect: begin.effect });
  }
  status(await browser.step(flow, "sign-in"), 200);
  status(await browser.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password }), 200);
  const callback = new URL(status(await browser.step(flow, "approve"), 200).json().redirectUrl);
  expect(callback.searchParams.get("iss")).toBe(ORIGIN);
  expect(callback.searchParams.get("state")).toBe("operator-state");
  return { code: callback.searchParams.get("code")!, expiresAt: begin.expiresAt, flow, effect: begin.effect as string, page };
}

async function approve(token: TokenPair, proposal?: Proposal, actionClass = operatorClass) {
  const approved = await browserCode(token, proposal, undefined, actionClass);
  const grant = status(await exchange(token, approved.code), 200).json();
  expect(grant).toEqual({ actionClass, expiresAt: approved.expiresAt });
  return approved;
}

async function sessionId(token: TokenPair) {
  return status(await mobile(token, "GET", PATH + "/current"), 200).json().session.id as string;
}

const saveSso = async () => {
  status(await admin.put("/api/admin/sso", sso), 200);
  return {};
};
async function seedScim() {
  await saveSso();
  status(await admin.post("/api/admin/sso/scim-token"), 200);
  return {};
}
const scheduleBody = () => ({
  frequency: "daily",
  time: "03:00",
  timeZone: "Europe/Paris",
  keep: 3,
  destination: { type: "folder", path: path.join(dataDir, "operator-backups") },
});
async function saveSchedule() {
  const body = scheduleBody();
  status(await admin.put("/api/admin/backups/schedule", body), 200);
  return { effect: body.destination.path };
}

const routes: Case[] = [
  {
    route: mailRoute,
    body: smtp,
    change: { ...smtp, smtp: { ...smtp.smtp, password: "different-secret" } },
    effect: "relay.example.test",
    secret: mailSecret,
    audit: "settings.changed",
  },
  {
    route: "PUT /api/admin/sso",
    body: sso,
    change: { ...sso, clientSecret: "replaced-secret" },
    effect: sso.issuer,
    secret: ssoSecret,
    audit: "settings.changed",
  },
  { route: "DELETE /api/admin/sso", prepare: saveSso, effect: sso.issuer, audit: "settings.changed" },
  { route: "POST /api/admin/sso/scim-token", prepare: seedScim, body: {}, effect: "replaces any existing token", audit: "sso.scim_token_created" },
  { route: "DELETE /api/admin/sso/scim-token", prepare: seedScim, effect: "Directory synchronization", audit: "sso.scim_token_removed" },
  {
    route: "PUT /api/admin/backups/schedule",
    prepare: async () => ({ body: scheduleBody(), effect: "operator-backups" }),
    change: { keep: 4 },
    audit: "settings.changed",
  },
  { route: backupRun, prepare: saveSchedule, body: {}, audit: "backup.run" },
  { route: backupDownload, effect: "private data and credentials to this device", audit: "export.backup" },
  {
    route: "DELETE /api/admin/users/:id/2fa",
    prepare: async () => {
      const member = await inviteUser(app, admin, memberInput);
      const targetId = await member.id();
      app.db
        .update(users)
        .set({ totpSecret: "fixture-2fa", recoveryCodes: ["fixture-recovery"] })
        .where(eq(users.id, targetId))
        .run();
      return { targetId, effect: memberInput.email };
    },
    audit: "user.two_factor_reset",
  },
  { route: "POST /api/admin/settings/revoke-device-sessions", body: {}, effect: "including this iPad", audit: "settings.device_sessions_revoked" },
  {
    route: "PATCH /api/admin/plugins/:id",
    prepare: async () => ({ targetId: "operator_fixture" }),
    body: { enabled: true, values: { secret: pluginSecret } },
    change: { enabled: true, values: { secret: "other-plugin-secret" } },
    effect: "secret replaced",
    secret: pluginSecret,
    audit: "settings.changed",
  },
  { route: "GET /api/admin/cover-search", effect: "which provider keys are set" },
  {
    route: "PUT /api/admin/cover-search",
    body: { unsplashKey: coverKey },
    change: { unsplashKey: "another-cover-key" },
    effect: "Unsplash key replaced",
    secret: coverKey,
    audit: "settings.changed",
  },
];

it.each(routes)("binds $route to what was shown and executes once", async ({ route, prepare, body, change, effect, secret, audit }) => {
  const fixture = await prepare?.();
  const proposal = { route, body: fixture?.body ?? body, targetId: fixture?.targetId };
  const token = await signInDevice(anon, admin);
  const second = await signInDevice(anon, admin);
  const id = await sessionId(token);
  const replayEndsSession = route === "POST /api/admin/settings/revoke-device-sessions";
  await approve(token, undefined, route.includes("/users/") ? "administration-users" : "administration-settings");
  required(await call(token, proposal));

  const approved = await approve(token, proposal);
  expect(approved.effect).toContain(fixture?.effect ?? effect);
  expect(approved.page?.body).toContain(fixture?.effect ?? effect);
  if (route.endsWith("/2fa")) expect(approved.effect).toContain(`user ID ${proposal.targetId}`);
  required(await call(second, proposal));
  required(await call(token, proposal, "?unapproved=1"));
  const changedBody = route.startsWith("GET ") ? {} : (change ?? (proposal.body === undefined ? {} : { unapproved: true }));
  required(await call(token, { ...proposal, body: changedBody }));
  if (route !== "GET /api/admin/cover-search") required(await call(token, { route: "GET /api/admin/cover-search" }));
  if (proposal.targetId) required(await call(token, { ...proposal, targetId: "another-target" }));

  const before = app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = ?").pluck();
  const beforeCount = audit ? Number(before.get(audit)) : 0;
  const response = status(await call(token, proposal), 200);
  expect(response.headers["cache-control"]).toContain("no-store");
  if (route === backupDownload) {
    expect(response.headers).toMatchObject({ "content-type": "application/zip", "content-disposition": expect.stringContaining(".zip") });
    expect(response.rawPayload.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  }
  if (route === backupRun) {
    expect(response.json().schedule.lastError).toBeNull();
    expect(readdirSync(scheduleBody().destination.path)).toEqual([response.json().schedule.lastName]);
  }
  if (route.endsWith("/2fa")) {
    const target = app.db.select().from(users).where(eq(users.id, proposal.targetId!)).get();
    expect(target).toMatchObject({ totpSecret: null, recoveryCodes: [] });
    expect(response.json().user).not.toHaveProperty("twoFactor");
    expect(response.json().user).not.toHaveProperty("locale");
  }
  if (replayEndsSession) {
    expect(response.json()).toEqual({ revoked: 2 });
    expect(status(await call(second, proposal), 401).json().error).toBe("session_revoked");
  }

  const replay = await call(token, proposal);
  if (replayEndsSession) expect(status(replay, 401).json().error).toBe("session_revoked");
  else required(replay);
  if (audit) {
    expect(Number(before.get(audit))).toBe(beforeCount + 1);
    const row = app.db.$client.prepare("SELECT details FROM audit_events WHERE action = ? ORDER BY id DESC LIMIT 1").pluck().get(audit);
    expect(JSON.parse(String(row))).toMatchObject({ deviceSessionId: id });
  }

  const logAndAudit = logs.join("") + JSON.stringify(app.db.$client.prepare("SELECT * FROM audit_events").all());
  if (secret) {
    expect(response.body + logAndAudit + approved.page?.body + approved.effect).not.toContain(secret);
    if (secret === pluginSecret) expect(logAndAudit).toContain("service rejected [redacted]");
  }
  if (route === "POST /api/admin/sso/scim-token") {
    const { token: issued } = response.json();
    expect(issued).toMatch(/^scim_/);
    expect(response.headers["nibloft-show-once"]).toBe("token");
    expect(logAndAudit + replay.body + approved.page?.body).not.toContain(issued);
    const web = status(await admin.post("/api/admin/sso/scim-token"), 200);
    expect(web.headers["nibloft-show-once"]).toBeUndefined();
  } else {
    const [method, template] = route.split(" ") as [string, string];
    status(await admin.request(method, template.replace(":id", proposal.targetId ?? ""), proposal.body), 200);
  }
});

it("advertises per-family admission without changing the existing discovery contract version", async () => {
  const response = status(await anon.get("/api/mobile/discovery"), 200);
  expect(response.json()).toMatchObject({
    contractVersion: 2,
    minContractVersion: 2,
    operatorAdmission: {
      requestStepUp: 1,
      families: {
        mail: true,
        sso: true,
        scimToken: true,
        backupSchedule: true,
        backupRun: true,
        backupDownload: true,
        backupRestore: false,
        userTwoFactor: true,
        deviceRevocation: true,
        pluginSettings: true,
        coverSearch: true,
      },
    },
  });
});

it("stores only a keyed request digest and an escaped, secret-free confirmation", async () => {
  const token = await signInDevice(anon, admin);
  const body = { ...smtp, from: "<script>alert(1)</script> <sender@example.test>" };
  const begin = status(await start(token, { route: mailRoute, body }), 200).json();
  const url = new URL(begin.authorizationUrl);
  const page = status(await anon.get(url.pathname + url.search), 200);
  expect(page.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(page.body).not.toContain(body.from);
  expect(page.headers["content-security-policy"]).toMatch(/default-src 'none'.*frame-ancestors 'none'/);

  const row = app.db.$client.prepare("SELECT * FROM mobile_step_up_flows").get() as { request_digest: string };
  const serialized = JSON.stringify(row);
  expect(serialized + JSON.stringify(begin) + page.body + logs.join("")).not.toContain(mailSecret);
  // This independent construction sorts nested keys before hashing exactly one request.
  const sortedBody = { from: body.from, provider: body.provider, smtp: { host: smtp.smtp.host, password: mailSecret, port: 587, user: "relay" } };
  const keyed = createHash("sha256")
    .update("nibloft-mobile-operator-request-v1:" + app.config.appSecret)
    .digest();
  const expected = createHmac("sha256", keyed)
    .update(JSON.stringify([mailRoute, null, [sortedBody], null]))
    .digest("hex");
  expect(row.request_digest).toBe(expected);
});

it("requires the effect screen, same-origin confirmation, and fresh proof for the same browser account", async () => {
  const token = await signInDevice(anon, admin);
  const other = await inviteUser(app, admin, memberInput);
  const begin = status(await start(token, { route: mailRoute, body: smtp }), 200).json();
  const flow = new URL(begin.authorizationUrl).searchParams.get("flow")!;
  const browser = new Browser(admin);
  status(await browser.step(flow, "details"), 404);
  status(await browser.step(flow, "sign-in"), 404);
  status(await browser.step(flow, "confirm-request", "https://unrelated.example.test"), 403);
  status(await app.inject({ method: "POST", url: STEP + "/browser", payload: { flow, action: "confirm-request" } }), 404);
  status(await browser.step(flow, "confirm-request"), 200);
  expect(status(await browser.step(flow, "approve"), 403).json().error).toBe("step_up_required");
  status(await browser.step(flow, "sign-in"), 200);
  status(await browser.post("/api/auth/login", { email: memberInput.email, password: memberInput.password }), 200);
  expect(status(await browser.step(flow, "approve"), 403).json().error).toBe("step_up_required");
  const member = await signInDevice(anon, other);
  status(await start(member, { route: mailRoute, body: smtp }), 403);

  const declined = status(await browser.step(flow, "cancel"), 200).json();
  expect(new URL(declined.redirectUrl).searchParams.get("error")).toBe("step_up_declined");
  status(await browser.step(flow, "sign-in"), 404);
});

it("binds the exchange and the grant to the session and account independently", async () => {
  const token = await signInDevice(anon, admin);
  const another = await signInDevice(anon, admin);
  const otherAdmin = await inviteUser(app, admin, memberInput);
  const otherId = await otherAdmin.id();
  status(await admin.patch(`/api/admin/users/${otherId}`, { role: "admin" }), 200);
  const other = await signInDevice(anon, otherAdmin);
  const proposal = { route: mailRoute, body: smtp };
  const { code } = await browserCode(token, proposal);
  status(await exchange(another, code), 400);
  status(await exchange(other, code), 400);
  status(await exchange(token, code, "x".repeat(43)), 400);
  status(await exchange(token, code), 200);
  status(await exchange(token, code), 400);
  required(await call(other, proposal));
  // A grant row carrying the wrong account ID must fail even when the session ID matches.
  const alterGrant = app.db.$client.prepare("UPDATE mobile_step_up_grants SET user_id = ? WHERE action_class = 'operator-request'");
  alterGrant.run(otherId);
  required(await call(token, proposal));
  alterGrant.run(await admin.id());
  status(await call(token, proposal), 200);
});

it.each(["expired", "demoted", "disabled", "ended"] as const)("voids an %s approval", async (event) => {
  const token = await signInDevice(anon, admin);
  const id = await sessionId(token);
  const adminId = await admin.id();
  const proposal = { route: mailRoute, body: smtp };
  await approve(token, proposal);
  const grantCount = () => app.db.$client.prepare("SELECT count(*) FROM mobile_step_up_grants WHERE action_class = 'operator-request'").pluck().get();
  expect(grantCount()).toBe(1);

  if (event === "expired") {
    const expires = Number(
      app.db.$client.prepare("SELECT expires_at FROM mobile_step_up_grants WHERE session_id = ? AND action_class = 'operator-request'").pluck().get(id),
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires);
    try {
      required(await call(token, proposal));
    } finally {
      clock.mockRestore();
    }
  } else if (event === "ended") {
    status(await admin.delete(`${PATH}/${id}`), 204);
    expect(status(await call(token, proposal), 401).json().error).toBe("session_revoked");
    expect(grantCount()).toBe(0);
  } else {
    app.db
      .update(users)
      .set(event === "demoted" ? { role: "member" } : { disabled: true })
      .where(eq(users.id, adminId))
      .run();
    expect(status(await call(token, proposal), event === "demoted" ? 403 : 401).json().error).toBe(event === "demoted" ? "forbidden" : "session_revoked");
    app.db.update(users).set({ disabled: false, role: "admin" }).where(eq(users.id, adminId)).run();
    expect(grantCount()).toBe(0);
    required(await call(token, proposal));
  }
  expect(status(await admin.get("/api/admin/mail"), 200).json().settings).toBeNull();
});

it("requires a fresh approval if the saved backup destination changes", async () => {
  await saveSchedule();
  const token = await signInDevice(anon, admin);
  const proposal = { route: backupRun, body: {} };
  await approve(token, proposal);
  const pathAfter = path.join(dataDir, "different-destination");
  status(await admin.put("/api/admin/backups/schedule", { ...scheduleBody(), destination: { type: "folder", path: pathAfter } }), 200);
  required(await call(token, proposal));
  expect(status(await admin.get("/api/admin/backups/schedule"), 200).json().schedule.lastRunAt).toBeNull();
  const approved = await approve(token, proposal);
  expect(approved.effect).toContain(pathAfter);
  status(await call(token, proposal), 200);
});

it("checks device and administrator access after staging an archive", async () => {
  const token = await signInDevice(anon, admin);
  const id = await admin.id();
  const proposal = { route: backupDownload };
  await approve(token, proposal);
  let entered!: () => void;
  let release!: () => void;
  const staging = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const staged = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(app.collab, "flushPendingStores").mockImplementationOnce(async () => {
    entered();
    await staged;
  });
  const result = call(token, proposal);
  await staging;
  app.db.update(users).set({ role: "member" }).where(eq(users.id, id)).run();
  release();
  expect(status(await result, 403).json().error).toBe("forbidden");
  expect(app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = 'export.backup'").pluck().get()).toBe(0);
});

it("serializes concurrent redemptions of a SCIM rotation approval", async () => {
  await saveSso();
  const token = await signInDevice(anon, admin);
  const proposal = { route: "POST /api/admin/sso/scim-token", body: {} };
  await approve(token, proposal);
  const results = await Promise.all([call(token, proposal), call(token, proposal)]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 403]);
  expect(app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = 'sso.scim_token_created'").pluck().get()).toBe(1);
});

it("invalidates even an unexchanged approval if the administrator loses the role", async () => {
  const token = await signInDevice(anon, admin);
  const id = await admin.id();
  const { code } = await browserCode(token, { route: mailRoute, body: smtp });
  app.db.update(users).set({ role: "member" }).where(eq(users.id, id)).run();
  app.db.update(users).set({ role: "admin" }).where(eq(users.id, id)).run();
  status(await exchange(token, code), 400);
});

it("omits unspent one-request grants and pending flows from backup snapshots", async () => {
  const first = await signInDevice(anon, admin);
  const second = await signInDevice(anon, admin);
  await approve(second, { route: mailRoute, body: smtp });
  status(await start(second, { route: "GET /api/admin/cover-search" }), 200);
  const proposal = { route: backupDownload };
  await approve(first, proposal);
  const response = status(await call(first, proposal), 200);
  const snapshot = await new Promise<Buffer>((resolve, reject) => {
    yauzl.fromBuffer(response.rawPayload, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on("error", reject);
      zip.on("entry", (entry: yauzl.Entry) => {
        expect(entry.fileName).toBe("nibloft.db");
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          void buffer(stream)
            .then(resolve, reject)
            .finally(() => zip.close());
        });
      });
      zip.readEntry();
    });
  });
  const archived = path.join(dataDir, "archived.db");
  writeFileSync(archived, snapshot);
  const restored = new Database(archived, { readonly: true });
  try {
    for (const table of ["mobile_step_up_grants", "mobile_step_up_flows"]) {
      const count = `SELECT count(*) FROM ${table} WHERE action_class = 'operator-request'`;
      expect(restored.prepare(count).pluck().get()).toBe(0);
      expect(app.db.$client.prepare(count).pluck().get()).toBe(1);
    }
  } finally {
    restored.close();
  }
});

it("fails closed if the device export cannot be recorded in the audit log", async () => {
  const token = await signInDevice(anon, admin);
  const proposal = { route: backupDownload };
  await approve(token, proposal);
  app.db.$client.exec(`
    CREATE TRIGGER reject_export_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'export.backup'
    BEGIN SELECT RAISE(ABORT, 'Audit unavailable'); END;
  `);
  const result = status(await call(token, proposal), 500);
  expect(result.headers["content-type"]).toContain("application/json");
  required(await call(token, proposal));
});

it("does not allow a device to reset its own two-factor through the administrator route", async () => {
  const token = await signInDevice(anon, admin);
  const proposal = { route: "DELETE /api/admin/users/:id/2fa", targetId: await admin.id() };
  expect(status(await start(token, proposal), 403).json().error).toBe("forbidden");
  required(await call(token, proposal));
  status(await admin.delete(proposal.route.split(" ")[1]!.replace(":id", proposal.targetId)), 200);
});

async function effectOf(token: TokenPair, proposal: Proposal) {
  return status(await start(token, proposal), 200).json().effect as string;
}

function coversFields(summary: string, shape: Record<string, unknown>, fields: Record<string, string>) {
  expect(Object.keys(fields).sort()).toEqual(Object.keys(shape).sort());
  for (const phrase of Object.values(fields)) expect(summary).toContain(phrase);
}

const webdav = {
  type: "webdav",
  url: "https://dav.example.test/backups/",
  username: "backup-operator",
  password: "backup-fixture-password-303",
};

it("names all mail input fields and describes SMTP and Resend credential changes", async () => {
  const token = await signInDevice(anon, admin);
  status(await admin.put("/api/admin/mail", smtp), 200);
  const kept = { ...smtp, smtp: { ...smtp.smtp, password: undefined } };
  const keepEffect = await effectOf(token, { route: mailRoute, body: kept });
  coversFields(keepEffect, mailSettingsInput.shape.smtp.unwrap().shape, {
    host: "Relay host relay.example.test",
    port: "Port 587",
    security: "Connection security starttls",
    user: "SMTP user relay",
    password: "SMTP password kept (sent to relay.example.test)",
  });
  const replaceEffect = await effectOf(token, { route: mailRoute, body: smtp });
  expect(replaceEffect).toContain("SMTP password replaced");
  expect(replaceEffect).not.toContain(mailSecret);
  const removeEffect = await effectOf(token, { route: mailRoute, body: { ...smtp, smtp: { ...smtp.smtp, user: "" } } });
  expect(removeEffect).toContain("SMTP password removed");

  const resendSecret = "resend-fixture-key-303";
  const resend = { provider: "resend", from: smtp.from, resendKey: resendSecret };
  const switched = await effectOf(token, { route: mailRoute, body: resend });
  expect(switched).toContain("SMTP password removed");
  status(await admin.put("/api/admin/mail", resend), 200);
  const replaceResend = await effectOf(token, { route: mailRoute, body: resend });
  coversFields(keepEffect + replaceResend, mailSettingsInput.shape, {
    provider: "through SMTP",
    from: smtp.from,
    smtp: "Relay host relay.example.test",
    resendKey: "Resend API key replaced",
  });
  expect(replaceResend).not.toContain(resendSecret);
  const keepResend = await effectOf(token, { route: mailRoute, body: { ...resend, resendKey: undefined } });
  expect(keepResend).toContain("Resend API key kept (sent to api.resend.com)");
  expect(await effectOf(token, { route: mailRoute, body: smtp })).toContain("Resend API key removed");
});

it("refuses to propose or save an SMTP change that would carry the saved password over, and applies one with a new password", async () => {
  const token = await signInDevice(anon, admin);
  status(await admin.put("/api/admin/mail", smtp), 200);
  const row = () => app.db.$client.prepare("SELECT config, secret, updated_at FROM mail_settings").get();
  const before = row();
  for (const change of [{ host: "other-relay.example.test" }, { port: 2525 }, { security: "none" }, { user: "other-tenant" }]) {
    const body = { ...smtp, smtp: { ...smtp.smtp, ...change, password: undefined } };
    expect(status(await start(token, { route: mailRoute, body }), 400).json()).toMatchObject({
      error: "invalid_input",
      message: tIn("fr", "mail.passwordAgain"),
    });
    required(await call(token, { route: mailRoute, body }));
  }
  expect(row()).toEqual(before);

  const moved = { route: mailRoute, body: { ...smtp, smtp: { ...smtp.smtp, host: "other-relay.example.test", password: "fresh-fixture-password" } } };
  expect((await approve(token, moved)).effect).toContain(
    "Relay host other-relay.example.test. Port 587. Connection security starttls. SMTP user relay. SMTP password replaced.",
  );
  expect(status(await call(token, moved), 200).json().settings).toMatchObject({ smtp: { host: "other-relay.example.test" }, hasSecret: true });
  // Without sign-in, the relay may change: the password is removed, not sent.
  const open = await effectOf(token, { route: mailRoute, body: { ...smtp, smtp: { host: "open-relay.example.test" } } });
  expect(open).toContain("SMTP password removed.");
});

it("names all SSO input fields, the effective device lifetime and a provider or application change", async () => {
  await saveSso();
  const token = await signInDevice(anon, admin);
  const route = "PUT /api/admin/sso";
  const body = {
    ...sso,
    clientId: "other-application",
    signup: "domains",
    signupRole: "guest",
    domains: ["example.test"],
    deviceSessionHours: 2160,
    sessionHours: 7,
    linkByEmail: false,
    trustProviderEmail: true,
    passwordLogin: false,
  };
  const summary = await effectOf(token, { route, body });
  coversFields(summary, ssoSettingsInput.shape, {
    issuer: sso.issuer,
    label: sso.label,
    clientId: "Client ID other-application",
    clientSecret: "Client secret replaced",
    signup: "Sign-up policy allowed domains",
    signupRole: "Sign-up role guest",
    domains: "Sign-up domains example.test",
    linkByEmail: "Email linking off",
    trustProviderEmail: "Provider email trust on",
    passwordLogin: "Member password sign-in off",
    sessionHours: "Browser session length 7 hours",
    deviceSessionHours: "Device session length 2160 hours",
  });
  expect(summary).toContain("ends existing single sign-on device sessions");
  expect(summary).not.toContain(ssoSecret);
  status(await admin.put("/api/admin/sso", { ...sso, deviceSessionHours: 60 }), 200);
  const keep = await effectOf(token, { route, body: { ...sso, clientSecret: undefined } });
  expect(keep).toContain("Device session length 60 hours");
  expect(keep).toContain(`Client secret kept (sent to the token endpoint for ${sso.issuer})`);
  expect(keep).not.toContain("ends existing single sign-on device sessions");
  const inherit = await effectOf(token, { route, body: { ...sso, deviceSessionHours: null } });
  expect(inherit).toContain("Device session length 12 hours (inherits browser session length)");
  const changedIssuer = await effectOf(token, { route, body: { ...sso, issuer: "https://other-idp.example.test" } });
  expect(changedIssuer).toContain("ends existing single sign-on device sessions");
});

it("names all backup input fields and where a kept WebDAV password is sent", async () => {
  const token = await signInDevice(anon, admin);
  const route = "PUT /api/admin/backups/schedule";
  const body = { ...scheduleBody(), enabled: false, frequency: "weekly", weekday: 4, time: "07:15", destination: webdav };
  const summary = await effectOf(token, { route, body });
  coversFields(summary, backupScheduleInput.shape, {
    enabled: "paused backup schedule",
    frequency: "Frequency weekly",
    weekday: "Weekday Thursday",
    time: "Time 07:15",
    timeZone: "Time zone Europe/Paris",
    destination: webdav.url,
    keep: "Keep 3 copies",
  });
  const [folder, dav] = backupScheduleInput.shape.destination.options;
  coversFields(summary, dav.shape, {
    type: "WebDAV folder",
    url: webdav.url,
    username: "WebDAV username backup-operator",
    password: "WebDAV password replaced",
  });
  expect(summary).not.toContain(webdav.password);
  status(await admin.put("/api/admin/backups/schedule", body), 200);
  // The same folder, written another way.
  const url = "https://dav.example.test:443/backups";
  const keep = await effectOf(token, { route, body: { ...body, destination: { ...webdav, url, password: undefined } } });
  expect(keep).toContain(`WebDAV password kept (sent to ${url})`);
  const run = await effectOf(token, { route: backupRun });
  expect(run).toContain("WebDAV username backup-operator");
  expect(run).toContain(`WebDAV password kept (sent to ${webdav.url})`);
  const folderEffect = await effectOf(token, { route, body: scheduleBody() });
  coversFields(folderEffect, folder.shape, { type: "Server folder", path: scheduleBody().destination.path });
  expect(folderEffect).toContain("WebDAV password removed");
});

it("refuses to propose or save a WebDAV change that would carry the saved password over, and applies one with a new password", async () => {
  const token = await signInDevice(anon, admin);
  const route = "PUT /api/admin/backups/schedule";
  const row = () => app.db.$client.prepare("SELECT * FROM backup_schedules").get();
  const refused = async (destination: object, message: "backup.passwordAgain" | "backup.passwordRequired") => {
    const before = row();
    const body = { ...scheduleBody(), destination };
    expect(status(await start(token, { route, body }), 400).json()).toMatchObject({ error: "password_required", message: tIn("fr", message) });
    required(await call(token, { route, body }));
    // The web's save says the same.
    expect(status(await admin.put("/api/admin/backups/schedule", body), 400).json()).toMatchObject({ error: "password_required", message: tIn("fr", message) });
    expect(row()).toEqual(before);
  };
  await refused({ ...webdav, password: undefined }, "backup.passwordRequired");
  status(await admin.put("/api/admin/backups/schedule", { ...scheduleBody(), destination: webdav }), 200);
  const url = "https://other-dav.example.test/backups/";
  for (const change of [{ url }, { url: "http://dav.example.test/backups/" }, { url: `${webdav.url}other/` }, { username: "other-tenant" }]) {
    await refused({ ...webdav, ...change, password: undefined }, "backup.passwordAgain");
    await refused({ ...webdav, ...change, password: "" }, "backup.passwordAgain");
  }

  const moved = { route, body: { ...scheduleBody(), destination: { ...webdav, url, password: "fresh-fixture-password" } } };
  expect((await approve(token, moved)).effect).toContain(`${url}. WebDAV username backup-operator. WebDAV password replaced.`);
  expect(status(await call(token, moved), 200).json().schedule.destination).toEqual({ type: "webdav", url, username: "backup-operator", hasPassword: true });
});

it("shows plugin setting values and secret operations with a visible truncation count", async () => {
  const token = await signInDevice(anon, admin);
  const route = "PATCH /api/admin/plugins/:id";
  const targetId = "operator_fixture";
  const endpoint = "https://plugin.example.test/service";
  const summary = await effectOf(token, { route, targetId, body: { enabled: true, values: { endpoint, secret: pluginSecret } } });
  coversFields(summary, updatePluginInput.shape, { enabled: "Plugin enabled", values: endpoint });
  expect(summary).toContain("secret replaced");
  expect(summary).not.toContain(pluginSecret);
  const keep = await effectOf(token, { route, targetId, body: { values: { endpoint } } });
  expect(keep).toContain("secret kept");
  const remove = await effectOf(token, { route, targetId, body: { values: { secret: null, endpoint: "😀".repeat(505) } } });
  expect(remove).toContain("secret removed");
  expect(remove).toContain(`${"😀".repeat(500)}” …and 5 more characters`);
});

it("covers every cover setting and shows key changes without revealing credentials", async () => {
  const token = await signInDevice(anon, admin);
  const summary = await effectOf(token, {
    route: "PUT /api/admin/cover-search",
    body: { openverse: false, allowNonCommercial: true, unsplashKey: coverKey, pexelsKey: null },
  });
  coversFields(summary, coverSearchSettingsInput.shape, {
    openverse: "Openverse off",
    allowNonCommercial: "Non-commercial images on",
    unsplashKey: "Unsplash key replaced",
    pexelsKey: "Pexels key removed",
  });
  expect(summary).not.toContain(coverKey);
});

const scheduleFields = { frequency: "daily", time: "03:00", timeZone: "Europe/Paris", keep: 3 };
const savedSettingsCases = [
  {
    route: mailRoute,
    url: "/api/admin/mail",
    table: "mail_settings",
    original: smtp,
    proposal: { ...smtp, smtp: { ...smtp.smtp, password: undefined } },
    changed: { ...smtp, from: "New sender <new@example.test>", smtp: { ...smtp.smtp, password: undefined } },
    rotated: { ...smtp, smtp: { ...smtp.smtp, password: "rotated" } },
  },
  {
    route: "PUT /api/admin/sso",
    url: "/api/admin/sso",
    table: "sso_settings",
    original: sso,
    proposal: { ...sso, clientSecret: undefined },
    changed: { ...sso, label: "Renamed Identity", clientSecret: undefined },
    rotated: { ...sso, clientSecret: "rotated" },
  },
  {
    route: "PUT /api/admin/backups/schedule",
    url: "/api/admin/backups/schedule",
    table: "backup_schedules",
    original: { ...scheduleFields, destination: webdav },
    proposal: { ...scheduleFields, destination: { ...webdav, password: undefined } },
    changed: { ...scheduleFields, time: "01:25", destination: { ...webdav, password: undefined } },
    rotated: { ...scheduleFields, destination: { ...webdav, password: "rotated" } },
  },
];

it.each(savedSettingsCases)(
  "binds $route to both saved configuration and saved credentials",
  async ({ route, url, table, original, proposal, changed, rotated }) => {
    const token = await signInDevice(anon, admin);
    const request = { route, body: proposal };
    status(await admin.put(url, original), 200);
    for (const update of [changed, rotated]) {
      const approval = await approve(token, request);
      expect(approval.effect).toContain("kept (sent to");
      const updatedAt = app.db.$client.prepare(`SELECT updated_at FROM ${table}`).pluck().get();
      status(await admin.put(url, update), 200);
      // Keep the version fixed to check that the configuration and ciphertext independently affect the approval.
      app.db.$client.prepare(`UPDATE ${table} SET updated_at = ?`).run(updatedAt);
      required(await call(token, request));
      status(await admin.put(url, original), 200);
    }
    await approve(token, request);
    // A rewrite with identical configuration and preserved credentials still supersedes the approved version.
    app.db.$client.prepare(`UPDATE ${table} SET updated_at = updated_at + 1`).run();
    required(await call(token, request));
    await approve(token, request);
    status(await call(token, request), 200);
  },
);

it("binds a plugin settings approval to the existing settings it keeps", async () => {
  const token = await signInDevice(anon, admin);
  const targetId = "operator_fixture";
  const request = { route: "PATCH /api/admin/plugins/:id", targetId, body: { values: { secret: pluginSecret } } };
  status(await admin.patch(`/api/admin/plugins/${targetId}`, { values: { endpoint: "https://old.example.test" } }), 200);
  expect((await approve(token, request)).effect).toContain("https://old.example.test");
  status(await admin.patch(`/api/admin/plugins/${targetId}`, { values: { endpoint: "https://new.example.test" } }), 200);
  required(await call(token, request));
});

it.each(["name", "email"] as const)("voids a two-factor reset when the target's %s changes", async (field) => {
  const member = await inviteUser(app, admin, memberInput);
  const targetId = await member.id();
  const token = await signInDevice(anon, admin);
  const proposal = { route: "DELETE /api/admin/users/:id/2fa", targetId };
  expect((await approve(token, proposal)).effect).toContain(`user ID ${targetId}`);
  app.db
    .update(users)
    .set({ [field]: field === "name" ? "New member name" : "new-email@example.test" })
    .where(eq(users.id, targetId))
    .run();
  required(await call(token, proposal));
});

it.each([
  "https://operator:password@example.test/",
  "https://example.test/?",
  "https://example.test/?signature=credential",
  "https://example.test/#secret",
  "ftp://example.test/",
])("rejects a credential-bearing or unsupported issuer and WebDAV URL %j", async (url) => {
  const token = await signInDevice(anon, admin);
  for (const proposal of [
    { route: "PUT /api/admin/sso", body: { ...sso, issuer: url } },
    { route: "PUT /api/admin/backups/schedule", body: { ...scheduleBody(), destination: { ...webdav, url } } },
  ]) {
    const result = status(await start(token, proposal), 400);
    expect(result.body).not.toContain(url);
  }
});

it("strips control and bidirectional format characters from the visible and persisted summary", async () => {
  const token = await signInDevice(anon, admin);
  const body = { ...smtp, from: "A\nB\u0007C\u202ED <sender@example.test>" };
  const approval = await approve(token, { route: mailRoute, body });
  expect(approval.effect).toContain("A�B�C�D");
  expect(approval.effect).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  expect(approval.page?.body).toContain("A�B�C�D");
});

it("logs the code and frames for an operator 500 without logging its multiline message", async () => {
  const token = await signInDevice(anon, admin);
  const proposal = { route: mailRoute, body: smtp };
  await approve(token, proposal);
  const error = Object.assign(new Error(`SMTP request failed\n    at synthetic ${mailSecret}`), { code: "SMTP_FIXTURE_FAILURE" });
  vi.spyOn(app.mailer, "save").mockImplementationOnce(() => {
    throw error;
  });
  const result = status(await call(token, proposal), 500);
  expect(result.body).not.toContain(mailSecret);
  const line = logs.map((entry) => JSON.parse(entry)).find((entry) => entry.msg === "Device administrator request failed.");
  expect(line).toMatchObject({ code: "SMTP_FIXTURE_FAILURE", stack: expect.stringContaining("mobile-operator-admission.test.ts") });
  expect(logs.join("")).not.toContain(mailSecret);
});

it.each(["", "/", "%2F", "/..", "/.%2e"])("keeps flow tokens out of logs on both confirmation paths with suffix %j", async (suffix) => {
  const token = await signInDevice(anon, admin);
  const url = new URL(status(await start(token, { route: backupDownload }), 200).json().authorizationUrl);
  const flow = url.searchParams.get("flow")!;
  logs.length = 0;
  for (const base of [url.pathname, "/oauth/mobile-step-up"]) {
    const response = await anon.get(base + suffix + url.search);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  }
  expect(logs.join("")).not.toContain(flow);
});

it("keeps flow tokens out of logs after normalizing a parent path", async () => {
  const marker = "fixture-failed-flow";
  logs.length = 0;
  for (const base of ["/api/auth/mobile-step-up/request", "/oauth/mobile-step-up"]) {
    const response = await anon.get("/outside/.." + base + "/%2F?flow=" + marker);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  }
  expect(logs.join("")).not.toContain(marker);
});

it("leaves a flow-shaped query out of the log only on the confirmation pages and their parent paths", async () => {
  const shaped = "A".repeat(43);
  const requests = () => logs.filter((entry) => entry.includes("incoming request")).length;
  logs.length = 0;
  for (const parent of ["/oauth", "/api/auth/mobile-step-up", "/api/auth/"]) await anon.get(`${parent}?flow=${shaped}`);
  expect(requests()).toBe(0);
  expect(logs.join("")).not.toContain(shaped);
  for (const other of ["/api/auth/login", "/api/admin/users", "/api/me", "/api/auth/sso/start"]) await anon.get(`${other}?flow=${shaped}`);
  expect(requests()).toBe(4);
});

it("HEAD, method overrides, route aliases and non-JSON writes cannot use an operator approval", async () => {
  const token = await signInDevice(anon, admin);
  const headers = bearer(token.access_token);
  await approve(token, { route: backupDownload });
  expect((await anon.request("HEAD", "/api/admin/backup", undefined, headers)).statusCode).toBe(403);
  expect(app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = 'export.backup'").pluck().get()).toBe(0);
  await approve(token, { route: "GET /api/admin/cover-search" });
  expect((await anon.request("POST", "/api/admin/cover-search", undefined, { ...headers, "x-http-method-override": "GET" })).statusCode).toBe(403);
  const request = { route: mailRoute, body: smtp };
  for (const url of ["/api/admin/mail/", "//api/admin/mail", "/api/admin/MAIL", "/api/admin/./mail", "/api/admin/mail%2F"]) {
    expect([403, 404]).toContain((await mobile(token, "PUT", url, smtp)).statusCode);
  }
  await approve(token, request);
  for (const contentType of ["text/plain", "application/x-www-form-urlencoded"]) {
    const response = await anon.request("PUT", "/api/admin/mail", JSON.stringify(smtp), { ...headers, "content-type": contentType });
    expect(response.statusCode).not.toBe(200);
  }
  expect(app.mailer.get()).toBeNull();
  status(await call(token, request), 200);
});

it("matches equivalent JSON encodings but refuses a differently normalized Unicode value", async () => {
  const token = await signInDevice(anon, admin);
  const from = "Café <recovery@example.test>";
  const body = { ...smtp, from };
  await approve(token, { route: mailRoute, body });
  required(await call(token, { route: mailRoute, body: { ...body, from: from.normalize("NFD") } }));
  const raw = `{ "smtp": ${JSON.stringify(smtp.smtp)}, "from": "ignored", "provider": "smtp", "from": ${JSON.stringify(from)} }`;
  status(await anon.request("PUT", "/api/admin/mail", raw, { ...bearer(token.access_token), "content-type": "application/json" }), 200);
  required(await call(token, { route: mailRoute, body }));
});

it("refuses other operator actions with the same body and preserves the original grant", async () => {
  const token = await signInDevice(anon, admin);
  const proposal = { route: "DELETE /api/admin/sso/scim-token" };
  await approve(token, proposal);
  required(await call(token, { route: "DELETE /api/admin/sso" }));
  required(await call(token, { route: "POST /api/admin/settings/revoke-device-sessions", body: {} }));
  status(await call(token, proposal), 200);
});

it("serializes concurrent uses of a mail grant even when the saved settings stay the same", async () => {
  const token = await signInDevice(anon, admin);
  const request = { route: mailRoute, body: { ...smtp, smtp: { ...smtp.smtp, password: undefined } } };
  status(await admin.put("/api/admin/mail", smtp), 200);
  await approve(token, request);
  const results = await Promise.all([call(token, request), call(token, request), call(token, request)]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 403, 403]);
});

it("ends an issued approval when the administrator changes their password in the browser", async () => {
  const token = await signInDevice(anon, admin);
  const proposal = { route: mailRoute, body: smtp };
  await approve(token, proposal);
  status(await admin.patch("/api/auth/me", { currentPassword: ADMIN.password, newPassword: "another-local-fixture-password" }), 200);
  expect(status(await call(token, proposal), 401).json().error).toBe("session_revoked");
  expect(app.mailer.get()).toBeNull();
});

it("refuses a displayed flow if its callback leaves the allowlist", async () => {
  const token = await signInDevice(anon, admin);
  const url = new URL(status(await start(token, { route: backupDownload }), 200).json().authorizationUrl);
  app.db.$client.prepare("UPDATE mobile_step_up_flows SET redirect_uri = ?").run("https://unrelated.example.test/callback");
  status(await anon.get(url.pathname + url.search), 404);
  expect(logs.join("")).not.toContain(url.searchParams.get("flow")!);
});

it("keeps secrets out of logs and errors when operator JSON is malformed or validation fails", async () => {
  const token = await signInDevice(anon, admin);
  const headers = { ...bearer(token.access_token), "content-type": "application/json" };
  const raw = `{"smtp":{"password":"${mailSecret}"}},,}`;
  for (const [method, url] of [
    ["POST", STEP + "/start"],
    ["PUT", "/api/admin/mail"],
  ]) {
    const result = status(await anon.request(method!, url!, raw, headers), 400);
    expect(result.json().error).toBe("invalid_input");
    expect(result.body).not.toContain(mailSecret);
  }
  const bad = status(await start(token, { route: mailRoute, body: { ...smtp, smtp: { ...smtp.smtp, host: "relay example" } } }), 400);
  expect(bad.body + logs.join("")).not.toContain(mailSecret);
});
