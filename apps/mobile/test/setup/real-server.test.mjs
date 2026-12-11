import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { gateForVault } from "../../src/connection/gate";
import { deviceSetup } from "../../src/setup/bootstrap";
import { uuid7 } from "../../src/sync/outbox";
import { startConnectionServers } from "../connection/real-server.mjs";

let local;
const signal = new AbortController().signal;
const owner = { name: "First Owner", email: "first@example.test", locale: "fr", password: "a setup test password" };

beforeAll(async () => {
  local = await startConnectionServers({ fresh: true });
});
afterAll(async () => {
  await local?.close();
});

function device(transport = local.transport) {
  let catalog = { profiles: [], accounts: [] };
  let saved;
  const secrets = new Map();
  const wire = { requests: [], intercept: undefined, before: undefined, keyTime: undefined };
  const vault = {
    loadCatalog: async () => structuredClone(catalog),
    saveCatalog: async (value) => {
      catalog = structuredClone(value);
    },
    loadRevocations: async () => [],
    saveRevocations: async () => {},
    read: async (key) => structuredClone(secrets.get(key) ?? null),
    write: async (key, value) => {
      secrets.set(key, structuredClone(value));
    },
    remove: async (key) => {
      secrets.delete(key);
    },
  };
  const store = {
    read: async () => structuredClone(saved),
    save: async (attempt) => {
      saved = structuredClone(attempt);
    },
    clear: async () => {
      saved = undefined;
    },
  };
  function launch() {
    const connection = new ConnectionClient({
      vault,
      allowLoopbackHttp: true,
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "bootstrap-test" }),
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      transport: async (request) => {
        if (request.method === "POST" && request.url.endsWith("/api/setup")) {
          wire.requests.push(request);
          const attempt = await store.read();
          expect(attempt.key).toBe(request.headers["idempotency-key"]);
          expect(attempt.proof).toBe(request.headers["x-nibloft-setup-proof"]);
          expect(JSON.stringify({ attempt, catalog, secrets: [...secrets] })).not.toContain(owner.password);
        }
        await wire.before?.(request);
        const response = await transport(request);
        return (await wire.intercept?.(request, response)) ?? response;
      },
    });
    const submit = deviceSetup({
      connection,
      store,
      lock: gateForVault(store),
      newKey: () => uuid7(randomBytes(16), wire.keyTime ?? Date.now()),
      newProof: () => randomBytes(32).toString("base64url"),
      appVersion: "1.2.3",
    });
    return { connection, submit };
  }
  return { launch, store, wire, secrets };
}

