import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConnectionClient } from "../../src/connection/client";
import type { Catalog, Credentials, CredentialVault, OwedRevocation } from "../../src/connection/credentials";
import { Discovery } from "../../src/connection/discovery";
import { ConnectionError } from "../../src/connection/errors";
import type { WireRequest, WireResponse } from "../../src/connection/http";
import { dispatchLink } from "../../src/connection/links";
import { accountKey, canonicalAccountTuple, type AccountIdentity } from "../../src/connection/types";
import { decodeCatalog } from "../../src/connection/catalog";
import { requestAddress } from "../../src/connection/urls";

const callback = "nibloft://oauth/callback";
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (verifier: string) => createHash("sha256").update(verifier).digest("base64url"),
};
const reply = (status: number, data?: unknown, headers: Record<string, string> = {}): WireResponse => ({
  status,
  body: data === undefined ? "" : JSON.stringify(data),
  headers,
});

class Vault implements CredentialVault {
  catalog: Catalog = { profiles: [], accounts: [] };
  values = new Map<string, Credentials>();
  revocations: OwedRevocation[] = [];
  async loadRevocations() {
    return structuredClone(this.revocations);
  }
  async saveRevocations(entries: OwedRevocation[]) {
    this.revocations = structuredClone(entries);
  }
  writes: Credentials[] = [];
  failWrite?: (value: Credentials) => boolean;
  failRead = false;
  async loadCatalog() {
    return structuredClone(this.catalog);
  }
  async saveCatalog(catalog: Catalog) {
    this.catalog = structuredClone(catalog);
  }
  latency = false;
  private async tick() {
    if (this.latency) await new Promise((r) => setTimeout(r, Math.random() * 4));
  }
  async read(key: string) {
    await this.tick();
    if (this.failRead) throw new ConnectionError("storage");
    return structuredClone(this.values.get(key) ?? null);
  }
  async write(key: string, value: Credentials) {
    await this.tick();
    if (this.failWrite?.(value)) throw new ConnectionError("storage");
    this.writes.push(structuredClone(value));
    this.values.set(key, structuredClone(value));
  }
  async remove(key: string) {
    this.values.delete(key);
  }
}

