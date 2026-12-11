import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  backupRunEffect,
  backupScheduleEffect,
  coverEffect,
  mailEffect,
  pluginEffect,
  ssoEffect,
} from "../../../../server/src/mobile/parity/account-admin/operator-summary.ts";
import { operatorRoutes as serverRoutes } from "../../../../server/src/mobile/parity/account-admin/operator.ts";
import { ADMIN, inviteUser, makeApp, setupAdmin } from "../../../../server/test/helpers.ts";
import { ORIGIN, PATH, REDIRECT } from "../../../../server/test/mobile-session-helpers.ts";
import { executeOperator, operatorRequest, operatorRoutes } from "../../../src/admin/instance/operator";
import { instanceAdminApi, observeSso } from "../../../src/admin/instance/api";
import { UncertainWrite } from "../../../src/admin/instance/writes";
import { ConnectionClient } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import { accountKey } from "../../../src/connection/types";
import { backupScheduleInput, coverSearchSettingsInput, mailSettingsInput, ssoSettingsInput, updatePluginInput } from "../../../src/reuse/operator";

const STEP = "/api/mobile/v1/account/step-up";
const member = { name: "Test Member", email: "member@example.test", password: "example-member-password" };
const mailSecret = "fixture-mail-operator-154";
const oidcSecret = "fixture-oidc-operator-224";
const backupSecret = "fixture-backup-operator-398";
const pluginSecret = "fixture-plugin-operator-419";
const coverKey = "fixture-cover-operator-578";
const smtp = {
  provider: "smtp",
  from: "Recovery <recovery@example.test>",
  smtp: { host: "relay.example.test", port: 587, user: "relay", password: mailSecret },
};
const sso = {
  issuer: "https://idp.example.test",
  label: "Example Identity",
  clientId: "nibloft",
  clientSecret: oidcSecret,
  signup: "domains",
  signupRole: "guest",
  domains: ["example.test"],
  linkByEmail: false,
  trustProviderEmail: true,
  passwordLogin: false,
  sessionHours: 9,
  deviceSessionHours: 25,
};
const pluginId = "operator_fixture";
const pluginPatch = { values: { endpoint: "https://service.example.test", secret: pluginSecret } };
const coverPatch = { openverse: false, allowNonCommercial: true, unsplashKey: coverKey, pexelsKey: null };
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
};
let app, admin, dataDir, logs;
const signal = () => new AbortController().signal;
const schedule = () => ({
  frequency: "weekly",
  weekday: 5,
  time: "03:24",
  timeZone: "Europe/Paris",
  keep: 3,
  destination: { type: "folder", path: join(dataDir, "backups") },
});
const webdav = () => ({ ...schedule(), destination: { type: "webdav", url: "https://backup.example.test/folder", username: "test", password: backupSecret } });