it("creates the first administrator over TLS and signs in after recovering the lost reply on relaunch", async () => {
  const instance = local.instances[0];
  const ipad = device();
  let { connection, submit } = ipad.launch();
  let profile = await connection.connectServer(instance.issuer);
  expect(profile.descriptor.operations.spaceAdmin.bootstrap).toBe(true);
  await expect(connection.deviceSetupStatus(profile, signal)).resolves.toBe("native");
  const oldServer = { ...profile, descriptor: { ...profile.descriptor, operations: { ...profile.descriptor.operations, spaceAdmin: undefined } } };
  await expect(connection.deviceSetupStatus(oldServer, signal)).resolves.toBe("browser");
  await expect(submit({ ...profile, issuer: profile.issuer.replace("https:", "http:") }, owner, undefined, signal)).rejects.toMatchObject({
    code: "insecure_url",
  });
  expect(ipad.wire.requests).toHaveLength(0);
  await ipad.store.clear();
  ipad.wire.intercept = (request) => {
    if (request.method === "POST" && request.url.endsWith("/api/setup")) throw new ConnectionError("timeout", { delivery: "unknown" });
  };
  await expect(submit(profile, owner, undefined, signal)).rejects.toMatchObject({ code: "timeout" });
  const pending = await ipad.store.read();
  expect(pending.owner).toEqual({ name: owner.name, email: owner.email, locale: owner.locale });
  expect(ipad.secrets.size).toBe(0);
  ({ connection, submit } = ipad.launch());
  profile = await connection.connectServer(instance.issuer);
  expect(profile.descriptor.operations.spaceAdmin.bootstrap).toBe(false);
  await expect(connection.deviceSetupStatus(profile, signal)).resolves.toBe("signIn");
  ipad.wire.intercept = undefined;
  await expect(submit(profile, owner, undefined, signal)).rejects.toMatchObject({ code: "locked" });
  await expect(submit(profile, { ...owner, password: "a different password" }, pending.key, signal)).rejects.toMatchObject({
    details: { status: 409, serverCode: "idempotency_key_reused" },
  });
  const identity = await submit(profile, owner, pending.key, signal);
  expect(ipad.wire.requests).toHaveLength(3);
  const successfulReplay = ipad.wire.requests.at(-1);
  expect(successfulReplay.headers).toEqual(ipad.wire.requests[0].headers);
  expect(successfulReplay.body).toBe(ipad.wire.requests[0].body);
  expect(await ipad.store.read()).toBeUndefined();
  expect(ipad.secrets.size).toBe(1);
  expect(JSON.stringify([...ipad.secrets])).not.toContain(owner.password);
  expect(JSON.stringify([...ipad.secrets])).not.toContain(pending.proof);
  const api = connection.forAccount(identity);
  const session = await api.request(`${mobileApiPrefix}/sessions/current`);
  expect(session.data).toMatchObject({ user: { id: identity.userId, role: "admin", locale: "fr", emailVerified: true }, session: { platform: "iPadOS" } });
  expect((await api.request("/api/onboarding")).data).toEqual({ tour: true, setup: true, demoPageId: null });
  const db = instance.app.db.$client;
  expect(db.prepare("SELECT count(*) FROM users").pluck().get()).toBe(1);
  expect(db.prepare("SELECT count(*) FROM mobile_device_sessions").pluck().get()).toBe(1);

  const other = device();
  const fresh = other.launch();
  await fresh.connection.connectServer(instance.issuer);
  await expect(fresh.submit(profile, owner, undefined, signal)).rejects.toMatchObject({ details: { serverCode: "already_setup" } });
  expect(other.wire.requests).toHaveLength(0);
  expect(await other.store.read()).toBeUndefined();
});

it("checks instance identity before sending a setup password and allows only one first account when two devices race", async () => {
  const instance = local.instances[1];
  const first = device();
  const second = device();
  const a = first.launch();
  const b = second.launch();
  const [profileA, profileB] = await Promise.all([a.connection.connectServer(instance.issuer), b.connection.connectServer(instance.issuer)]);
  const wrongInstance = { ...profileA, instanceId: "e".repeat(32) };
  await expect(a.submit(wrongInstance, owner, undefined, signal)).rejects.toMatchObject({ code: "server_identity_changed" });
  expect(first.wire.requests).toHaveLength(0);
  await first.store.clear();

  // Release both statuses together so both pass the public needsSetup check.
  let checked = 0;
  let proceed;
  const statuses = new Promise((resolve) => {
    proceed = resolve;
  });
  first.wire.intercept = second.wire.intercept = async (request) => {
    if (request.method === "GET" && request.url.endsWith("/api/setup")) {
      if (++checked === 2) proceed();
      await statuses;
    }
  };
  const results = await Promise.allSettled([
    a.submit(profileA, owner, undefined, signal),
    b.submit(profileB, { ...owner, email: "other@example.test" }, undefined, signal),
  ]);
  const winner = results.find(({ status }) => status === "fulfilled");
  const loser = results.find(({ status }) => status === "rejected");
  expect(winner?.value).toMatchObject({ issuer: instance.issuer, instanceId: profileA.instanceId });
  expect(loser?.reason).toMatchObject({ details: { status: 409, serverCode: "already_setup" } });
  expect([first.wire.requests.length, second.wire.requests.length]).toEqual([1, 1]);
  expect(instance.app.db.$client.prepare("SELECT count(*) FROM users").pluck().get()).toBe(1);
});

