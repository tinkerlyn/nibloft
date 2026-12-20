import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { currentStep, totpCode } from "../../../server/src/auth/totp.ts";
import { connectionsApi } from "../../src/connections/api";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { accountKey } from "../../src/connection/types";
import { securityApi } from "../../src/security/api";
import { withStepUp } from "../../src/security/stepUp";
import { currentSession, startConnectionServers } from "../connection/real-server.mjs";

const redirect = "https://nibloft.com/ipad/callback";
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (verifier) => createHash("sha256").update(verifier).digest("base64url"),
};
const sessionList = `${mobileApiPrefix}/sessions`;
const stepExchange = `${mobileApiPrefix}/account/step-up/exchange`;

function newClient(transport, writes) {
  const values = new Map();
  let catalog = { profiles: [], accounts: [] };
  const save = (value) => {
    writes.push(JSON.stringify(value));
    return structuredClone(value);
  };
  const client = new ConnectionClient({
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
    crypto,
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "security-test" }),
  });
  return { client, values };
}

async function device(transport, instance, writes, deviceName) {
  const { client, values } = newClient(transport, writes);
  const profile = await client.connectServer(instance.issuer);
  const authorize = async () => {
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: redirect, deviceName });
    return client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  };
  const identity = await authorize();
  const bound = client.forAccount(identity);
  const credentials = () => values.get(accountKey(identity));
  const open = vi.fn((url) => instance.approveStepUp(url));
  const mutate = async (action, signal = new AbortController().signal) => {
    const { request } = await client.pinAccount(identity);
    return withStepUp(
      {
        issuer: identity.issuer,
        redirect,
        request,
        crypto,
        elapsed: () => performance.now(),
        withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
      },
      signal,
      (signal) => action(securityApi(request), connectionsApi(request), signal),
    );
  };
  return {
    client,
    identity,
    bound,
    authorize,
    credentials,
    open,
    mutate,
    security: securityApi(bound.request),
    connections: connectionsApi(bound.request),
  };
}

async function json(response, status = 200) {
  const result = await response;
  expect(result.status).toBe(status);
  return JSON.parse(result.body);
}

