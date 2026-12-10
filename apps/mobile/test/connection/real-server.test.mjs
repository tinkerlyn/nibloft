import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { currentSession, startConnectionServers } from "./real-server.mjs";

it("runs isolated discovery, S02 PKCE, refresh recovery and revocation against two real HTTPS servers", async () => {
  const fixture = await startConnectionServers();
  try {
    const values = new Map();
    const calls = [];
    const attempts = [];
    let catalog = { profiles: [], accounts: [] };
    let revocations = [];
    let loseResponse = false;
    const client = new ConnectionClient({
      vault: {
        loadRevocations: async () => structuredClone(revocations),
        saveRevocations: async (entries) => {
          revocations = structuredClone(entries);
        },
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => {
          catalog = structuredClone(value);
        },
        read: async (key) => structuredClone(values.get(key) ?? null),
        write: async (key, value) => {
          values.set(key, structuredClone(value));
        },
        remove: async (key) => {
          values.delete(key);
        },
      },
      transport: async (request) => {
        calls.push(request);
        const response = await fixture.transport(request);
        if (request.body?.includes("grant_type=refresh_token")) {
          expect(response.status).toBe(200);
          attempts.push({ form: request.body, response: JSON.parse(response.body) });
          if (loseResponse) {
            loseResponse = false;
            throw new ConnectionError("timeout");
          }
        }
        return response;
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (verifier) => createHash("sha256").update(verifier).digest("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "node-test" }),
    });
    const accounts = [];
    for (const instance of fixture.instances) {
      const profile = await client.connectServer(instance.issuer);
      const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
      const bound = client.forAccount(identity);
      const response = await bound.request(currentSession);
      expect(response.data.user.id).toBe(identity.userId);
      expect(response.data.session.clientId).toBe("nibloft-ipad");
      accounts.push({ identity, bound });
    }
    const [a, b] = accounts;
    expect(a.identity.instanceId).not.toBe(b.identity.instanceId);
    expect(a.identity.issuer).not.toBe(b.identity.issuer);
    expect(a.identity.userId).not.toBe(b.identity.userId);
    const before = values.get(accountKey(a.identity));
    const bTokens = values.get(accountKey(b.identity));
    const count = calls.length;
    await expect(a.bound.request(`${b.identity.issuer}${currentSession}`)).rejects.toMatchObject({ code: "outside_issuer" });
    expect(calls.length).toBe(count);
    const wrongServer = await fixture.transport({
      url: `${b.identity.issuer}${currentSession}`,
      method: "GET",
      headers: { authorization: `Bearer ${before.accessToken}` },
    });
    expect(wrongServer.status).toBe(401);

    fixture.instances[0].expireAccess();
    loseResponse = true;
    await expect(a.bound.request(currentSession)).resolves.toMatchObject({ status: 200 });
    expect(attempts).toHaveLength(2);
    expect(attempts[1].form === attempts[0].form).toBe(true);
    expect(attempts[1].response.refresh_token === attempts[0].response.refresh_token).toBe(true);
    expect(attempts[1].response.access_token === attempts[0].response.access_token).toBe(true);
    expect(values.get(accountKey(a.identity)).accessToken === before.accessToken).toBe(false);
    expect(values.get(accountKey(b.identity)) === bTokens).toBe(true);

    const revoke = await fixture.transport({
      url: `${a.identity.issuer}/api/oauth/revoke`,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: before.refreshToken }).toString(),
    });
    expect(revoke.status).toBe(200);
    await expect(a.bound.request(currentSession)).rejects.toMatchObject({ code: "session_revoked" });
    expect(client.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === accountKey(a.identity)).state).toBe("needs_sign_in");
    expect(values.has(accountKey(a.identity))).toBe(false);
    await expect(b.bound.request(currentSession)).resolves.toMatchObject({ status: 200 });
  } finally {
    await fixture.close();
  }
}, 30_000);