beforeEach(async () => {
  logs = [];
  app = await makeApp(
    (directory) => {
      dataDir = directory;
      const plugin = join(directory, "plugins", pluginId);
      mkdirSync(plugin, { recursive: true });
      writeFileSync(
        join(plugin, "manifest.json"),
        JSON.stringify({
          id: pluginId,
          name: "Operator Test",
          version: "1.0.0",
          server: "server.js",
          settings: [
            { key: "endpoint", type: "text", label: "Endpoint" },
            { key: "secret", type: "password", label: "Secret" },
          ],
        }),
      );
      writeFileSync(join(plugin, "server.js"), "export function activate() {}");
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
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function ok(response) {
  const result = await response;
  expect(result.statusCode).toBe(200);
  return result.json();
}

function browser() {
  const cookies = new Map();
  return async (url, payload) => {
    const response = await app.inject({
      method: "POST",
      url,
      payload,
      headers: { origin: ORIGIN, cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; ") },
    });
    for (const { name, value } of response.cookies) {
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
}

async function device({ afterWire, beforeExecution, networkFailure, browserAccount = ADMIN, decline = false, onApproved, signedInBrowser = admin } = {}) {
  const wire = [];
  const writes = [];
  const vaultValues = new Map();
  let catalog = { profiles: [], accounts: [] };
  let archive;
  const wireRequest = async (call) => {
    wire.push(call);
    const target = new URL(call.url);
    const execution =
      Object.hasOwn(operatorRoutes, `${call.method} ${target.pathname}`) ||
      (call.method === "DELETE" && /\/users\/[\w-]+\/2fa$/.test(target.pathname)) ||
      (call.method === "PATCH" && target.pathname.startsWith("/api/admin/plugins/"));
    if (execution) await beforeExecution?.();
    const response = await app.inject({ method: call.method, url: target.pathname + target.search, headers: call.headers, payload: call.body });
    if (execution) await networkFailure?.(response);
    await afterWire?.(call, response);
    return response;
  };
  const wireResponse = (response) => ({ status: response.statusCode, headers: response.headers, body: response.body });
  const client = new ConnectionClient({
    allowLoopbackHttp: true,
    crypto,
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "operator-test" }),
    delay: async () => {},
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
        writes.push(JSON.stringify(value));
      },
      read: async (key) => vaultValues.get(key) ?? null,
      write: async (key, value) => {
        vaultValues.set(key, value);
        writes.push(JSON.stringify(value));
      },
      remove: async (key) => {
        vaultValues.delete(key);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
    },
    transport: async (call) => wireResponse(await wireRequest(call)),
    assetTransport: async (call) => {
      expect(call.asset.kind).toBe("backup");
      const response = await wireRequest(call);
      if (response.statusCode !== 200) return wireResponse(response);
      expect(response.headers["cache-control"]).toContain("no-store");
      expect(response.headers["content-type"]).toBe("application/zip");
      archive = response.rawPayload;
      return { ...wireResponse(response), body: "" };
    },
  });
  const profile = await client.connectServer(ORIGIN);
  const started = await client.beginAuthorization(profile, { redirectUri: REDIRECT, deviceName: "Operator iPad" });
  const params = new URL(started.authorizeUrl).searchParams;
  const details = Object.fromEntries(
    Object.entries({
      clientId: "client_id",
      redirectUri: "redirect_uri",
      responseType: "response_type",
      codeChallengeMethod: "code_challenge_method",
      codeChallenge: "code_challenge",
      state: "state",
      deviceName: "device_name",
      platform: "platform",
      appVersion: "app_version",
    }).flatMap(([key, param]) => (params.has(param) ? [[key, params.get(param)]] : [])),
  );
  const { redirectUrl } = await ok(signedInBrowser.post(PATH + "/authorize", { ...details, decision: "allow" }, { origin: ORIGIN }));
  const identity = await client.completeAuthorization(started.handle, redirectUrl);
  const pinned = await client.pinAccount(identity);
  const backup = await client.pinBackupDownload(identity);
  const browserEffects = [];
  const open = vi.fn(async (address) => {
    const url = new URL(address);
    expect(url.pathname).toBe("/api/auth/mobile-step-up/request");
    expect((await app.inject({ method: "GET", url: url.pathname + url.search })).statusCode).toBe(200);
    const flow = url.searchParams.get("flow");
    const post = browser();
    const step = (action) => post(STEP + "/browser", { flow, action });
    if (decline) return (await ok(step("cancel"))).redirectUrl;
    await ok(step("confirm-request"));
    browserEffects.push((await ok(step("details"))).effect);
    await ok(step("sign-in"));
    await ok(post("/api/auth/login", { email: browserAccount.email, password: browserAccount.password }));
    const response = await step("approve");
    if (browserAccount !== ADMIN) {
      expect(response.statusCode).toBe(403);
      return null;
    }
    expect(response.statusCode).toBe(200);
    await onApproved?.();
    return response.json().redirectUrl;
  });
  const environment = {
    online: () => true,
    admission: profile.descriptor.operatorAdmission,
    issuer: ORIGIN,
    redirect: REDIRECT,
    request: pinned.request,
    crypto,
    allowLoopbackHttp: true,
    elapsed: () => performance.now(),
    withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
    backup: async (signal, beforeSend) => {
      const result = await backup(crypto.randomToken(), signal, beforeSend);
      expect(result.status).toBe(200);
      return true;
    },
  };
  return {
    api: instanceAdminApi(pinned.request),
    environment,
    client,
    identity,
    wire,
    writes,
    browserEffects,
    open,
    archive: () => archive,
  };
}

async function expectedEffect(route, input, targetId) {
  switch (route) {
    case "PUT /api/admin/mail":
      return mailEffect(mailSettingsInput.parse(input), app.mailer.get());
    case "PUT /api/admin/sso":
      return ssoEffect(ssoSettingsInput.parse(input), app.sso.get());
    case "DELETE /api/admin/sso":
      return `Disconnect the sign-in provider ${sso.issuer} and remove its provisioning token. This can end sessions.`;
    case "POST /api/admin/sso/scim-token":
      return "Create an instance-wide provisioning token that can manage user and group records. This replaces any existing token.";
    case "DELETE /api/admin/sso/scim-token":
      return "Revoke the instance-wide provisioning token. Directory synchronization using that token will stop.";
    case "PUT /api/admin/backups/schedule":
      return backupScheduleEffect(backupScheduleInput.parse(input), app.backups.get());
    case "POST /api/admin/backups/run":
      return backupRunEffect(app.backups.get());
    case "GET /api/admin/backup":
      return "Download a server backup containing private data and credentials to this device.";
    case "DELETE /api/admin/users/:id/2fa":
      return `Remove two-factor authentication and recovery codes from ${member.name} <${member.email}> (user ID ${targetId}). Their password can then sign them in on its own.`;
    case "POST /api/admin/settings/revoke-device-sessions":
      return "Sign out all iPad devices across the instance, including this iPad, and cancel outstanding device sign-in approvals.";
    case "PATCH /api/admin/plugins/:id":
      return pluginEffect(
        app.plugins.adminList().find(({ id }) => id === targetId),
        updatePluginInput.parse(input),
      );
    case "GET /api/admin/cover-search":
      return "View the instance's cover library settings and which provider keys are set.";
    case "PUT /api/admin/cover-search":
      return coverEffect(coverSearchSettingsInput.parse(input));
    default:
      throw new Error("Missing operator effect test");
  }
}

async function prepare(route) {
  if (route === "PUT /api/admin/mail") return { body: smtp };
  if (route === "PUT /api/admin/sso") return { body: sso };
  if (route === "PUT /api/admin/backups/schedule") return { body: webdav() };
  if (route === "PUT /api/admin/cover-search") return { body: coverPatch };
  if (route === "PATCH /api/admin/plugins/:id") return { body: pluginPatch, target: pluginId };
  if (route === "POST /api/admin/backups/run") await ok(admin.put("/api/admin/backups/schedule", schedule()));
  if (route.includes("/sso")) {
    await ok(admin.put("/api/admin/sso", { ...sso, passwordLogin: true }));
    await ok(admin.post("/api/admin/sso/scim-token"));
  }
  if (route.endsWith("/2fa")) {
    const target = await (await inviteUser(app, admin, member)).id();
    app.db.$client.prepare("UPDATE users SET totp_secret = ?, recovery_codes = ? WHERE id = ?").run("fixture-2fa", '["fixture-code"]', target);
    return { target };
  }
  return {};
}

async function readBack(route, d, result, target) {
  switch (route) {
    case "PUT /api/admin/mail":
      expect(await d.api.mail(signal())).toMatchObject({ provider: "smtp", from: smtp.from, hasSecret: true });
      break;
    case "PUT /api/admin/sso": {
      const current = await d.api.sso(signal());
      expect(current).toMatchObject({ clientId: sso.clientId, issuer: sso.issuer + "/", deviceSessionHours: 25, hasSecret: true });
      const { clientSecret: _secret, ...expected } = sso;
      expect(observeSso(expected, false)(current)).toBe(true);
      expect(observeSso(expected, true)(current)).toBeUndefined();
      expect(observeSso({ ...expected, clientId: "another-client" }, false)(current)).toBe(false);
      break;
    }
    case "DELETE /api/admin/sso":
      expect(await d.api.sso(signal())).toBeNull();
      break;
    case "POST /api/admin/sso/scim-token":
      expect(result.token).toMatch(/^scim_/);
      expect((await d.api.sso(signal())).scim.enabled).toBe(true);
      break;
    case "DELETE /api/admin/sso/scim-token":
      expect((await d.api.sso(signal())).scim.enabled).toBe(false);
      break;
    case "PUT /api/admin/backups/schedule": {
      const current = (await d.api.backups(signal())).schedule;
      expect(current).toMatchObject({
        keep: 3,
        destination: { type: "webdav", url: "https://backup.example.test/folder", username: "test", hasPassword: true },
      });
      expect(current.destination).not.toHaveProperty("password");
      break;
    }
    case "POST /api/admin/backups/run":
      expect((await d.api.backups(signal())).schedule).toMatchObject({ lastName: expect.stringMatching(/\.zip$/), failed: false });
      break;
    case "GET /api/admin/backup":
      expect(d.archive().subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      expect(result).toBe(true);
      break;
    case "DELETE /api/admin/users/:id/2fa":
      expect(app.db.$client.prepare("SELECT totp_secret, recovery_codes FROM users WHERE id = ?").get(target)).toEqual({
        totp_secret: null,
        recovery_codes: "[]",
      });
      break;
    case "POST /api/admin/settings/revoke-device-sessions":
      await expect(d.api.settings(signal())).rejects.toMatchObject({ code: "session_revoked" });
      break;
    case "PATCH /api/admin/plugins/:id":
      expect((await d.api.plugins(signal())).plugins.find(({ id }) => id === pluginId).settings).toEqual([
        expect.objectContaining({ key: "endpoint", value: pluginPatch.values.endpoint }),
        { key: "secret", label: "Secret", masked: true, set: true },
      ]);
      break;
    case "GET /api/admin/cover-search":
      expect(result).toEqual(await ok(admin.get("/api/admin/cover-search")));
      break;
    case "PUT /api/admin/cover-search":
      expect(await ok(admin.get("/api/admin/cover-search"))).toEqual({
        settings: { openverse: false, allowNonCommercial: true, unsplash: true, pexels: false },
      });
      break;
    default:
      throw new Error("Missing operator read-back test");
  }
}

it("keeps the device registry aligned with every server operator route", () => {
  expect(Object.keys(operatorRoutes).sort()).toEqual([...serverRoutes].sort());
});

it.each(Object.keys(operatorRoutes))("shows the complete server effect and sends %s exactly once", async (route) => {
  const { body, target } = await prepare(route);
  const operator = await device();
  const plan = operatorRequest(route, body, target);
  expect(operator.environment.admission?.requestStepUp).toBe(1);
  const expected = await expectedEffect(route, body, target);
  const review = vi.fn(async () => true);
  const result = await executeOperator(operator.environment, plan, review, signal());
  expect(review).toHaveBeenCalledOnce();
  expect(review.mock.calls[0][0]).toBe(expected);
  expect(operator.browserEffects).toEqual([expected]);
  await readBack(route, operator, result, target);
  const execution = operator.wire.filter(({ url, method }) => new URL(url).pathname === plan.path && method === plan.method);
  expect(execution).toHaveLength(1);
  expect(execution[0].body).toBe(body === undefined ? undefined : JSON.stringify(body));
  const approval = operator.wire.find(({ url }) => url.endsWith(STEP + "/start"));
  if (execution[0].body !== undefined) expect(approval.body).toContain(`"body":${execution[0].body}}`);
  for (const value of [mailSecret, oidcSecret, backupSecret, pluginSecret, coverKey, ...(result?.token ? [result.token] : [])]) {
    expect(
      (JSON.stringify(operator.writes) + logs.join("") + review.mock.calls[0][0]).includes(value),
      "operator secret reached the effect, log or device vault",
    ).toBe(false);
  }
  await expect(executeOperator(operator.environment, plan, review, signal())).rejects.toMatchObject({ code: "approval_used" });
});

it("does not execute after declining either review, including the browser", async () => {
  const operator = await device({ decline: true });
  const route = "PUT /api/admin/mail";
  await expect(executeOperator(operator.environment, operatorRequest(route, smtp), async () => false, signal())).rejects.toMatchObject({
    code: "approval_declined",
  });
  expect(operator.open).not.toHaveBeenCalled();
  await expect(executeOperator(operator.environment, operatorRequest(route, smtp), async () => true, signal())).rejects.toMatchObject({
    code: "approval_declined",
  });
  expect(operator.wire.some(({ url }) => url.endsWith("/api/admin/mail"))).toBe(false);
  expect(await operator.api.mail(signal())).toBeNull();
});

it("rejects a wrong browser account and closes a flow for a device that loses its administrator role", async () => {
  await inviteUser(app, admin, member);
  const operator = await device({ browserAccount: member });
  await expect(executeOperator(operator.environment, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal())).rejects.toMatchObject({
    code: "cancelled",
  });
  expect(operator.wire.some(({ url, method }) => url.endsWith("/api/admin/mail") && method === "PUT")).toBe(false);

  const adminId = await admin.id();
  const demoted = await device({ onApproved: () => app.db.$client.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(adminId) });
  await expect(executeOperator(demoted.environment, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal())).rejects.toBeInstanceOf(
    ConnectionError,
  );
  expect(demoted.wire.some(({ url, method }) => url.endsWith("/api/admin/mail") && method === "PUT")).toBe(false);
  expect(app.mailer.get()).toBeNull();
});

it("does not dispatch once the five-minute monotonic deadline passes", async () => {
  let elapsed = 0;
  const operator = await device({
    onApproved: () => {
      elapsed = 300_001;
    },
  });
  await expect(
    executeOperator({ ...operator.environment, elapsed: () => elapsed }, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal()),
  ).rejects.toMatchObject({ code: "timeout" });
  expect(operator.wire.some(({ url }) => url.endsWith("/api/admin/mail"))).toBe(false);
});

it("rejects changed saved state after approval and does not ask for a new grant", async () => {
  const operator = await device({ onApproved: () => ok(admin.put("/api/admin/mail", { ...smtp, from: "Concurrent <other@example.test>" })) });
  const review = vi.fn(async () => true);
  await expect(executeOperator(operator.environment, operatorRequest("PUT /api/admin/mail", smtp), review, signal())).rejects.toMatchObject({
    code: "approval_invalid",
  });
  expect(review).toHaveBeenCalledOnce();
  expect((await operator.api.mail(signal())).from).toBe("Concurrent <other@example.test>");
});

const executionsOf = (d, plan) => d.wire.filter(({ url, method }) => new URL(url).pathname === plan.path && method === plan.method);
const lost = () => {
  throw new ConnectionError("offline", { delivery: "unknown" });
};

it.each(Object.keys(operatorRoutes))("lost reply on %s: one dispatch, no resend, and the exact bytes cannot be replayed", async (route) => {
  const { body, target } = await prepare(route);
  const d = await device({ networkFailure: lost });
  const plan = operatorRequest(route, body, target);
  await expect(executeOperator(d.environment, plan, async () => true, signal())).rejects.toBeInstanceOf(UncertainWrite);
  const executions = executionsOf(d, plan);
  expect(executions).toHaveLength(1);
  if (!["POST /api/admin/sso/scim-token", "GET /api/admin/backup", "GET /api/admin/cover-search"].includes(route)) await readBack(route, d, undefined, target);
  const [call] = executions;
  const url = new URL(call.url);
  const replay = await app.inject({ method: call.method, url: url.pathname + url.search, headers: call.headers, payload: call.body });
  if (route === "POST /api/admin/settings/revoke-device-sessions") expect(replay.statusCode).toBe(401);
  else {
    expect(replay.statusCode).toBe(403);
    expect(replay.body).toContain("step_up_required");
  }
});

it("a lost reply on /exchange dispatches nothing; a fresh approval then executes once", async () => {
  let dropped = false;
  const d = await device({
    afterWire: (call) => {
      if (!dropped && call.url.endsWith(STEP + "/exchange")) {
        dropped = true;
        lost();
      }
    },
  });
  const outcome = await executeOperator(d.environment, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal()).catch((error) => error);
  expect(outcome).toBeInstanceOf(ConnectionError);
  expect(outcome).not.toBeInstanceOf(UncertainWrite);
  expect(d.wire.some(({ url, method }) => url.endsWith("/api/admin/mail") && method === "PUT")).toBe(false);
  expect(app.mailer.get()).toBeNull();
  await executeOperator(d.environment, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal());
  expect(d.wire.filter(({ url, method }) => url.endsWith("/api/admin/mail") && method === "PUT")).toHaveLength(1);
});

it("an access-token refresh between approval and dispatch keeps the approval valid and dispatches once", async () => {
  let d;
  d = await device({
    onApproved: () => {
      const key = accountKey(d.identity);
      const expiry = d.client.accessExpiry.get(key);
      expect(expiry).toBeDefined();
      d.client.accessExpiry.set(key, { ...expiry, elapsed: 0 });
    },
  });
  await executeOperator(d.environment, operatorRequest("PUT /api/admin/mail", smtp), async () => true, signal());
  expect(d.wire.filter(({ body }) => body && new URLSearchParams(body).get("grant_type") === "refresh_token")).toHaveLength(1);
  expect(d.wire.filter(({ url, method }) => url.endsWith("/api/admin/mail") && method === "PUT")).toHaveLength(1);
  expect((await d.api.mail(signal())).from).toBe(smtp.from);
});

it("an approval obtained for one SCIM action cannot be spent by the other SCIM route", async () => {
  await prepare("DELETE /api/admin/sso/scim-token");
  const d = await device();
  // Approve "create token", then dispatch "revoke token" with that approval by swapping the route after review.
  const approved = operatorRequest("POST /api/admin/sso/scim-token");
  const other = operatorRequest("DELETE /api/admin/sso/scim-token");
  const spliced = {
    ...approved,
    path: other.path,
    method: other.method,
    route: other.route,
    proposalJson: approved.proposalJson,
    consume: approved.consume,
    clear: approved.clear,
  };
  await expect(executeOperator(d.environment, spliced, async () => true, signal())).rejects.toMatchObject({ code: "approval_invalid" });
  expect((await d.api.sso(signal())).scim.enabled).toBe(true);
});