/** A tiny but faithful S02: users, device sessions, rotation, 30 s recovery, reuse detection, revoke. */
class Server {
  now = 0; // ms, shared monotonic clock
  user = "user-a";
  revokeCalls: string[] = [];
  refreshPosts: { token: string; id: string }[] = [];
  contentStatus?: () => WireResponse | undefined;
  sessions = new Map<
    string,
    { id: string; user: string; gen: number; revoked: boolean; family: string; prev?: { token: string; id: string; at: number }; accessDeadline: number }
  >();
  private nextSession = 0;
  constructor(
    readonly issuer: string,
    readonly instanceId: string,
  ) {}
  descriptor() {
    return {
      issuer: this.issuer,
      instanceId: this.instanceId,
      contractVersion: 1,
      minContractVersion: 1,
      version: "t",
      sourceCodeUrl: "https://example.test/s",
      oauthMetadataUrl: this.issuer + "/.well-known/oauth-authorization-server",
      oauthClient: { clientId: "nibloft-ipad", redirectUris: [callback] },
      branding: { name: "N", logoUrl: null },
      operations: { sessions: { signIn: true, refresh: true, revoke: true } },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    };
  }
  private tokens(s: { id: string; gen: number }) {
    return { access: `access_${s.id}_${s.gen}`, refresh: `refresh_${s.id}_${s.gen}` };
  }
  private find(token: string, kind: "access" | "refresh") {
    for (const s of this.sessions.values()) {
      for (let g = 0; g <= s.gen; g++) if (this.tokens({ id: s.id, gen: g })[kind] === token) return { s, g };
    }
  }
  handle = async (request: WireRequest): Promise<WireResponse> => {
    const url = request.url;
    if (url === `${this.issuer}/api/mobile/discovery`) return reply(200, this.descriptor());
    if (url === `${this.issuer}/.well-known/oauth-authorization-server`)
      return reply(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/oauth/authorize`,
        token_endpoint: `${this.issuer}/api/oauth/token`,
        revocation_endpoint: `${this.issuer}/api/oauth/revoke`,
      });
    if (url === `${this.issuer}/api/oauth/token`) {
      const form = new URLSearchParams(request.body);
      if (form.get("grant_type") === "authorization_code") {
        const id = String(++this.nextSession);
        this.sessions.set(id, { id, user: this.user, gen: 0, revoked: false, family: id, accessDeadline: this.now + 720_000 });
        const t = this.tokens({ id, gen: 0 });
        return reply(200, { access_token: t.access, refresh_token: t.refresh, token_type: "Bearer", expires_in: 720 });
      }
      const token = form.get("refresh_token")!;
      const rid = form.get("refresh_request_id")!;
      this.refreshPosts.push({ token, id: rid });
      const hit = this.find(token, "refresh");
      if (!hit) return reply(400, { error: "invalid_grant", error_reason: "unknown_refresh_token" });
      const { s, g } = hit;
      if (s.revoked) return reply(400, { error: "invalid_grant", error_reason: "session_revoked" });
      if (g === s.gen) {
        s.prev = { token, id: rid, at: this.now };
        s.gen++;
        s.accessDeadline = this.now + 720_000;
        const t = this.tokens(s);
        return reply(200, { access_token: t.access, refresh_token: t.refresh, token_type: "Bearer", expires_in: 720 });
      }
      if (g === s.gen - 1 && s.prev?.token === token && s.prev.id === rid && this.now < s.prev.at + 30_000) {
        const t = this.tokens(s);
        return reply(200, { access_token: t.access, refresh_token: t.refresh, token_type: "Bearer", expires_in: 720 });
      }
      s.revoked = true; // reuse detection ends the whole family
      return reply(400, { error: "invalid_grant", error_reason: "refresh_reused" });
    }
    if (url === `${this.issuer}/api/oauth/revoke`) {
      const token = new URLSearchParams(request.body).get("token")!;
      this.revokeCalls.push(token);
      const hit = this.find(token, "refresh") ?? this.find(token, "access");
      if (hit) hit.s.revoked = true;
      return reply(200, {});
    }
    if (url.startsWith(`${this.issuer}/api/mobile/v1/`)) {
      const bearer = request.headers.authorization?.replace("Bearer ", "") ?? "";
      const forced = this.contentStatus?.();
      const hit = this.find(bearer, "access");
      if (!hit) return forced ?? reply(401, { error: "bad_token" });
      const { s, g } = hit;
      if (s.revoked) return reply(401, { error: "session_revoked" });
      if (g !== s.gen) return reply(401, { error: "bad_token" });
      if (s.accessDeadline <= this.now) return reply(401, { error: "access_token_expired" });
      if (forced) return forced;
      if (url.endsWith("/sessions/current")) return reply(200, { user: { id: s.user }, session: { id: `s${s.id}` } });
      return reply(200, { ok: true });
    }
    throw new Error("unrouted " + url);
  };
}

function setup(issuer = "https://notes.example.test", instanceId = "a".repeat(32)) {
  const server = new Server(issuer, instanceId);
  const vault = new Vault();
  const calls: WireRequest[] = [];
  let down: "off" | "unsent" = "off";
  const transport = async (request: WireRequest) => {
    calls.push(request);
    if (down === "unsent") throw new ConnectionError("offline", { delivery: "unsent" });
    return server.handle(request);
  };
  const delays: number[] = [];
  const clock = () => ({ elapsedMs: server.now + 100_000, wallMs: server.now + 1_000_000, bootId: "boot" });
  const make = (v = vault) =>
    new ConnectionClient({
      vault: v,
      transport,
      crypto,
      clock,
      jitter: () => 0.5,
      delay: async (ms) => {
        delays.push(ms);
        server.now += ms;
      },
    });
  const client = make();
  const signIn = async (c = client) => {
    const profile = await c.connectServer(issuer);
    const { handle, authorizeUrl } = await c.beginAuthorization(profile);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    return c.completeAuthorization(handle, `${callback}?code=abc&state=${state}&iss=${encodeURIComponent(issuer)}`);
  };
  return {
    server,
    vault,
    calls,
    delays,
    client,
    make,
    signIn,
    offline(v: "off" | "unsent") {
      down = v;
    },
  };
}
const current = "/api/mobile/v1/sessions/current";

describe("refresh serialization and recovery", () => {
  it("20 concurrent expired requests produce exactly one refresh and one rotation", async () => {
    const f = setup();
    const id = await f.signIn();
    f.server.now += 721_000;
    const api = f.client.forAccount(id);
    const results = await Promise.all(Array.from({ length: 20 }, () => api.request(current)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(f.server.refreshPosts).toHaveLength(1);
  });

  it("requests that read stale credentials before a rotation do not trigger a second rotation", async () => {
    const f = setup();
    const id = await f.signIn();
    const api = f.client.forAccount(id);
    f.server.sessions.get("1")!.accessDeadline = f.server.now;
    const firstStarted = Promise.withResolvers<void>();
    const allowFirst = Promise.withResolvers<void>();
    const handle = f.server.handle;
    let holdFirst = true;
    f.server.handle = async (request) => {
      if (request.url.endsWith(current) && holdFirst) {
        holdFirst = false;
        firstStarted.resolve();
        await allowFirst.promise;
      }
      return handle(request);
    };
    const first = api.request(current);
    await firstStarted.promise;
    await expect(api.request(current)).resolves.toMatchObject({ status: 200 });
    allowFirst.resolve();
    await expect(first).resolves.toMatchObject({ status: 200 });
    expect(f.server.refreshPosts).toHaveLength(1);
  });
});

describe("refresh delivery certainty", () => {
  it("preserves a healthy refresh credential after an unsent request and more than 30 seconds", async () => {
    const f = setup();
    const id = await f.signIn();
    const api = f.client.forAccount(id);
    f.server.now += 721_000; // access token expired, server has NOT rotated anything
    // discovery works but the refresh POST cannot connect (e.g. Wi-Fi drops between the two requests)
    f.server.contentStatus = undefined;
    const original = f.server.handle;
    let blockToken = true;
    f.server.handle = async (r) => {
      if (blockToken && r.url.endsWith("/api/oauth/token")) throw new ConnectionError("offline", { delivery: "unsent" });
      return original(r);
    };
    await expect(api.request(current)).rejects.toMatchObject({ code: "offline" });
    expect(f.server.refreshPosts).toHaveLength(0); // the server never saw it
    blockToken = false;
    f.server.now += 31_000;
    // The session is perfectly healthy on the server. The contract would allow a plain retry.
    await expect(api.request(current)).resolves.toMatchObject({ status: 200 });
  });
});

describe("refresh cooldown", () => {
  it("repeated 401s trigger one rotation and then require sign-in", async () => {
    const f = setup();
    const id = await f.signIn();
    const api = f.client.forAccount(id);
    f.server.contentStatus = () => reply(401, { error: "bad_token" });
    for (let i = 0; i < 6; i++) await api.request("/api/mobile/v1/pages").catch(() => undefined);
    // expected by a sane client: at most one rotation then surface credential_rejected without hammering
    expect(f.server.refreshPosts).toHaveLength(1);
    expect(f.client.getSnapshot().accounts[0].state).toBe("needs_sign_in");
  });

  it("queues the rejected fresh session for revocation after three 401s", async () => {
    const f = setup();
    const identity = await f.signIn();
    f.server.contentStatus = () => reply(401, { error: "bad_token" });
    const api = f.client.forAccount(identity);
    for (let i = 0; i < 3; i++) await expect(api.request(current)).rejects.toMatchObject({ code: "credential_rejected" });
    expect(f.client.getSnapshot().accounts).toEqual([{ identity, state: "needs_sign_in" }]);
    expect(await f.vault.read(accountKey(identity))).toBeNull();
    expect(f.vault.revocations).toMatchObject([{ token: "refresh_1_1" }]);
    await f.client.retryPendingRevocations();
    expect(f.server.revokeCalls).toEqual(["refresh_1_1"]);
    expect(f.server.sessions.get("1")?.revoked).toBe(true);
    expect(f.vault.revocations).toEqual([]);
  });
});

describe("reauthentication", () => {
  it("rejects and revokes a different user's session before storing it", async () => {
    const f = setup();
    const a = await f.signIn();
    f.server.user = "user-b"; // the browser is signed in as B
    const profile = await f.client.connectServer("https://notes.example.test");
    const { handle, authorizeUrl } = await f.client.beginAuthorization(profile, { expectedAccount: a });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const before = f.vault.values.size;
    await expect(f.client.completeAuthorization(handle, `${callback}?code=abc&state=${state}&iss=${encodeURIComponent(profile.issuer)}`)).rejects.toMatchObject(
      { code: "identity_mismatch" },
    );
    expect(f.vault.values.size).toBe(before); // nothing stored for B
    expect(f.server.revokeCalls.length).toBe(1); // B's just-issued session ended at the server
  });

  it("queues an unreachable mismatch revocation without changing existing credentials", async () => {
    const f = setup();
    const expectedAccount = await f.signIn();
    const before = structuredClone(f.vault.values);
    const profile = f.client.getSnapshot().profiles[0].profile;
    const { handle, authorizeUrl } = await f.client.beginAuthorization(profile, { expectedAccount });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const handleRequest = f.server.handle;
    f.server.handle = async (request) => {
      if (request.url.endsWith("/api/oauth/revoke")) throw new ConnectionError("offline", { delivery: "unsent" });
      return handleRequest(request);
    };
    f.server.user = "user-b";
    await expect(f.client.completeAuthorization(handle, `${callback}?code=abc&state=${state}&iss=${encodeURIComponent(profile.issuer)}`)).rejects.toMatchObject(
      {
        code: "identity_mismatch",
      },
    );
    expect(f.vault.values).toEqual(before);
    expect(f.vault.revocations).toMatchObject([{ token: "refresh_2_0" }]);
    f.server.handle = handleRequest;
    await f.client.retryPendingRevocations();
    expect(f.server.revokeCalls).toEqual(["refresh_2_0"]);
    expect(f.server.sessions.get("2")?.revoked).toBe(true);
    expect(f.vault.revocations).toEqual([]);
    await expect(f.client.forAccount(expectedAccount).request(current)).resolves.toMatchObject({ status: 200 });
  });

  it("bounds and strips controls from wrong-account display text", async () => {
    const f = setup();
    const expectedAccount = await f.signIn();
    const profile = f.client.getSnapshot().profiles[0].profile;
    const { handle, authorizeUrl } = await f.client.beginAuthorization(profile, { expectedAccount });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const handleRequest = f.server.handle;
    f.server.handle = (request) =>
      request.url.endsWith(current)
        ? Promise.resolve(
            reply(200, {
              user: { id: "user-b", name: `\u0000\u202e${"n".repeat(119)}🙂`, email: `${"e".repeat(254)}\nextra` },
              session: { id: "s2" },
            }),
          )
        : handleRequest(request);
    await expect(f.client.completeAuthorization(handle, `${callback}?code=abc&state=${state}&iss=${encodeURIComponent(profile.issuer)}`)).rejects.toMatchObject(
      {
        code: "identity_mismatch",
        details: { account: { name: "n".repeat(119), email: "e".repeat(254) } },
      },
    );
  });
});

describe("abandoned server sessions", () => {
  it("revokes the new session when the Keychain write fails", async () => {
    const f = setup();
    const profile = await f.client.connectServer("https://notes.example.test");
    const { handle, authorizeUrl } = await f.client.beginAuthorization(profile);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    f.vault.failWrite = () => true;
    await expect(f.client.completeAuthorization(handle, `${callback}?code=c&state=${state}&iss=${encodeURIComponent(profile.issuer)}`)).rejects.toBeInstanceOf(
      ConnectionError,
    );
    expect(f.server.sessions.size).toBe(1);
    expect([...f.server.sessions.values()][0].revoked).toBe(true);
  });

  it("publishes each completed authorization and revokes the previous session for the same account", async () => {
    const f = setup();
    const authorizations: AccountIdentity[] = [];
    const unsubscribe = f.client.subscribeAuthorization((identity) => authorizations.push(identity));
    const first = await f.signIn();
    const second = await f.signIn();
    unsubscribe();
    const live = [...f.server.sessions.values()].filter((s) => !s.revoked);
    expect(live).toHaveLength(1);
    expect(first).toEqual(second);
    expect(authorizations).toEqual([first, second]);
  });

  it("stores revocation owed on offline sign-out and retries after reconnect", async () => {
    const f = setup();
    const id = await f.signIn();
    f.offline("unsent");
    await f.client.signOut(id);
    expect(f.vault.values.has(accountKey(id))).toBe(false);
    expect(f.vault.revocations).toHaveLength(1);
    expect(JSON.stringify(f.vault.catalog)).not.toContain(f.vault.revocations[0].token);
    f.offline("off");
    const restarted = f.make();
    await restarted.initialize();
    await restarted.retryPendingRevocations();
    expect([...f.server.sessions.values()][0].revoked).toBe(true);
    expect(f.vault.revocations).toEqual([]);
  });

  it("keeps the active session after a sign-out catalog save fails", async () => {
    const f = setup();
    const identity = await f.signIn();
    const save = f.vault.saveCatalog.bind(f.vault);
    f.vault.saveCatalog = async () => {
      throw new ConnectionError("storage");
    };
    await expect(f.client.signOut(identity)).rejects.toMatchObject({ code: "storage" });
    f.vault.saveCatalog = save;
    expect(f.vault.revocations).toEqual([]);
    const restarted = f.make();
    await restarted.initialize();
    await restarted.retryPendingRevocations();
    await expect(restarted.forAccount(identity).request(current)).resolves.toMatchObject({ status: 200 });
    expect(f.server.revokeCalls).toEqual([]);
  });

  it.each([false, true])("recovers interrupted sign-out after catalog commit is %s", async (committed) => {
    const f = setup();
    const identity = await f.signIn();
    const save = f.vault.saveCatalog.bind(f.vault);
    const interrupted = Promise.withResolvers<void>();
    f.vault.saveCatalog = async (catalog) => {
      if (committed) await save(catalog);
      interrupted.resolve();
      // The process stops without receiving the result of its catalog write.
      await new Promise<void>(() => undefined);
    };
    void f.client.signOut(identity);
    await interrupted.promise;
    f.vault.saveCatalog = save;
    expect(f.vault.revocations).toEqual([]);
    expect(await f.vault.read(accountKey(identity))).not.toBeNull();
    f.offline("unsent");
    const restarted = f.make();
    await restarted.initialize();
    await restarted.retryPendingRevocations();
    expect(restarted.getSnapshot().accounts).toEqual([{ identity, state: committed ? "signed_out" : "offline" }]);
    expect(f.vault.revocations).toHaveLength(committed ? 1 : 0);
    expect(f.vault.values.has(accountKey(identity))).toBe(!committed);
    expect(f.server.revokeCalls).toEqual([]);
    f.offline("off");
    await restarted.retryPendingRevocations();
    if (committed) {
      expect(f.server.revokeCalls).toEqual(["refresh_1_0"]);
      await expect(restarted.forAccount(identity).request(current)).rejects.toMatchObject({ code: "signed_out" });
    } else {
      expect(f.server.revokeCalls).toEqual([]);
      await expect(restarted.forAccount(identity).request(current)).resolves.toMatchObject({ status: 200 });
    }
  });
});

describe("authorization parameter validation", () => {
  it("bounds and cleans the device label before opening the browser", async () => {
    const f = setup();
    const profile = await f.client.connectServer("https://notes.example.test");
    const { authorizeUrl } = await f.client.beginAuthorization(profile, { deviceName: "x".repeat(200) + "‮\u0007" });
    const name = new URL(authorizeUrl).searchParams.get("device_name")!;
    expect(name.length).toBeLessThanOrEqual(80);
    expect(/[\u0000-\u001f‪-‮⁦-⁩]/.test(name)).toBe(false);
  });
});

describe("response limits", () => {
  it("rejects a 30 MB discovery body", async () => {
    const f = setup();
    const body = JSON.stringify(f.server.descriptor()) + " ".repeat(30_000_000);
    const discovery = new Discovery(async () => ({ status: 200, headers: {}, body }), false);
    await expect(discovery.probe("https://notes.example.test")).rejects.toMatchObject({ code: "response_too_large" });
  });
});

describe("shared instance IDs", () => {
  it("keeps the hosted issuer usable and allows forgetting a profile with no accounts", async () => {
    const hostedId = "c".repeat(32);
    const evil = setup("https://evil.example.test", hostedId);
    const profile = await evil.client.connectServer("https://evil.example.test");
    expect(profile.instanceId).toBe(hostedId);
    // Same client, now the real hosted server (shares the catalog through the vault)
    const hosted = new Server("https://app.nibloft.com", hostedId);
    const client = new ConnectionClient({ vault: evil.vault, transport: hosted.handle, crypto, clock: () => ({ elapsedMs: 1, wallMs: 1, bootId: "b" }) });
    await expect(client.connectServer("https://app.nibloft.com")).resolves.toMatchObject({ issuer: "https://app.nibloft.com" });
    expect(client.getSnapshot().profiles.every((entry) => entry.sharedInstanceId)).toBe(true);
    await client.forgetServer(profile);
    expect(client.getSnapshot().profiles).toMatchObject([{ profile: { issuer: "https://app.nibloft.com" }, sharedInstanceId: false }]);
  });
});

describe("storage failure handling", () => {
  it("a Keychain read failure during startup (before first unlock) wipes nothing and recovers on retry", async () => {
    const f = setup();
    const id = await f.signIn();
    const key = accountKey(id);
    const restarted = f.make();
    f.vault.failRead = true;
    await expect(restarted.initialize()).rejects.toMatchObject({ code: "storage" });
    expect(restarted.getSnapshot()).toMatchObject({ ready: false, startupError: "storage" });
    expect(f.vault.values.has(key)).toBe(true);
    expect(f.vault.catalog.accounts[0].status).toBe("active");
    f.vault.failRead = false;
    await restarted.initialize();
    expect(restarted.getSnapshot().accounts[0].state).toBe("offline");
  });

  it("a Keychain read failure during a request never marks the account needs_sign_in or removes credentials", async () => {
    const f = setup();
    const id = await f.signIn();
    f.vault.failRead = true;
    await expect(f.client.forAccount(id).request(current)).rejects.toMatchObject({ code: "storage" });
    f.vault.failRead = false;
    expect(f.vault.values.has(accountKey(id))).toBe(true);
    expect(f.vault.catalog.accounts[0].status).toBe("active");
  });
});

describe("two JS contexts sharing one Keychain (JS reload, or two hosts)", () => {
  it("coordinates two clients sharing one vault and refreshes the session only once", async () => {
    const f = setup();
    const id = await f.signIn();
    f.vault.latency = true; // native Keychain hops are not synchronous
    const other = f.make();
    f.server.now += 721_000;
    const [a, b] = await Promise.allSettled([f.client.forAccount(id).request(current), other.forAccount(id).request(current)]);
    const outcomes = [a.status, b.status];
    // Honest expectation of a coordinated client: both succeed, one rotation, family alive.
    expect(outcomes).toEqual(["fulfilled", "fulfilled"]);
    expect(f.server.refreshPosts).toHaveLength(1);
    expect([...f.server.sessions.values()][0].revoked).toBe(false);
  });
});

describe("origin pinning table", () => {
  const root = "https://notes.example.test";
  const prefixed = "https://notes.example.test/study";
  const bad = [
    "https://evil.test/x",
    "//evil.test/x",
    "/\\evil.test",
    "/%2f%2fevil.test",
    "/../x",
    "http://notes.example.test/x",
    "https://notes.example.test:8443/x",
    "https://notes.example.test./x",
    "https://NOTES.example.test@evil.test/x",
    "https://notes.example.test@evil.test/x",
    "/api/%2e%2e/%2e%2e/x",
    "/api/..;/x",
    "https://notes.example.test.evil.test/x",
    "https://notes.example.test%2f.evil.test/",
    "https://xn--notes-example.test/x",
    "/a\u0000b",
    "/a b",
  ];
  it.each(bad)("rejects %s", (input) => {
    const accepted = (() => {
      try {
        return requestAddress(root, input, false);
      } catch {
        return undefined;
      }
    })();
    if (accepted) expect(accepted.origin).toBe(root);
  });
  it("prefix escapes are rejected", () => {
    for (const p of ["/../x", "/../../x", "/study%2f..%2fx"]) {
      expect(() => requestAddress(prefixed, p, false)).toThrow();
    }
  });
});

describe("link dispatch hostile inputs", () => {
  const profiles = [
    { profile: { issuer: "https://app.nibloft.com", instanceId: "a".repeat(32), contractVersion: 1, descriptor: {} as never }, state: "online" as const },
  ];
  const id: AccountIdentity = { issuer: "https://app.nibloft.com", instanceId: "a".repeat(32), userId: "u" };
  const accounts = [{ identity: id, state: "online" as const }];
  it.each([
    "javascript:alert(1)",
    "nibloft://open?url=" + encodeURIComponent("nibloft://open?url=" + encodeURIComponent("https://app.nibloft.com/p")),
    "nibloft://open?url=" + "%25".repeat(100000),
    "https://app.nibloft.com@evil.test/p",
    "https://app.nibloft.com:444/p",
    "https://app.nibloft.com./p",
    "https://app.nibloft.com/" + "a".repeat(5_000_000),
  ])("does not attach hostile input %# to the hosted account", (input) => {
    const r = dispatchLink(input, profiles, accounts);
    expect(r.kind === "account" ? r.account : undefined).toBeUndefined();
  });
  it("opens a plain hosted link against the hosted account only", () => {
    expect(dispatchLink("https://app.nibloft.com/p/1", profiles, accounts)).toMatchObject({ kind: "account", account: id });
  });
});

describe("discovery cache", () => {
  it("issues at most one discovery probe per short interval, not one per request", async () => {
    const f = setup();
    const id = await f.signIn();
    f.calls.length = 0;
    const api = f.client.forAccount(id);
    for (let i = 0; i < 10; i++) await api.request("/api/mobile/v1/pages");
    const probes = f.calls.filter((c) => c.url.endsWith("/api/mobile/discovery")).length;
    expect(probes).toBeLessThanOrEqual(2); // the server allows 120 discovery requests per minute per IP
  });

  it("keeps content requests available when background discovery is throttled", async () => {
    const f = setup();
    const id = await f.signIn();
    const original = f.server.handle;
    f.server.handle = async (r) =>
      r.url.endsWith("/api/mobile/discovery") ? reply(429, { error: "too_many_requests" }, { "retry-after": "30" }) : original(r);
    f.server.now += 46_000;
    await expect(f.client.forAccount(id).request("/api/mobile/v1/pages")).resolves.toMatchObject({ status: 200 });
  });
});

describe("request limits and error envelopes", () => {
  it("rejects an oversized content reply once and passes through per-call limits", async () => {
    const f = setup();
    const identity = await f.signIn();
    f.calls.length = 0;
    f.server.contentStatus = () => ({ status: 200, body: '"ééé"', headers: {} });
    const api = f.client.forAccount(identity);
    await expect(api.request(current, { maxResponseBytes: 7, timeoutMs: 2000 })).rejects.toMatchObject({ code: "response_too_large" });
    expect(f.calls).toMatchObject([{ maxResponseBytes: 7, timeoutMs: 2000 }]);
    await expect(api.request(current, { maxResponseBytes: 8 })).resolves.toMatchObject({ data: "ééé" });
  });

  it("preserves a safe server code without retaining server messages or invalid codes", async () => {
    const f = setup();
    const identity = await f.signIn();
    const api = f.client.forAccount(identity);
    f.server.contentStatus = () => reply(409, { error: "replay_generation_changed", message: "private server text" });
    await expect(api.request(current)).rejects.toHaveProperty("details", {
      status: 409,
      serverCode: "replay_generation_changed",
      retryAfterMs: undefined,
      rejectedBeforeGrant: false,
    });
    f.server.contentStatus = () => reply(409, { error: "private server text" });
    await expect(api.request(current)).rejects.toHaveProperty("details", { status: 409, retryAfterMs: undefined, rejectedBeforeGrant: false });
  });

  it("revalidates discovery after a route reports a contract upgrade", async () => {
    const f = setup();
    const identity = await f.signIn();
    const handle = f.server.handle;
    f.server.handle = async (request) => (request.url.endsWith("/discovery") ? reply(200, { contractVersion: 3, minContractVersion: 3 }) : handle(request));
    f.server.contentStatus = () => reply(426, { error: "mobile_upgrade_required" });
    f.calls.length = 0;
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "upgrade_required" });
    expect(f.calls.some((request) => request.url.endsWith("/discovery"))).toBe(true);
    expect(f.client.getSnapshot().accounts[0].state).toBe("upgrade_required");
  });
});

describe("persisted catalog and partition identity", () => {
  it("migrates the unversioned catalog without dropping its partitions", async () => {
    const f = setup();
    const identity = await f.signIn();
    const migrated = decodeCatalog(JSON.stringify(f.vault.catalog));
    expect(migrated.version).toBe(1);
    expect(migrated.accounts).toEqual([{ identity, status: "active" }]);
    expect(canonicalAccountTuple(identity)).toEqual([identity.issuer, identity.instanceId, identity.userId]);
    expect(() => decodeCatalog(JSON.stringify({ ...migrated, version: 2 }))).toThrow(new ConnectionError("catalog_version"));
    expect(() => decodeCatalog(JSON.stringify({ ...migrated, profiles: [] }))).toThrow(new ConnectionError("catalog_corrupt"));
  });

  it("rejects overlong or malformed identity fields before writing credentials", async () => {
    const f = setup();
    f.server.user = "a".repeat(129);
    await expect(f.signIn()).rejects.toMatchObject({ code: "malformed" });
    expect(f.vault.values.size).toBe(0);
    expect(f.server.revokeCalls).toHaveLength(1);
    expect(() => canonicalAccountTuple({ issuer: "https://notes.example.test/?a", userId: "user-a", instanceId: "a".repeat(32) })).toThrow();
    expect(() => canonicalAccountTuple({ issuer: "https://notes.example.test", userId: "user\n", instanceId: "a".repeat(32) })).toThrow();
  });

  it("refuses to forget a profile whose account still identifies a local partition", async () => {
    const f = setup();
    const identity = await f.signIn();
    const profile = f.client.getSnapshot().profiles[0].profile;
    await f.client.signOut(identity);
    await expect(f.client.forgetServer(profile)).rejects.toMatchObject({ code: "profile_has_accounts" });
    expect(f.client.getSnapshot().accounts).toContainEqual({ identity, state: "signed_out" });
  });
});

it("cleans both authorization labels without splitting a Unicode scalar", async () => {
  const f = setup();
  const profile = await f.client.connectServer(f.server.issuer);
  const { authorizeUrl } = await f.client.beginAuthorization(profile, { deviceName: "x".repeat(79) + "📝", appVersion: "\u202e" + "y".repeat(39) + "📝" });
  const query = new URL(authorizeUrl).searchParams;
  expect(query.get("device_name")).toBe("x".repeat(79));
  expect(query.get("app_version")).toBe("y".repeat(39));
});

it.each(["timeout", "offline"] as const)("keeps the original recovery deadline after an ambiguous %s", async (code) => {
  const f = setup();
  const identity = await f.signIn();
  f.server.sessions.get("1")!.accessDeadline = f.server.now;
  const handle = f.server.handle;
  let first = true;
  f.server.handle = async (request) => {
    if (!request.url.endsWith("/token")) return handle(request);
    if (first) {
      first = false;
      await handle(request);
      throw new ConnectionError(code, { delivery: "unknown" });
    }
    throw new ConnectionError("offline", { delivery: "unsent" });
  };
  const api = f.client.forAccount(identity);
  await expect(api.request(current)).rejects.toMatchObject({ code: "offline" });
  f.server.now += 31_000;
  await expect(api.request(current)).rejects.toMatchObject({ code: "needs_sign_in" });
  expect(f.server.refreshPosts).toHaveLength(1);
});

it("cancels a request while its asynchronous wire guard is still pending", async () => {
  const f = setup();
  const account = await f.signIn();
  const begin = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const controller = new AbortController();
  const path = "/api/mobile/v1/commands";
  const request = f.client.forAccount(account).request(path, {
    method: "POST",
    signal: controller.signal,
    beforeSend: () => {
      begin.resolve();
      return finish.promise;
    },
  });
  await begin.promise;
  controller.abort();
  let deadline: ReturnType<typeof setTimeout>;
  const timed = new Promise((resolve) => {
    deadline = setTimeout(() => resolve("guard still waiting"), 1000);
  });
  try {
    await expect(Promise.race([request, timed])).rejects.toMatchObject({ code: "cancelled" });
  } finally {
    clearTimeout(deadline!);
    finish.resolve();
    await request.catch(() => undefined);
  }
  expect(f.calls.some(({ url }) => url.endsWith(path))).toBe(false);
});

it("rechecks the sign-in revision after an asynchronous wire guard yields", async () => {
  const f = setup();
  const account = await f.signIn();
  const pinned = await f.client.pinAccount(account);
  const path = "/api/mobile/v1/commands";
  await expect(
    pinned.request(path, {
      method: "POST",
      beforeSend: () => f.client.signOut(account),
    }),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(f.calls.some(({ url }) => url.endsWith(path))).toBe(false);
});

it.each([true, false, undefined])("preserves S16 capabilities through discovery and catalog restore (tour %s)", async (tour) => {
  const server = new Server("https://notes.example.test", "a".repeat(32));
  const spaceAdmin = { tour, spaces: true, membership: true, memberLookup: true, bootstrap: true, writeReceipts: true, expectedRoles: true };
  const discovery = new Discovery(async () => {
    const descriptor = server.descriptor();
    return reply(200, { ...descriptor, operations: { ...descriptor.operations, spaceAdmin } });
  }, false);
  const profile = await discovery.probe(server.issuer);
  const catalog = decodeCatalog(JSON.stringify({ version: 1, profiles: [{ profile, retired: false }], accounts: [] }));
  expect(profile.spaceTour).toBe(tour === true ? true : undefined);
  expect(catalog.profiles[0]?.profile.spaceTour).toBe(tour === true ? true : undefined);
  expect(catalog.profiles[0]?.profile.descriptor.operations.spaceAdmin).toEqual(spaceAdmin);
});

it("rejects a non-boolean space administration capability", async () => {
  const server = new Server("https://notes.example.test", "a".repeat(32));
  const discovery = new Discovery(async () => {
    const descriptor = server.descriptor();
    return reply(200, { ...descriptor, operations: { ...descriptor.operations, spaceAdmin: { tour: "true" } } });
  }, false);
  await expect(discovery.probe(server.issuer)).rejects.toMatchObject({ code: "malformed" });
});

it("does not refresh and resend a one-attempt request after the dispatch returns 401", async () => {
  const f = setup();
  const identity = await f.signIn();
  const pinned = await f.client.pinAccount(identity);
  f.server.contentStatus = () => reply(401, { error: "bad_token" });
  const callsBefore = f.calls.length;
  await expect(pinned.request(current, { method: "POST", jsonBody: "{}", singleAttempt: true })).rejects.toMatchObject({
    code: "credential_rejected",
  });
  const calls = f.calls.slice(callsBefore);
  expect(calls.filter(({ url }) => url.endsWith(current))).toHaveLength(1);
  expect(calls.filter(({ body }) => new URLSearchParams(body).get("grant_type") === "refresh_token")).toHaveLength(0);
});

it.each([
  { method: "GET", jsonBody: "{}" },
  { method: "PUT", jsonBody: "{}", body: {} },
] as const)("refuses pre-encoded JSON with incompatible request options $method", async (options) => {
  const f = setup();
  const identity = await f.signIn();
  const pinned = await f.client.pinAccount(identity);
  const callsBefore = f.calls.length;
  await expect(pinned.request(current, options)).rejects.toMatchObject({ code: "invalid_request", details: { delivery: "unsent" } });
  expect(f.calls.slice(callsBefore).filter(({ url }) => url.endsWith(current))).toHaveLength(0);
});

it.each(["short", "a".repeat(42) + "/", "a".repeat(44)])("refuses invalid backup archive IDs before any network request", async (id) => {
  const f = setup();
  const identity = await f.signIn();
  const download = await f.client.pinBackupDownload(identity);
  const callsBefore = f.calls.length;
  const beforeSend = vi.fn();
  expect(() => download(id, new AbortController().signal, beforeSend)).toThrow(
    expect.objectContaining({ code: "invalid_request", details: { delivery: "unsent" } }),
  );
  expect(beforeSend).not.toHaveBeenCalled();
  expect(f.calls).toHaveLength(callsBefore);
});
