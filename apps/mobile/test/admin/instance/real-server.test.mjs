import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createUser } from "../../../../server/src/users.ts";
import { AdminSession } from "../../../src/admin/session";
import { instanceAdminApi } from "../../../src/admin/instance/api";
import {
  changedSettings,
  observesSettings,
  performInstanceWrite,
  saveInstanceSettings,
  SettingsConflict,
  UncertainWrite,
} from "../../../src/admin/instance/writes";
import { ConnectionClient } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import { accountKey } from "../../../src/connection/types";
import { withStepUp } from "../../../src/security/stepUp";
import { currentSession, startConnectionServers } from "../../connection/real-server.mjs";

const redirect = "https://nibloft.com/ipad/callback";
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (verifier) => createHash("sha256").update(verifier).digest("base64url"),
};
const png = {
  filename: "logo.png",
  contentType: "image/png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
};
const svg = {
  filename: "logo.svg",
  contentType: "image/svg+xml",
  base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><path d="M0 0h1v1H0z"/></svg>').toString("base64"),
};

let fixture;
beforeAll(async () => {
  fixture = await startConnectionServers();
});
afterAll(async () => {
  await fixture?.close();
});

async function json(response, status = 200) {
  const result = await response;
  expect(result.status).toBe(status);
  return JSON.parse(result.body);
}

async function browserIdentity(instance, role) {
  const email = `${role}-${randomBytes(4).toString("hex")}@example.test`;
  const password = randomBytes(16).toString("hex");
  await createUser(instance.app.db, { email, password, role, name: role, locale: "en" });
  const result = await fixture.transport({
    url: instance.issuer + "/api/auth/login",
    method: "POST",
    headers: { origin: instance.issuer, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(result.status).toBe(200);
  const cookie = result.headers["set-cookie"].find((item) => item.startsWith("nibloft_session=")).split(";", 1)[0];
  const browser = (method, path, body) =>
    fixture.transport({
      url: instance.issuer + path,
      method,
      headers: { origin: instance.issuer, cookie, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { cookie, browser };
}

function newClient(transport, assets, writes) {
  const values = new Map();
  let catalog = { profiles: [], accounts: [] };
  const save = (value) => {
    writes.push(JSON.stringify(value));
    return structuredClone(value);
  };
  return new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = save(value);
      },
      read: async (key) => structuredClone(values.get(key) ?? null),
      write: async (key, value) => {
        values.set(key, save(value));
      },
      remove: async (key) => {
        values.delete(key);
      },
      loadRevocations: async () => [],
      saveRevocations: async (value) => {
        save(value);
      },
    },
    transport,
    assetTransport: assets,
    crypto,
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "instance-admin-test" }),
    delay: async () => {},
  });
}