it("matches browser views, reuses and expires grants, revokes credentials immediately, and never persists or logs show-once values", async () => {
  const fixture = await startConnectionServers();
  const logged = [];
  const spies = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
    vi.spyOn(console, method).mockImplementation((...values) => {
      logged.push(values);
    }),
  );
  try {
    const writes = [];
    const [instance, foreign] = fixture.instances;
    const a = await device(fixture.transport, instance, writes, "This iPad");
    const b = await device(fixture.transport, instance, writes, "Other iPad");
    const otherServer = await device(fixture.transport, foreign, writes, "Other server");
    const signal = new AbortController().signal;
    const browser = instance.browser;
    const aSession = (await a.bound.request(currentSession)).data.session;
    const bSession = (await b.bound.request(currentSession)).data.session;
    const ownAccess = a.credentials().accessToken;
    const otherAccess = b.credentials().accessToken;
    const probe = (token, path = "/api/auth/me") =>
      fixture.transport({
        url: instance.issuer + path,
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });

    const list = await a.security.sessions(signal);
    const webSessions = await json(browser("GET", sessionList));
    expect(list.map(({ id, deviceName, lastUsedAt }) => ({ id, deviceName, lastUsedAt })).sort((x, y) => x.id.localeCompare(y.id))).toEqual(
      webSessions.sessions.map(({ id, deviceName, lastUsedAt }) => ({ id, deviceName, lastUsedAt })).sort((x, y) => x.id.localeCompare(y.id)),
    );
    expect(list.filter(({ current }) => current).map(({ id }) => id)).toEqual([aSession.id]);
    expect(webSessions.browserSessions.length).toBeGreaterThan(0);
    expect((await a.bound.request(sessionList)).data).not.toHaveProperty("browserSessions");
    expect((await otherServer.security.sessions(signal)).map(({ deviceName }) => deviceName)).toEqual(["Other server"]);

    const webSpaces = (await json(browser("GET", "/api/workspaces"))).workspaces;
    const spaces = await a.connections.spaces(signal);
    expect(spaces.map(({ id }) => id)).toEqual(webSpaces.map(({ id }) => id));
    const input = { name: "Personal integration", workspaceIds: [spaces[0].id], readOnly: true, expiresInDays: 90 };
    const newToken = await a.mutate((_security, connections, signal) => connections.create(input, signal));
    expect(a.open).toHaveBeenCalledOnce();
    expect((await probe(newToken)).status).toBe(200);
    const nativeTokens = await a.connections.list(signal);
    expect(nativeTokens).toEqual((await json(browser("GET", "/api/tokens"))).tokens);
    expect(nativeTokens[0]).toMatchObject({ name: input.name, workspaceIds: input.workspaceIds, readOnly: true, app: false });
    expect(await otherServer.connections.list(signal)).toEqual([]);
    await a.mutate((_security, connections, signal) => connections.revoke(nativeTokens[0].id, signal));
    expect(a.open).toHaveBeenCalledOnce();
    expect((await probe(newToken)).status).toBe(401);

    const agentRedirect = "https://agent.example/oauth/return";
    const registered = await json(browser("POST", "/api/oauth/register", { client_name: "Test agent", redirect_uris: [agentRedirect] }), 201);
    const verifier = crypto.randomToken();
    const authorization = await json(
      browser("POST", "/api/oauth/authorize", {
        clientId: registered.client_id,
        redirectUri: agentRedirect,
        codeChallenge: await crypto.pkceChallenge(verifier),
        workspaceIds: input.workspaceIds,
        readOnly: false,
      }),
    );
    const agent = await json(
      browser("POST", "/api/oauth/token", {
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: agentRedirect,
        code: new URL(authorization.redirectUrl).searchParams.get("code"),
        code_verifier: verifier,
      }),
    );
    const connections = await a.connections.list(signal);
    expect(connections).toEqual((await json(browser("GET", "/api/tokens"))).tokens);
    const agentRow = connections.find(({ app }) => app);
    expect(agentRow).toMatchObject({ name: "Test agent", workspaceIds: input.workspaceIds, readOnly: false });
    expect((await probe(agent.access_token)).status).toBe(200);
    await a.mutate((_security, connections, signal) => connections.revoke(agentRow.id, signal));
    expect((await probe(agent.access_token)).status).toBe(401);
    expect(await a.connections.list(signal)).toEqual([]);

    const passkey = instance.seedPasskey(a.identity.userId);
    expect(await a.security.passkeys(signal)).toEqual(await json(browser("GET", "/api/auth/passkeys")));
    instance.expireStepUp();
    await a.mutate((security, _connections, signal) => security.renamePasskey(passkey, "Renamed passkey", signal));
    expect(a.open).toHaveBeenCalledTimes(2);
    expect((await json(browser("GET", "/api/auth/passkeys"))).passkeys[0].name).toBe("Renamed passkey");
    await a.mutate((security, _connections, signal) => security.removePasskey(passkey, signal));
    expect((await json(browser("GET", "/api/auth/passkeys"))).passkeys).toEqual([]);

    const secret = await a.mutate((security, _connections, signal) => security.setupCodes(signal));
    await expect(a.mutate((security, _connections, signal) => security.enableCodes("wrong", signal))).rejects.toMatchObject({
      details: { serverCode: "bad_code" },
    });
    const recovery = await a.mutate((security, _connections, signal) => security.enableCodes(totpCode(secret, currentStep()), signal));
    expect(recovery.length).toBeGreaterThan(0);
    expect(await a.security.codes(signal)).toEqual(await json(browser("GET", "/api/auth/2fa")));
    expect(await a.security.codes(signal)).toEqual({ enabled: true, recoveryCodesLeft: recovery.length });
    const renewed = await a.mutate((security, _connections, signal) => security.renewCodes(signal));
    expect(renewed.length).toBe(recovery.length);
    expect(renewed.some((code) => recovery.includes(code))).toBe(false);
    expect((await json(browser("GET", "/api/auth/2fa"))).recoveryCodesLeft).toBe(renewed.length);
    await a.mutate((security, _connections, signal) => security.disableCodes(signal));
    expect(await a.security.codes(signal)).toEqual(await json(browser("GET", "/api/auth/2fa")));
    expect((await a.security.codes(signal)).enabled).toBe(false);

    await a.mutate((security, _connections, signal) => security.endSession(bSession.id, signal));
    expect((await probe(otherAccess, currentSession)).status).toBe(401);
    expect((await json(browser("GET", sessionList))).sessions.map(({ id }) => id)).toEqual([aSession.id]);
    await a.client.endCurrentSession(a.identity, aSession.id, signal);
    expect(a.client.getSnapshot().accounts[0].state).toBe("signed_out");
    expect(a.credentials()).toBeUndefined();
    expect((await probe(ownAccess, currentSession)).status).toBe(401);
    expect((await otherServer.bound.request(currentSession)).status).toBe(200);
    expect(a.open).toHaveBeenCalledTimes(2);

    const sinks = writes.join("\n") + JSON.stringify(logged);
    for (const value of [newToken, secret, ...recovery, ...renewed]) {
      // Keep failure messages free of the values being tested.
      expect(sinks.includes(value), "A show-once value reached persistence or a log").toBe(false);
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    await fixture.close();
  }
}, 30_000);

