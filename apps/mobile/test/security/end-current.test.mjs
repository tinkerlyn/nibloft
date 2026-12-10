import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { currentSession, startConnectionServers } from "../connection/real-server.mjs";

const redirect = "https://nibloft.com/ipad/callback";
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (verifier) => createHash("sha256").update(verifier).digest("base64url"),
};

async function signedIn(fixture) {
  const values = new Map();
  let catalog = { profiles: [], accounts: [] };
  let revocations = [];
  let failure;
  let deletes = 0;
  const deps = {
    vault: {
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
      loadRevocations: async () => structuredClone(revocations),
      saveRevocations: async (value) => {
        revocations = structuredClone(value);
      },
    },
    transport: async (request) => {
      const url = new URL(request.url);
      if (request.method === "DELETE" && url.pathname.startsWith(`${mobileApiPrefix}/sessions/`)) {
        deletes++;
        if (failure === "unreachable") throw new ConnectionError("offline", { delivery: "unsent" });
        if (failure === "server error") return { status: 503, headers: {}, body: "" };
        if (failure === "unknown delivery") {
          await fixture.transport(request);
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      if (failure && (url.pathname === "/api/oauth/revoke" || (failure === "already offline" && url.pathname === currentSession))) {
        throw new ConnectionError("offline", { delivery: "unsent" });
      }
      return fixture.transport(request);
    },
    crypto,
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "end-current-test" }),
    delay: async () => {},
  };
  const client = new ConnectionClient(deps);
  const [instance] = fixture.instances;
  const profile = await client.connectServer(instance.issuer);
  const authorize = async () => {
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: redirect });
    return client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  };
  const identity = await authorize();
  const key = accountKey(identity);
  const { session } = (await client.forAccount(identity).request(currentSession)).data;
  return {
    client,
    authorize,
    identity,
    session,
    instance,
    values,
    key,
    deps,
    deletes: () => deletes,
    catalog: () => catalog,
    revocations: () => revocations,
    fail: (mode) => {
      failure = mode;
    },
  };
}

it.each(["unreachable", "server error", "unknown delivery", "already offline", "offline without a cached device ID"])(
  "ends this iPad locally when revocation is %s and keeps a durable revocation",
  async (mode) => {
    const fixture = await startConnectionServers();
    try {
      const session = await signedIn(fixture);
      const { identity, client, key, values, deps, instance } = session;
      const credential = values.get(key);
      session.fail(mode);
      await client.endCurrentSession(identity, mode === "offline without a cached device ID" ? undefined : session.session.id);
      expect(client.getSnapshot().accounts[0]?.state).toBe("signed_out");
      expect(values.has(key), "The Keychain credential remained").toBe(false);
      expect(session.catalog().accounts[0]?.status, "The signed-out state was not persisted").toBe("signed_out");
      expect(
        session.revocations().some(({ token }) => token === credential?.refreshToken),
        "No durable refresh-token revocation was queued",
      ).toBe(true);
      expect(session.deletes()).toBe(mode.startsWith("offline") || mode === "already offline" ? 0 : 1);

      session.fail(undefined);
      const restarted = new ConnectionClient(deps);
      await restarted.initialize();
      expect(restarted.getSnapshot().accounts[0]?.state).toBe("signed_out");
      await restarted.retryPendingRevocations();
      expect(session.revocations()).toHaveLength(0);
      const response = await instance.browser("GET", `${mobileApiPrefix}/sessions`);
      expect(JSON.parse(response.body).sessions).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  },
  30_000,
);

it("refuses a different current ID, an abandoned sign-out and a stale credential revision", async () => {
  const fixture = await startConnectionServers();
  try {
    const { client, identity, key, values, deletes, catalog } = await signedIn(fixture);
    await expect(client.endCurrentSession(identity, "another-device")).rejects.toMatchObject({ code: "cancelled" });
    const abandoned = new AbortController();
    abandoned.abort();
    await expect(client.endCurrentSession(identity, undefined, abandoned.signal)).rejects.toMatchObject({ code: "cancelled" });
    await expect(client.signOut(identity, { revision: -1 })).rejects.toMatchObject({ code: "cancelled" });
    expect(deletes()).toBe(0);
    expect(values.has(key)).toBe(true);
    expect(catalog().accounts[0]?.status).toBe("active");
  } finally {
    await fixture.close();
  }
}, 30_000);