function assetTransport(instance, seen) {
  return async ({ asset, ...wire }) => {
    seen.push([wire.method, new URL(wire.url).pathname]);
    if (asset.kind === "multipart") {
      const file = asset.upload.file;
      const boundary = "nibloft-test-file";
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`;
      const body = Buffer.concat([Buffer.from(head), Buffer.from(file.base64, "base64"), Buffer.from(`\r\n--${boundary}--\r\n`)]);
      return fixture.transport({ ...wire, headers: { ...wire.headers, "content-type": `multipart/form-data; boundary=${boundary}` }, body });
    }
    const url = new URL(wire.url);
    const response = await instance.app.inject({ method: "GET", url: url.pathname + url.search, headers: wire.headers });
    const data = response.statusCode === 200 ? { base64: response.rawPayload.toString("base64"), contentType: response.headers["content-type"] } : undefined;
    return { status: response.statusCode, headers: response.headers, body: data ? "" : response.body, asset: data };
  };
}

async function device(instance, { cookie, transport, writes = [] } = {}) {
  const seen = [];
  const client = newClient(transport ?? fixture.transport, assetTransport(instance, seen), writes);
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: redirect, deviceName: "Instance test iPad" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
  const remote = client.forAccount(identity);
  const open = vi.fn((url) => instance.approveStepUp(url));
  const signal = new AbortController().signal;
  const stepUp = async (actionClass, action, signal) => {
    const { request } = await client.pinAccount(identity);
    return withStepUp(
      {
        actionClass,
        issuer: instance.issuer,
        redirect,
        request,
        crypto,
        elapsed: () => performance.now(),
        withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
      },
      signal,
      (attempt) => action(request, attempt),
    );
  };
  const active = () => client.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === accountKey(identity) && entry.state === "online");
  return {
    api: instanceAdminApi(remote.request),
    remote,
    client,
    identity,
    open,
    signal,
    seen,
    write: (work, owner = signal) => performInstanceWrite(stepUp, active, owner, work),
    send: (action) => performInstanceWrite(stepUp, active, signal, (request, attempt, send) => send(() => action(instanceAdminApi(request), attempt))),
  };
}

it("enforces administrator access, including before the public branding reads", async () => {
  const [instance] = fixture.instances;
  const memberBrowser = await browserIdentity(instance, "member");
  const member = await device(instance, memberBrowser);
  for (const section of ["settings", "mail", "backups", "sso", "plugins", "updates"]) {
    await expect(member.api[section](member.signal)).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(member.api.branding(member.remote, member.signal)).rejects.toMatchObject({ code: "forbidden" });
  expect(member.seen).toEqual([]);
  await expect(member.send((api, signal) => api.stopMail(signal))).rejects.toMatchObject({ code: "forbidden" });
  expect(member.open).not.toHaveBeenCalled();
  expect((await member.remote.request("/api/branding")).status).toBe(200);
});

it("saves only edited settings and checks the baseline again after step-up", async () => {
  const [instance] = fixture.instances;
  const second = await browserIdentity(instance, "admin");
  const admin = await device(instance);
  const base = await admin.api.settings(admin.signal);
  const patch = changedSettings(base, { ...base, appName: "Instance test", pageTypes: { ...base.pageTypes, file: true } });
  expect(patch).toEqual({ appName: "Instance test", pageTypes: { file: true } });
  await expect(admin.api.saveSettings(patch, admin.signal)).rejects.toMatchObject({ details: { actionClass: "administration-settings" } });

  admin.open.mockImplementationOnce(async (url) => {
    await json(second.browser("PUT", "/api/admin/settings", { appName: "Second admin wins" }));
    return instance.approveStepUp(url);
  });
  await expect(admin.write(saveInstanceSettings(base, patch))).rejects.toBeInstanceOf(SettingsConflict);
  expect((await admin.api.settings(admin.signal)).appName).toBe("Second admin wins");
  expect(admin.open).toHaveBeenCalledOnce();

  const fresh = await admin.api.settings(admin.signal);
  await json(second.browser("PUT", "/api/admin/settings", { pageTypes: { notebook: true } }));
  const saved = await admin.write(saveInstanceSettings(fresh, patch));
  expect(saved).toMatchObject({ appName: "Instance test", pageTypes: { file: true, notebook: true } });
  expect(admin.open).toHaveBeenCalledOnce();

  instance.expireStepUp();
  admin.open.mockResolvedValueOnce(null);
  await expect(admin.write(saveInstanceSettings(saved, { appName: "Cancelled draft" }))).rejects.toMatchObject({ code: "cancelled" });
  expect((await admin.api.settings(admin.signal)).appName).toBe("Instance test");
});

it("turns off guests and invalidates their existing browser and device sessions", async () => {
  const [instance] = fixture.instances;
  const guestBrowser = await browserIdentity(instance, "guest");
  const guest = await device(instance, guestBrowser);
  const admin = await device(instance);
  expect((await guest.remote.request(currentSession)).status).toBe(200);
  expect((await guestBrowser.browser("GET", "/api/auth/me")).status).toBe(200);
  const settings = await admin.api.settings(admin.signal);
  await admin.write(saveInstanceSettings(settings, { allowGuests: false }));
  expect((await guestBrowser.browser("GET", "/api/auth/me")).status).toBe(401);
  await expect(guest.remote.request(currentSession)).rejects.toMatchObject({ code: "session_revoked" });

  // Re-enabling guests still requires an already revoked device to sign in again.
  await json(instance.browser("PUT", "/api/admin/settings", { allowGuests: true }));
  await expect(guest.remote.request(currentSession)).rejects.toMatchObject({ code: "needs_sign_in" });
});

it("replaces, reads and removes instance logos through the admitted multipart and binary routes", async () => {
  const [instance] = fixture.instances;
  const admin = await device(instance);
  const replace = (file) => admin.send((api, signal) => api.replaceLogo(admin.remote, file, signal));
  const read = () => admin.api.branding(admin.remote, admin.signal);
  expect(await read()).toMatchObject({ logoUrl: null });
  const first = await replace(png);
  expect(await read()).toMatchObject({ logoUrl: first.logoUrl, image: `data:image/png;base64,${png.base64}` });
  const second = await replace(svg);
  expect(second.logoUrl).not.toBe(first.logoUrl);
  expect(await read()).toMatchObject({ logoUrl: second.logoUrl, svg: true });
  await admin.send((api, signal) => api.removeLogo(signal));
  expect(await read()).toMatchObject({ logoUrl: null });
  expect(admin.open).toHaveBeenCalledOnce();

  const allowed = ["/api/branding/logo", "/api/admin/branding/logo"];
  expect(admin.seen.every(([, path]) => allowed.includes(path))).toBe(true);
});

it("shows redacted mail, backups and SSO, sends a rate-limited test and stops mail and backups", async () => {
  const [, instance] = fixture.instances;
  const sent = vi.spyOn(instance.app.mailer, "send").mockResolvedValue(undefined);
  const logs = [];
  const spies = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
    vi.spyOn(console, method).mockImplementation((...values) => {
      logs.push(values);
    }),
  );
  try {
    const secret = randomBytes(20).toString("hex");
    const writes = [];
    const admin = await device(instance, { writes });
    const { browser } = instance;
    await json(
      browser("PUT", "/api/admin/mail", {
        provider: "smtp",
        from: "Nibloft <fixture@example.test>",
        smtp: { host: "smtp.example.test", port: 587, user: "fixture", security: "starttls", password: secret },
      }),
    );
    await json(
      browser("PUT", "/api/admin/backups/schedule", {
        frequency: "weekly",
        timeZone: "UTC",
        destination: { type: "webdav", url: "https://backup.example.test/folder", username: "fixture", password: secret },
      }),
    );
    await json(
      browser("PUT", "/api/admin/sso", {
        label: "Fixture identity provider",
        issuer: "https://signin.example.test",
        clientId: "fixture",
        clientSecret: secret,
      }),
    );
    const { token } = await json(browser("POST", "/api/admin/sso/scim-token"));
    const mail = await admin.api.mail(admin.signal);
    const backup = await admin.api.backups(admin.signal);
    const sso = await admin.api.sso(admin.signal);
    expect(mail).toMatchObject({ hasSecret: true, smtp: { host: "smtp.example.test", user: "fixture" } });
    expect(backup).toMatchObject({ schedule: { frequency: "weekly", destination: { hasPassword: true } } });
    expect(sso).toMatchObject({ hasSecret: true, scim: { enabled: true } });
    const sinks = JSON.stringify({ mail, backup, sso, writes });
    expect(sinks.includes(secret), "an operator secret reached a device view or credential vault").toBe(false);
    expect(sinks.includes(token), "the SCIM token reached a device view or credential vault").toBe(false);
    const persistentOrLogged = JSON.stringify({ writes, logs });
    for (const value of ["smtp.example.test", "backup.example.test/folder", "Fixture identity provider", secret, token]) {
      expect(persistentOrLogged.includes(value), "administration data reached persistence or a log").toBe(false);
    }

    // Acquire the shared class grant off this endpoint, so all ten requests are tests rather than challenges.
    await admin.send((api, signal) => api.dismissUpdate(null, signal));
    for (let count = 0; count < 10; count++) {
      const to = count === 0 ? "fixture@example.test" : undefined;
      expect(await admin.send((api, signal) => api.testMail(to, signal))).toBe(to ?? "admin1@example.test");
    }
    await expect(admin.send((api, signal) => api.testMail(undefined, signal))).rejects.toMatchObject({ code: "throttled" });
    expect(sent).toHaveBeenCalledTimes(10);
    await admin.send((api, signal) => api.stopMail(signal));
    await admin.send((api, signal) => api.stopBackups(signal));
    expect(await admin.api.mail(admin.signal)).toBeNull();
    expect((await admin.api.backups(admin.signal)).schedule).toBeNull();
  } finally {
    sent.mockRestore();
    for (const spy of spies) spy.mockRestore();
  }
});

it("toggles an installed plugin and checks, dismisses and restores the update warning", async () => {
  const [instance] = fixture.instances;
  const update = instance.app.updates;
  const latest = { version: "9999.1.0", url: "https://example.test/release", publishedAt: null };
  const checking = vi.spyOn(update, "enabled").mockReturnValue(true);
  const release = vi.spyOn(update, "latest").mockReturnValue(null);
  const checkedAt = vi.spyOn(update, "checkedAt").mockReturnValue(null);
  const check = vi.spyOn(update, "check").mockImplementation(async () => {
    release.mockReturnValue(latest);
    checkedAt.mockReturnValue(new Date("2026-04-04T00:00:00.000Z"));
  });
  try {
    const admin = await device(instance);
    const secret = randomBytes(16).toString("hex");
    const { plugins } = await json(instance.browser("GET", "/api/admin/plugins"));
    const plugin = plugins.find(({ settings }) => settings.some(({ type }) => type === "password"));
    const password = plugin.settings.find(({ type }) => type === "password");
    await json(instance.browser("PATCH", `/api/admin/plugins/${plugin.id}`, { values: { [password.key]: secret }, enabled: false }));
    const summary = await admin.api.plugins(admin.signal);
    expect(summary.plugins.find(({ id }) => id === plugin.id).settings).toContainEqual({ key: password.key, label: password.label, masked: true, set: true });
    expect(JSON.stringify(summary).includes(secret)).toBe(false);
    const simple = summary.plugins.find(({ id }) => id === "timer");
    await admin.send((api, signal) => api.togglePlugin(simple.id, !simple.enabled, signal));
    expect((await admin.api.plugins(admin.signal)).plugins.find(({ id }) => id === simple.id).enabled).toBe(!simple.enabled);
    expect((await admin.api.updates(admin.signal)).latest).toBeNull();
    const status = await admin.send((api, signal) => api.checkUpdate(signal));
    expect(status).toMatchObject({ available: true, dismissed: false, latest });
    expect(check).toHaveBeenCalledOnce();
    await admin.send((api, signal) => api.dismissUpdate(latest.version, signal));
    expect((await admin.api.updates(admin.signal)).dismissed).toBe(true);
    await admin.send((api, signal) => api.dismissUpdate(null, signal));
    expect((await admin.api.updates(admin.signal)).dismissed).toBe(false);
  } finally {
    for (const spy of [checking, release, checkedAt, check]) spy.mockRestore();
  }
});

it("reads back the state after a lost write response and fences a switched account", async () => {
  const [instance, other] = fixture.instances;
  let accepted = 0;
  let drop = false;
  const admin = await device(instance, {
    transport: async (request) => {
      const response = await fixture.transport(request);
      if (request.method === "PUT" && request.url.endsWith("/api/admin/settings") && response.status === 200) {
        accepted++;
        if (drop) {
          drop = false;
          throw new ConnectionError("offline", { delivery: "unknown" });
        }
      }
      return response;
    },
  });
  const before = await admin.api.settings(admin.signal);
  const patch = { appName: "Saved despite lost reply" };
  drop = true;
  await expect(admin.write(saveInstanceSettings(before, patch))).rejects.toBeInstanceOf(UncertainWrite);
  const observed = await admin.api.settings(admin.signal);
  expect(observesSettings(observed, patch)).toBe(true);
  expect(accepted).toBe(1);

  const owner = new AbortController();
  const next = await device(other);
  instance.expireStepUp();
  admin.open.mockImplementationOnce(async (url) => {
    const callback = await instance.approveStepUp(url);
    owner.abort();
    return callback;
  });
  await expect(admin.write(saveInstanceSettings(observed, { appName: "Belongs to old account" }), owner.signal)).rejects.toMatchObject({ code: "cancelled" });
  expect(accepted).toBe(1);
  expect((await next.api.settings(next.signal)).appName).not.toEqual(observed.appName);
  expect((await admin.api.settings(admin.signal)).appName).toEqual(observed.appName);
  await admin.client.signOut(admin.identity);
  await expect(admin.api.settings(admin.signal)).rejects.toMatchObject({ code: "signed_out" });
});

it("checks online at logo dispatch and fences asset requests after the pinned authorization ends", async () => {
  const [instance] = fixture.instances;
  const admin = await device(instance);
  const assets = await admin.client.pinAccountAssets(admin.identity);
  let online = true;
  const post = async (path, upload, options) => {
    online = false;
    return assets.postSmallAsset(path, upload, options);
  };
  const session = new AdminSession(admin.identity, admin.remote.request, assets.getSmallAsset, () => online, vi.fn(), undefined, undefined, post);
  await expect(admin.api.replaceLogo(session, png, admin.signal)).rejects.toMatchObject({ code: "offline", details: { delivery: "unsent" } });
  expect(admin.seen).toEqual([]);

  await admin.client.signOut(admin.identity);
  await expect(admin.api.replaceLogo(assets, png, admin.signal)).rejects.toMatchObject({ code: "cancelled" });
  await expect(assets.getSmallAsset("/api/branding/logo?v=abcd", { signal: admin.signal })).rejects.toMatchObject({ code: "cancelled" });
  expect(admin.seen).toEqual([]);
});