it("does not exchange a proof from a different device or keep using a replaced account session", async () => {
  const fixture = await startConnectionServers();
  try {
    const [instance, other] = fixture.instances;
    const [first, second, foreign] = await Promise.all([
      device(fixture.transport, instance, [], "First"),
      device(fixture.transport, instance, [], "Second"),
      device(fixture.transport, other, [], "Foreign"),
    ]);
    const firstId = (await first.bound.request(currentSession)).data.session.id;
    const secondId = (await second.bound.request(currentSession)).data.session.id;
    await expect(first.client.endCurrentSession(first.identity, secondId)).rejects.toMatchObject({ code: "cancelled" });
    expect((await second.bound.request(currentSession)).status).toBe(200);

    const { request: original } = await first.client.pinAccount(first.identity);
    await first.authorize();
    await expect(original(currentSession)).rejects.toMatchObject({ code: "cancelled" });
    expect((await first.bound.request(currentSession)).data.session.id).not.toBe(firstId);

    const signal = new AbortController().signal;
    const verifier = crypto.randomToken();
    const started = (
      await first.bound.request(`${mobileApiPrefix}/account/step-up/start`, {
        method: "POST",
        body: {
          actionClass: "account-security",
          redirectUri: redirect,
          state: crypto.randomToken(),
          codeChallengeMethod: "S256",
          codeChallenge: await crypto.pkceChallenge(verifier),
        },
      })
    ).data;
    const callback = await instance.approveStepUp(started.authorizationUrl);
    const code = new URL(callback).searchParams.get("code");
    await expect(
      second.bound.request(stepExchange, { method: "POST", body: { code, codeVerifier: verifier, redirectUri: redirect }, signal }),
    ).rejects.toMatchObject({ details: { serverCode: "invalid_step_up" } });

    // A code produced by another instance cannot complete this instance's pending action.
    foreign.open.mockResolvedValueOnce(callback);
    const input = { name: "Must not exist", workspaceIds: [(await foreign.connections.spaces(signal))[0].id], readOnly: true, expiresInDays: null };
    await expect(foreign.mutate((_security, connections, signal) => connections.create(input, signal))).rejects.toMatchObject({ code: "state_mismatch" });
    expect(await foreign.connections.list(signal)).toEqual([]);
    expect(await first.connections.list(signal)).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 30_000);

it("lists and ends the account's browser sessions and signs out everywhere else, keeping this iPad", async () => {
  const fixture = await startConnectionServers();
  try {
    const [instance] = fixture.instances;
    const a = await device(fixture.transport, instance, [], "This iPad");
    const b = await device(fixture.transport, instance, [], "Other iPad");
    const signal = new AbortController().signal;
    const probe = (token) => fixture.transport({ url: instance.issuer + "/api/auth/me", method: "GET", headers: { authorization: `Bearer ${token}` } });
    const otherAccess = b.credentials().accessToken;

    // The same sessions the browser's page shows, with nothing more than an id and its dates.
    const listed = await a.security.browserSessions(signal);
    const web = (await json(instance.browser("GET", sessionList))).browserSessions;
    const dates = (rows) => rows.map(({ createdAt, expiresAt }) => `${createdAt}/${expiresAt}`).sort();
    expect(dates(listed)).toEqual(dates(web));
    expect(listed).toHaveLength(1);
    expect(Object.keys((await a.bound.request(`${mobileApiPrefix}/account/browser-sessions`)).data.browserSessions[0]).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "id",
    ]);

    // Ending a browser session needs step-up and signs that browser out.
    await expect(a.security.endBrowserSession(listed[0].id, signal)).rejects.toMatchObject({ details: { status: 403, serverCode: "step_up_required" } });
    await a.mutate((security, _connections, signal) => security.endBrowserSession(listed[0].id, signal));
    expect(a.open).toHaveBeenCalledTimes(1);
    expect((await instance.browser("GET", "/api/auth/me")).status).toBe(401);
    expect((await a.security.browserSessions(signal)).map(({ id }) => id)).not.toContain(listed[0].id);
    // The server answers 404 for a session it no longer lists, which the app reads as already ended.
    const endAgain = { url: `${instance.issuer}${mobileApiPrefix}/account/browser-sessions/${listed[0].id}`, method: "DELETE" };
    expect((await fixture.transport({ ...endAgain, headers: { authorization: `Bearer ${a.credentials().accessToken}` } })).status).toBe(404);
    expect(await a.mutate((security, _connections, signal) => security.endBrowserSession(listed[0].id, signal))).toBe(false);

    // Ending every other session keeps this iPad and ends the other iPad and every browser session, and says how many.
    // The step-up approvals above signed a browser in, so there is a live browser session to count.
    const live = (await a.security.browserSessions(signal)).length;
    expect(live).toBeGreaterThan(0);
    expect(await a.mutate((security, _connections, signal) => security.endOtherSessions(signal))).toEqual({ browserSessions: live, deviceSessions: 1 });
    expect(await a.security.browserSessions(signal)).toEqual([]);
    expect((await probe(otherAccess)).status).toBe(401);
    expect((await a.security.sessions(signal)).map(({ deviceName, current }) => ({ deviceName, current }))).toEqual([
      { deviceName: "This iPad", current: true },
    ]);
    expect((await a.bound.request(currentSession)).status).toBe(200);
  } finally {
    await fixture.close();
  }
}, 30_000);