it("clears an expired attempt that never reached the server and allows fresh setup", async () => {
  const fresh = await startConnectionServers({ fresh: true });
  try {
    const instance = fresh.instances[0];
    const ipad = device(fresh.transport);
    const client = ipad.launch();
    const profile = await client.connection.connectServer(instance.issuer);
    ipad.wire.keyTime = Date.now() - 6 * 60_000;
    ipad.wire.before = (request) => {
      if (request.method === "POST" && request.url.endsWith("/api/setup")) throw new ConnectionError("timeout", { delivery: "unsent" });
    };
    await expect(client.submit(profile, owner, undefined, signal)).rejects.toMatchObject({ code: "timeout" });
    const pending = await ipad.store.read();
    ipad.wire.before = undefined;
    await expect(client.submit(profile, owner, pending.key, signal)).rejects.toMatchObject({ details: { status: 409, serverCode: "expired" } });
    expect(await ipad.store.read()).toBeUndefined();
    await expect(client.connection.deviceSetupStatus(profile, signal)).resolves.toBe("native");
    ipad.wire.keyTime = undefined;
    await expect(client.submit(profile, owner, undefined, signal)).resolves.toMatchObject({ issuer: instance.issuer });
    expect(ipad.wire.requests.at(-1).headers["idempotency-key"]).not.toBe(pending.key);
  } finally {
    await fresh.close();
  }
});

it("revokes the device session from setup when account verification returns an identity mismatch", async () => {
  const fresh = await startConnectionServers({ fresh: true });
  try {
    const instance = fresh.instances[0];
    const ipad = device(fresh.transport);
    const client = ipad.launch();
    const profile = await client.connection.connectServer(instance.issuer);
    let credential;
    ipad.wire.intercept = (request, response) => {
      if (!request.url.endsWith(mobileApiPrefix + "/sessions/current")) return;
      credential = request.headers.authorization;
      const body = JSON.parse(response.body);
      return { ...response, body: JSON.stringify({ ...body, user: { ...body.user, id: "another-user" } }) };
    };
    await expect(client.submit(profile, owner, undefined, signal)).rejects.toMatchObject({ code: "identity_mismatch" });
    expect(ipad.secrets.size).toBe(0);
    const retired = await fresh.transport({
      url: instance.issuer + mobileApiPrefix + "/sessions/current",
      method: "GET",
      headers: { authorization: credential },
    });
    expect(retired.status).toBe(401);
    expect(JSON.parse(retired.body).error).toBe("session_revoked");
    const pending = await ipad.store.read();
    await expect(client.submit(profile, owner, pending.key, signal)).rejects.toMatchObject({ details: { serverCode: "already_setup" } });
    expect(await ipad.store.read()).toBeUndefined();
  } finally {
    await fresh.close();
  }
});

it("preserves the issued session after a verification timeout so the original proof can recover it", async () => {
  const fresh = await startConnectionServers({ fresh: true });
  try {
    const instance = fresh.instances[0];
    const ipad = device(fresh.transport);
    const client = ipad.launch();
    const profile = await client.connection.connectServer(instance.issuer);
    ipad.wire.intercept = (request) => {
      if (request.url.endsWith(mobileApiPrefix + "/sessions/current")) throw new ConnectionError("timeout", { delivery: "unknown" });
    };
    await expect(client.submit(profile, owner, undefined, signal)).rejects.toMatchObject({ code: "timeout" });
    const pending = await ipad.store.read();
    expect(pending).toBeDefined();
    expect(ipad.secrets.size).toBe(0);
    ipad.wire.intercept = undefined;
    await expect(client.submit(profile, owner, pending.key, signal)).resolves.toMatchObject({ issuer: instance.issuer });
    expect(ipad.wire.requests).toHaveLength(2);
    expect(ipad.wire.requests[1].headers["idempotency-key"]).toBe(ipad.wire.requests[0].headers["idempotency-key"]);
    expect(await ipad.store.read()).toBeUndefined();
  } finally {
    await fresh.close();
  }
});
