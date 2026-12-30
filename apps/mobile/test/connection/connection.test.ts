import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConnectionClient } from "../../src/connection/client";
import type { Catalog, Credentials, CredentialVault, OwedRevocation } from "../../src/connection/credentials";
import { recoveryRemaining } from "../../src/connection/credentials";
import { Discovery } from "../../src/connection/discovery";
import { ConnectionError } from "../../src/connection/errors";
import type { WireRequest, WireResponse } from "../../src/connection/http";
import { dispatchLink } from "../../src/connection/links";
import { accountKey, type AccountIdentity, type AuthorizationOptions, type PendingAuthorization, type ProfileConnection } from "../../src/connection/types";
import { normalizeServerUrl } from "../../src/connection/urls";
import { connectionTransport } from "../../src/sync/wire";

const issuer = "https://notes.example.test/study";
const other = "https://other.example.test";
const current = "/api/mobile/v1/sessions/current";
const callback = "nibloft://oauth/callback";
const instanceId = "a".repeat(32);
const secondId = "b".repeat(32);
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (verifier: string) => createHash("sha256").update(verifier).digest("base64url"),
};

function descriptor(base = issuer, id = instanceId) {
  return {
    issuer: base,
    instanceId: id,
    contractVersion: 4,
    minContractVersion: 4,
    version: "test",
    sourceCodeUrl: "https://example.test/source",
    oauthMetadataUrl: base + "/.well-known/oauth-authorization-server",
    oauthClient: { clientId: "nibloft-ipad", redirectUris: [callback] },
    branding: { name: "Notes", logoUrl: null },
    operations: { sessions: { signIn: true, refresh: true, revoke: true } },
    pageTypes: { supported: ["document"], creatable: ["document"] },
  };
}

const reply = (status: number, data?: unknown, headers: Record<string, string> = {}): WireResponse => ({
  status,
  body: data === undefined ? "" : JSON.stringify(data),
  headers,
});

class FakeVault implements CredentialVault {
  catalog: Catalog = { profiles: [], accounts: [] };
  values = new Map<string, Credentials>();
  revocations: OwedRevocation[] = [];
  async loadRevocations() {
    return structuredClone(this.revocations);
  }
  async saveRevocations(entries: OwedRevocation[]) {
    this.revocations = structuredClone(entries);
  }
  failWrite?: (value: Credentials) => "before" | "after" | undefined;
  async loadCatalog() {
    return structuredClone(this.catalog);
  }
  async saveCatalog(catalog: Catalog) {
    this.catalog = structuredClone(catalog);
  }
  async read(key: string) {
    return structuredClone(this.values.get(key) ?? null);
  }
  async write(key: string, value: Credentials) {
    const crash = this.failWrite?.(value);
    if (crash === "before") throw new ConnectionError("storage");
    this.values.set(key, structuredClone(value));
    if (crash === "after") throw new ConnectionError("storage");
  }
  async remove(key: string) {
    this.values.delete(key);
  }
}

function fixture(contract = 4) {
  const vault = new FakeVault();
  const calls: WireRequest[] = [];
  const attempts: { token: string; id: string }[] = [];
  const durations: number[] = [];
  let now = { elapsedMs: 100_000, wallMs: 1_000_000, bootId: "a" };
  let installed = instanceId;
  let generation = 0;
  let session = 0;
  let min = contract;
  let accessDeadline = 0;
  let revoked = false;
  let loss = false;
  let networkError = false;
  let forced: ((request: WireRequest) => WireResponse | Promise<WireResponse> | undefined) | undefined;
  let previous: { token: string; id: string; at: number } | undefined;
  const tokens = () => ({
    access_token: `access_${session}_${generation}`,
    refresh_token: `refresh_${session}_${generation}`,
    token_type: "Bearer",
    expires_in: 60,
  });
  const transport = async (request: WireRequest) => {
    calls.push(request);
    const intercepted = forced?.(request);
    if (intercepted) return intercepted;
    if (networkError) throw new ConnectionError("offline");
    if (request.url === `${issuer}/api/mobile/discovery`) {
      const etag = `W/"${installed}:${min}"`;
      if (request.headers["if-none-match"] === etag) return reply(304, undefined, { etag });
      return reply(200, { ...descriptor(issuer, installed), minContractVersion: min, contractVersion: min }, { etag });
    }
    if (request.url === `${issuer}/.well-known/oauth-authorization-server`) {
      return reply(200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/api/oauth/token`,
        revocation_endpoint: `${issuer}/api/oauth/revoke`,
      });
    }
    if (request.url === `${issuer}/api/oauth/token`) {
      const form = new URLSearchParams(request.body);
      if (form.get("grant_type") === "authorization_code") {
        expect(await crypto.pkceChallenge(form.get("code_verifier")!)).toBe(form.get("code"));
        expect(form.get("redirect_uri")).toBe(callback);
        assertPublic(request);
        session++;
        revoked = false;
        generation = 0;
        accessDeadline = now.elapsedMs + 60_000;
        return reply(200, tokens());
      }
      const token = form.get("refresh_token")!;
      const id = form.get("refresh_request_id")!;
      attempts.push({ token, id });
      const inKeychain = [...vault.values.values()][0];
      if (inKeychain?.refreshToken === token) expect(inKeychain?.pendingRefresh?.requestId).toBe(id);
      if (revoked) return reply(400, { error: "invalid_grant", error_reason: "session_revoked" });
      if (token === tokens().refresh_token) {
        previous = { token, id, at: now.elapsedMs };
        generation++;
        accessDeadline = now.elapsedMs + 60_000;
        if (loss) {
          loss = false;
          throw new ConnectionError("timeout");
        }
        return reply(200, tokens());
      }
      if (token === previous?.token && id === previous.id && now.elapsedMs < previous.at + 30_000) return reply(200, tokens());
      return reply(400, { error: "invalid_grant", error_reason: "refresh_reused" });
    }
    if (request.url === `${issuer}/api/oauth/revoke`) {
      revoked = true;
      return reply(200, {});
    }
    if (request.url === `${issuer}${current}`) {
      if (revoked) return reply(401, { error: "session_revoked" });
      if (request.headers.authorization !== `Bearer ${tokens().access_token}`) return reply(401, { error: "bad_token" });
      if (accessDeadline <= now.elapsedMs) return reply(401, { error: "access_token_expired" });
      return reply(200, { user: { id: "local-user" }, session: { id: `session-${session}` } }, { etag: 'W/"session"' });
    }
    throw new Error("Unrecognised fake route");
  };
  const restart = () =>
    new ConnectionClient({
      vault,
      transport,
      crypto,
      clock: () => ({ ...now }),
      jitter: () => 0.5,
      delay: async (ms) => {
        durations.push(ms);
        now = { ...now, elapsedMs: now.elapsedMs + ms, wallMs: now.wallMs + ms };
      },
    });
  const client = restart();
  const start = async (options?: AuthorizationOptions) => client.beginAuthorization(await client.connectServer(issuer), options);
  return {
    client,
    vault,
    calls,
    attempts,
    durations,
    restart,
    start,
    signIn: async () => {
      const { handle, authorizeUrl } = await start();
      return client.completeAuthorization(handle, callbackFor(authorizeUrl));
    },
    setNetworkError(value: boolean) {
      networkError = value;
    },
    expire() {
      accessDeadline = now.elapsedMs;
    },
    revoke() {
      revoked = true;
    },
    loseResponse() {
      loss = true;
    },
    replace() {
      installed = secondId;
    },
    requireUpgrade() {
      min = 5;
    },
    advance(ms: number, wall = ms) {
      now = { ...now, elapsedMs: now.elapsedMs + ms, wallMs: now.wallMs + wall };
    },
    force(operation: typeof forced) {
      forced = operation;
    },
  };
}

function callbackFor(authorize: string, overrides: Record<string, string> = {}) {
  const url = new URL(authorize);
  return `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({ code: url.searchParams.get("code_challenge")!, state: url.searchParams.get("state")!, iss: issuer, ...overrides })}`;
}

function assertPublic(request: WireRequest) {
  expect(request.headers.authorization).toBeUndefined();
  expect(request.headers.cookie).toBeUndefined();
}

describe("discovery and canonical identity", () => {
  it.each([
    ["  HTTPS://Notes.Example.test:443/study/  ", "https://notes.example.test/study"],
    ["bücher.example.test", "https://xn--bcher-kva.example.test"],
    ["http://127.0.0.2:4001", "http://127.0.0.2:4001"],
    ["http://[::1]:4001", "http://[::1]:4001"],
  ])("normalizes %s", (input, expected) => expect(normalizeServerUrl(input, true)).toBe(expected));

  it.each([
    "http://127.0.0.1",
    "http://notes.example.test",
    "https://alice@notes.example.test",
    "https://@notes.example.test",
    "https://notes.example.test/?",
    "https://notes.example.test/#x",
    "https://notes.example.test/p%2Fq",
    "https://notes.example.test/p//q",
    "https://notes.example.test\\@other.test",
    "ftp://notes.example.test",
    "",
  ])("rejects %s", (input) => {
    expect(() => normalizeServerUrl(input)).toThrow(ConnectionError);
  });

  it.each([
    [reply(200, { contractVersion: 4, minContractVersion: 4 }), "malformed"],
    [reply(200, { contractVersion: 6, minContractVersion: 5 }), "upgrade_required"],
    [reply(200, { ...descriptor(), contractVersion: 3, minContractVersion: 3 }), "update_server"],
    [reply(200, { contractVersion: 1, minContractVersion: 0 }), "malformed"],
    [reply(200, { healthy: true }), "not_nibloft"],
    [reply(503, { error: "mobile_unavailable" }), "update_server"],
    [reply(404), "not_nibloft"],
    [{ status: 200, body: "<html>Login to Wi-Fi", headers: { "content-type": "text/html" } }, "captive_portal"],
  ])("maps discovery response to %s", async (response, code) => {
    await expect(
      new Discovery(async (request) => {
        assertPublic(request);
        return response;
      }, false).probe(issuer),
    ).rejects.toMatchObject({ code });
  });

  it("signs in and checks the account through /v1 after negotiating contract 4", async () => {
    const f = fixture();
    const connection = await f.client.connectServer(issuer);
    expect(connection.contractVersion).toBe(4);
    const identity = await f.signIn();
    await f.client.checkAccount(identity);
    const sessions = f.calls.filter(({ url }) => url.endsWith("/sessions/current"));
    expect(sessions.map(({ url }) => url)).toEqual([`${issuer}${current}`, `${issuer}${current}`]);
  });

  it("rejects contract 2 during discovery when the app supports only contract 1", async () => {
    const urls: string[] = [];
    const legacy = new Discovery(
      async ({ url }) => {
        urls.push(url);
        return reply(200, { ...descriptor(), contractVersion: 2, minContractVersion: 2 });
      },
      false,
      { contractVersion: 1, minContractVersion: 1 },
    );
    await expect(legacy.probe(issuer)).rejects.toMatchObject({ code: "upgrade_required" });
    expect(urls).toEqual([`${issuer}/api/mobile/discovery`]);
  });

  it("negotiates the highest version in the shared range and handles an old server", async () => {
    const range = { contractVersion: 3, minContractVersion: 2 };
    const discovery = new Discovery(async () => reply(200, { ...descriptor(), contractVersion: 4, minContractVersion: 1 }), false, range);
    expect(await discovery.probe(issuer)).toMatchObject({ contractVersion: 3 });
    await expect(
      new Discovery(async () => reply(200, { ...descriptor(), contractVersion: 1, minContractVersion: 1 }), false, range).probe(issuer),
    ).rejects.toMatchObject({ code: "update_server" });
    await expect(
      new Discovery(
        async ({ url }) => (url.endsWith("/health") ? reply(200, { ok: true, version: "legacy", sourceCodeUrl: "https://example.test" }) : reply(404)),
        false,
      ).probe(issuer),
    ).rejects.toMatchObject({ code: "update_server" });
  });

  it.each(["timeout", "tls", "offline"] as const)("reports %s without falling back to HTTP", async (code) => {
    const requests: string[] = [];
    const probe = new Discovery(async ({ url }) => {
      requests.push(url);
      throw new ConnectionError(code);
    }, false);
    await expect(probe.probe(issuer)).rejects.toMatchObject({ code });
    expect(requests).toEqual([`${issuer}/api/mobile/discovery`]);
  });

  it("requires confirmation for an alias, HTTP redirect and prefix change, then converges on one profile", async () => {
    const f = fixture();
    f.force(({ url }) => {
      if (url.startsWith(other)) return reply(200, descriptor());
      if (url.endsWith("/alias/api/mobile/discovery")) return reply(302, undefined, { location: `${issuer}/api/mobile/discovery` });
      if (url.startsWith("https://redirect.example.test")) return reply(308, undefined, { location: `${issuer}/api/mobile/discovery?ignored=true` });
    });
    for (const address of [other, "https://redirect.example.test", "https://notes.example.test/alias"]) {
      const before = f.calls.length;
      await expect(f.client.connectServer(address)).rejects.toMatchObject({ code: "redirect_confirmation", details: { target: issuer } });
      expect(f.calls.length).toBe(before + 1);
      assertPublic(f.calls.at(-1)!);
      expect((await f.client.connectServer(issuer)).issuer).toBe(issuer);
    }
    expect(f.client.getSnapshot().profiles).toHaveLength(1);
    expect(f.calls.filter((request) => request.headers["if-none-match"]).length).toBe(2);
  });

  it("flags a second issuer reporting the same instance ID", async () => {
    const f = fixture();
    await f.client.connectServer(issuer);
    f.force(() => reply(200, descriptor(other)));
    await expect(f.client.connectServer(other)).resolves.toMatchObject({ issuer: other });
    expect(f.client.getSnapshot().profiles.every(({ sharedInstanceId }) => sharedInstanceId)).toBe(true);
  });

  it("preserves the original identity and credentials on replacement and requires confirmation of the exact new ID", async () => {
    const f = fixture();
    const old = await f.signIn();
    f.replace();
    f.advance(60_000);
    f.calls.length = 0;
    await expect(f.client.forAccount(old).request(current)).rejects.toMatchObject({ code: "server_identity_changed", details: { instanceId: secondId } });
    expect(f.calls.every((request) => !request.headers.authorization)).toBe(true);
    expect(f.client.getSnapshot().accounts[0]).toEqual({ identity: old, state: "server_identity_changed" });
    await expect(f.client.connectServer(issuer, { acceptReplacement: "c".repeat(32) })).rejects.toMatchObject({ code: "server_identity_changed" });
    const replacement = await f.client.connectServer(issuer, { acceptReplacement: secondId });
    const { handle, authorizeUrl } = await f.client.beginAuthorization(replacement);
    const next = await f.client.completeAuthorization(handle, callbackFor(authorizeUrl));
    expect(next.userId).toBe(old.userId);
    expect(accountKey(next)).not.toBe(accountKey(old));
    expect(f.vault.values.size).toBe(2);
    await expect(f.client.forAccount(old).request(current)).rejects.toMatchObject({ code: "server_identity_changed" });
  });

  it("requires the two session flags and scopes metadata to the issuer", async () => {
    const f = fixture();
    f.force(() => reply(200, { ...descriptor(), operations: { sessions: { signIn: true } } }));
    await expect(f.client.connectServer(issuer)).rejects.toMatchObject({ code: "mobile_sign_in_unavailable" });
    f.force(({ url }) =>
      url.includes("/.well-known/")
        ? reply(200, { issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${other}/api/oauth/token` })
        : undefined,
    );
    await expect(f.start()).rejects.toMatchObject({ code: "outside_issuer" });
  });
});

describe("browser authorization", () => {
  it.each([
    ["state_mismatch", (url: string) => callbackFor(url, { state: "other" })],
    ["state_mismatch", (url: string) => callbackFor(url) + "&state=duplicate"],
    ["issuer_mismatch", (url: string) => callbackFor(url, { iss: other })],
    ["issuer_mismatch", (url: string) => callbackFor(url) + "&iss=duplicate"],
    ["callback_mismatch", (url: string) => callbackFor(url).replace("/callback?", "/another-profile?")],
    ["authorization_failed", (url: string) => callbackFor(url) + "&code=duplicate"],
    ["cancelled", () => null],
  ] as const)("rejects %s and consumes the handle", async (code, response) => {
    const f = fixture();
    const { authorizeUrl, handle } = await f.start();
    await expect(f.client.completeAuthorization(handle, response(authorizeUrl))).rejects.toMatchObject({ code });
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).rejects.toMatchObject({ code: "replayed_callback" });
    expect(f.calls.some(({ url }) => url.includes("/api/oauth/token"))).toBe(false);
  });

  it("uses S256, one-time handles and the pinned token endpoint", async () => {
    const f = fixture();
    const { authorizeUrl, handle } = await f.start();
    const params = new URL(authorizeUrl).searchParams;
    expect(params.get("state")).toMatch(/^[\w-]{43}$/);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("code_verifier")).toBeNull();
    expect(params.get("device_name")).toBe("iPad");
    expect(Object.keys(handle)).toEqual([]);
    await expect(f.client.completeAuthorization({} as PendingAuthorization, callbackFor(authorizeUrl))).rejects.toMatchObject({ code: "replayed_callback" });
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).resolves.toMatchObject({ issuer, instanceId, userId: "local-user" });
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).rejects.toMatchObject({ code: "replayed_callback" });
  });

  it("consumes denied consent as a distinct cancellation without issuing or storing credentials", async () => {
    const f = fixture();
    const { authorizeUrl, handle } = await f.start();
    const denied = callbackFor(authorizeUrl).replace(/code=[^&]+/, "error=access_denied");
    await expect(f.client.completeAuthorization(handle, denied)).rejects.toMatchObject({ code: "cancelled", details: { reason: "access_denied" } });
    await expect(f.client.completeAuthorization(handle, denied)).rejects.toMatchObject({ code: "replayed_callback" });
    expect(f.calls.some(({ url }) => url.endsWith("/token"))).toBe(false);
    expect(f.vault.values.size).toBe(0);
    expect(f.client.getSnapshot().accounts).toEqual([]);
  });

  it.each([
    { field: "user ID", expected: { userId: "previous-user" }, offline: false },
    { field: "issuer", expected: { issuer: other }, offline: false },
    { field: "instance ID", expected: { instanceId: secondId }, offline: false },
    { field: "user ID while offline during revocation", expected: { userId: "previous-user" }, offline: true },
  ])("rejects a different $field without touching either account", async ({ expected, offline }) => {
    const f = fixture();
    const actual = { issuer, instanceId, userId: "local-user" };
    const expectedAccount: AccountIdentity = { ...actual, ...expected };
    const previous = { accessToken: "previous-access", refreshToken: "previous-refresh", tokenUrl: `${issuer}/api/oauth/token` };
    f.vault.catalog.accounts.push({ identity: expectedAccount, status: "needs_sign_in" }, { identity: actual, status: "active" });
    f.vault.values.set(accountKey(actual), previous);
    const { authorizeUrl, handle } = await f.start({ expectedAccount });
    const snapshot = f.client.getSnapshot();
    const write = vi.spyOn(f.vault, "write");
    const save = vi.spyOn(f.vault, "saveCatalog");
    const remove = vi.spyOn(f.vault, "remove");
    f.force(({ url }) => {
      if (url.endsWith(current)) {
        return reply(200, { user: { id: actual.userId, name: "Other Account", email: "other@example.test", role: "administrator" }, session: { id: "1" } });
      }
      if (offline && url.endsWith("/revoke")) return Promise.reject(new ConnectionError("offline"));
    });

    const completion = f.client.completeAuthorization(handle, callbackFor(authorizeUrl));
    await expect(completion).rejects.toMatchObject({ code: "identity_mismatch" });
    await expect(completion).rejects.toHaveProperty("details", { account: { name: "Other Account", email: "other@example.test" } });
    expect(f.calls.filter(({ url }) => url.endsWith("/revoke"))).toMatchObject([
      { url: `${issuer}/api/oauth/revoke`, method: "POST", body: "token=refresh_1_0" },
    ]);
    expect(f.client.getSnapshot()).toBe(snapshot);
    expect(snapshot.accounts).toContainEqual({ identity: expectedAccount, state: "needs_sign_in" });
    expect(await f.vault.read(accountKey(expectedAccount))).toBeNull();
    expect(await f.vault.read(accountKey(actual))).toEqual(previous);
    expect(write).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("restores the same account after re-authentication", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.revoke();
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "session_revoked" });
    expect(f.client.getSnapshot().accounts).toEqual([{ identity, state: "needs_sign_in" }]);
    const { authorizeUrl, handle } = await f.start({ expectedAccount: identity });
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).resolves.toEqual(identity);
    expect(f.client.getSnapshot().accounts).toEqual([{ identity, state: "online" }]);
    expect(await f.vault.read(accountKey(identity))).toMatchObject({ refreshToken: "refresh_2_0" });
  });

  it("keeps the previous state when the Keychain rejects the sign-in write", async () => {
    const f = fixture();
    const identity = { issuer, instanceId, userId: "local-user" };
    f.vault.catalog.accounts.push({ identity, status: "needs_sign_in" });
    const { authorizeUrl, handle } = await f.start({ expectedAccount: identity });
    const catalog = structuredClone(f.vault.catalog);
    const snapshot = f.client.getSnapshot();
    f.vault.failWrite = () => "before";
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).rejects.toMatchObject({ code: "storage" });
    expect(f.client.getSnapshot()).toBe(snapshot);
    expect(f.vault.catalog).toEqual(catalog);
    expect(await f.vault.read(accountKey(identity))).toBeNull();
  });

  it.each([false, true])("reconciles an interrupted sign-in after the Keychain commit is %s", async (committed) => {
    const f = fixture();
    const identity = { issuer, instanceId, userId: "local-user" };
    const displayName = "Sample account";
    f.force(({ url }) => (url.endsWith(current) ? reply(200, { user: { id: identity.userId, name: displayName }, session: { id: "session-1" } }) : undefined));
    const { authorizeUrl, handle } = await f.start();
    const writing = Promise.withResolvers<void>();
    const write = f.vault.write.bind(f.vault);
    vi.spyOn(f.vault, "write").mockImplementationOnce(async (key, credentials) => {
      if (committed) await write(key, credentials);
      writing.resolve();
      // The first process stops here and never gets a Keychain result.
      await new Promise<void>(() => undefined);
    });
    void f.client.completeAuthorization(handle, callbackFor(authorizeUrl));
    await writing.promise;
    await expect(f.client.completeAuthorization(handle, null)).rejects.toMatchObject({ code: "replayed_callback" });
    expect(f.client.getSnapshot().accounts).toEqual([]);
    expect(f.vault.catalog.accounts).toEqual([]);
    const restarted = f.restart();
    await restarted.initialize();
    expect(restarted.getSnapshot().accounts).toEqual(committed ? [{ identity, state: "offline", displayName }] : []);
    expect(f.vault.catalog.pendingAuthorization).toBeUndefined();
    expect(f.vault.catalog.accounts).toEqual(committed ? [{ identity, status: "active", displayName }] : []);
  });

  it("does not exchange after the installation changes while the browser is open", async () => {
    const f = fixture();
    const { authorizeUrl, handle } = await f.start();
    f.replace();
    await expect(f.client.completeAuthorization(handle, callbackFor(authorizeUrl))).rejects.toMatchObject({ code: "server_identity_changed" });
    expect(f.calls.some(({ url }) => url.endsWith("/token"))).toBe(false);
  });
});

describe("account transport", () => {
  it("skips a locally expired credential and lets a normal request refresh it once", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const account = f.client.forAccount(identity);
    f.advance(60_000);
    f.calls.length = 0;

    await expect(account.request(current, { skipCredentialRefresh: true })).rejects.toMatchObject({ code: "cancelled" });
    expect(f.calls.filter(({ url }) => url.endsWith("/token") || url.endsWith(current))).toEqual([]);

    await expect(account.request(current)).resolves.toMatchObject({ status: 200 });
    expect(f.attempts).toHaveLength(1);
  });

  it("skips a refresh in flight before the vault has recorded its pending rotation", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const account = f.client.forAccount(identity);
    // Only the server knows the token has expired. Keep the old credential in the vault until the guard runs.
    f.expire();
    const journaling = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = f.vault.write.bind(f.vault);
    vi.spyOn(f.vault, "write").mockImplementation(async (key, credentials) => {
      if (credentials.pendingRefresh) {
        journaling.resolve();
        await release.promise;
      }
      await write(key, credentials);
    });
    const normal = account.request(current);
    await journaling.promise;
    const sent = f.calls.length;
    try {
      await expect(account.request(current, { skipCredentialRefresh: true, singleAttempt: true })).rejects.toMatchObject({ code: "cancelled" });
      expect(f.calls.slice(sent).filter(({ url }) => url.endsWith("/token") || url.endsWith(current))).toEqual([]);
    } finally {
      release.resolve();
      await expect(normal).resolves.toMatchObject({ status: 200 });
    }
    expect(f.attempts).toHaveLength(1);
  });

  it("returns background 401s without refreshing, invalidating, or counting rejected credentials", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const account = f.client.forAccount(identity);
    const key = accountKey(identity);
    f.expire();
    await expect(account.request(current, { skipCredentialRefresh: true })).rejects.toMatchObject({ code: "credential_rejected" });
    expect(f.attempts).toHaveLength(0);
    await expect(account.request(current)).resolves.toMatchObject({ status: 200 });
    const rotated = await f.vault.read(key);
    expect(rotated?.accessToken).toBe("access_1_1");

    f.force(({ url }) => (url.endsWith(current) ? reply(401, { error: "session_revoked" }) : undefined));
    await expect(account.request(current, { skipCredentialRefresh: true })).rejects.toMatchObject({ code: "session_revoked" });
    expect(await f.vault.read(key)).toEqual(rotated);

    f.force(({ url }) => (url.endsWith(current) ? reply(401, { error: "bad_token" }) : undefined));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(account.request(current, { skipCredentialRefresh: true })).rejects.toMatchObject({ code: "credential_rejected" });
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(account.request(current)).rejects.toMatchObject({ code: "credential_rejected" });
    }
    expect(await f.vault.read(key)).toEqual(rotated);
    expect(f.client.getSnapshot().accounts[0]?.state).toBe("online");
    expect(f.attempts).toHaveLength(1);
  });

  it("keeps the Library link wire from refreshing a locally expired credential", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const transport = connectionTransport(f.client, identity);
    const session = await transport.session();
    const path = "/api/mobile/v1/library/links";
    f.force(({ url }) =>
      url.endsWith(path)
        ? reply(200, {
            cursor: { stream: "libraryLinks", generation: instanceId, position: "a".repeat(22) + "." + "b".repeat(43) },
            changes: [],
            more: false,
            revalidating: false,
          })
        : undefined,
    );
    const signal = new AbortController().signal;
    await expect(transport.libraryLinks!.page(undefined, session, signal)).resolves.toMatchObject({ more: false });
    f.advance(60_000);
    f.calls.length = 0;
    await expect(transport.libraryLinks!.page(undefined, session, signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(f.calls.filter(({ url }) => url.endsWith("/token") || url.endsWith(path))).toEqual([]);
  });

  it("uses one refresh shared by concurrent requests and commits before returning the bearer", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    await Promise.all(Array.from({ length: 16 }, () => f.client.forAccount(identity).request(current)));
    expect(f.attempts).toHaveLength(1);
    const saved = await f.vault.read(accountKey(identity));
    expect(saved).toMatchObject({ accessToken: "access_1_1", refreshToken: "refresh_1_1" });
    expect(saved?.pendingRefresh).toBeUndefined();
  });

  it("never restores a rotated credential when sign-out wins during the refresh", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    const started = Promise.withResolvers<void>();
    const replyToRefresh = Promise.withResolvers<WireResponse>();
    f.force(({ body }) => {
      if (!body?.includes("grant_type=refresh_token")) return;
      started.resolve();
      return replyToRefresh.promise;
    });
    const request = f.client.forAccount(identity).request(current);
    const outcome = expect(request).rejects.toMatchObject({ code: "cancelled" });
    await started.promise;
    await f.client.signOut(identity);
    replyToRefresh.resolve(reply(200, { access_token: "later-access", refresh_token: "later-refresh", token_type: "Bearer", expires_in: 60 }));
    await outcome;
    expect(await f.vault.read(accountKey(identity))).toBeNull();
    expect(f.client.getSnapshot().accounts[0].state).toBe("signed_out");
    expect(f.calls.some(({ headers }) => headers.authorization === "Bearer later-access")).toBe(false);
  });

  it("allows a caller to cancel while a shared refresh is persisted for remaining callers", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    const started = Promise.withResolvers<void>();
    const allow = Promise.withResolvers<void>();
    f.force(({ body, headers }) => {
      if (headers.authorization === "Bearer updated-access") return reply(200, {});
      if (!body?.includes("grant_type=refresh_token")) return;
      started.resolve();
      return allow.promise.then(() => reply(200, { access_token: "updated-access", refresh_token: "updated", token_type: "Bearer", expires_in: 60 }));
    });
    const controller = new AbortController();
    const client = f.client.forAccount(identity);
    const request = client.request(current, { signal: controller.signal });
    const outcome = expect(request).rejects.toMatchObject({ code: "cancelled" });
    await started.promise;
    controller.abort();
    await outcome;
    allow.resolve();
    expect(await client.request(current)).toMatchObject({ status: 200 });
    expect((await f.vault.read(accountKey(identity)))?.refreshToken).toBe("updated");
  });

  it("uses the server lifetime with monotonic time and handles server-side early expiry", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.advance(0, 7 * 24 * 3600_000);
    await f.client.forAccount(identity).request(current);
    expect(f.attempts).toHaveLength(0);
    f.advance(60_000, -14 * 24 * 3600_000);
    f.calls.length = 0;
    await f.client.forAccount(identity).request(current);
    expect(f.attempts).toHaveLength(1);
    expect(f.calls.filter(({ url }) => url.endsWith(current)).map(({ headers }) => headers.authorization)).toEqual(["Bearer access_1_1"]);
  });

  it.each(["before_journal", "after_journal", "before_successor", "after_successor"] as const)("recovers a process kill at %s", async (point) => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    f.vault.failWrite = (value) => {
      if ((point === "before_journal" && value.pendingRefresh) || (point === "before_successor" && !value.pendingRefresh)) return "before";
      if ((point === "after_journal" && value.pendingRefresh) || (point === "after_successor" && !value.pendingRefresh)) return "after";
    };
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "storage" });
    const before = await f.vault.read(accountKey(identity));
    f.vault.failWrite = undefined;
    f.advance(1_000);
    const resumed = f.restart();
    await expect(resumed.forAccount(identity).request(current)).resolves.toMatchObject({ status: 200 });
    expect(f.attempts).toHaveLength(point === "before_successor" ? 2 : 1);
    if (point === "before_successor") expect(f.attempts[1]).toEqual(f.attempts[0]);
    if (point === "after_journal") expect(f.attempts[0].id).toBe(before?.pendingRefresh?.requestId);
    expect((await f.vault.read(accountKey(identity)))?.accessToken).toBe("access_1_1");
  });

  it("retries a lost reply using the same refresh token and request ID", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    f.loseResponse();
    await f.client.forAccount(identity).request(current);
    expect(f.attempts).toHaveLength(2);
    expect(f.attempts[1]).toEqual(f.attempts[0]);
  });

  it("honors a definite server throttle across relaunch without revoking an untouched credential", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    f.force(({ body }) => (body?.includes("grant_type=refresh_token") ? reply(429, { error: "too_many_requests" }, { "retry-after": "60" }) : undefined));
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "throttled" });
    const key = accountKey(identity);
    const pending = (await f.vault.read(key))!.pendingRefresh!;
    f.force(undefined);
    const restored = f.restart();
    f.advance(45_000);
    await expect(restored.forAccount(identity).request(current)).rejects.toMatchObject({ code: "throttled", details: { retryAfterMs: 15_000 } });
    expect(f.attempts).toHaveLength(0);
    f.advance(15_000);
    await expect(restored.forAccount(identity).request(current)).resolves.toMatchObject({ status: 200 });
    expect(f.attempts[0].id).toBe(pending.requestId);
  });

  it("does not extend recovery when a throttled retry follows an ambiguous response", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    f.loseResponse();
    let received = false;
    f.force(({ body }) => {
      if (!body?.includes("grant_type=refresh_token")) return;
      if (received) return reply(429, { error: "too_many_requests" }, { "retry-after": "60" });
      received = true;
    });
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "throttled" });
    f.advance(60_000);
    await expect(f.restart().forAccount(identity).request(current)).rejects.toMatchObject({ code: "needs_sign_in" });
    expect(f.attempts).toHaveLength(1);
  });

  it("does not replay a possibly consumed refresh token after the recovery deadline", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.expire();
    f.vault.failWrite = ({ pendingRefresh }) => (pendingRefresh ? undefined : "before");
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "storage" });
    f.advance(30_000, -100_000);
    await expect(f.restart().forAccount(identity).request(current)).rejects.toMatchObject({ code: "needs_sign_in" });
    expect(f.attempts).toHaveLength(1);
    expect(await f.vault.read(accountKey(identity))).toBeNull();
    expect(recoveryRemaining({ elapsedMs: 12, wallMs: 200, bootId: "x" }, { elapsedMs: 13, wallMs: 201, bootId: "y" })).toBe(0);
  });

  it.each(["session_expired", "session_revoked", "unknown_refresh_token", "refresh_reused"])("keeps identity and outbox on %s", async (reason) => {
    const f = fixture();
    const identity = await f.signIn();
    const localData = new Map([[accountKey(identity), ["pending edit"]]]);
    f.expire();
    f.force(({ url, body }) =>
      url.endsWith("/token") && body?.includes("grant_type=refresh_token") ? reply(400, { error: "invalid_grant", error_reason: reason }) : undefined,
    );
    await expect(f.client.forAccount(identity).request(current)).rejects.toBeInstanceOf(ConnectionError);
    expect(f.client.getSnapshot().accounts[0]).toEqual({ identity, state: "needs_sign_in" });
    expect(await f.vault.read(accountKey(identity))).toBeNull();
    await f.restart().initialize();
    expect(f.vault.catalog.accounts[0].identity).toEqual(identity);
    expect(localData.get(accountKey(identity))).toEqual(["pending edit"]);
  });

  it("clears revoked access credentials, preserves account identity and can sign out after reconnecting", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.revoke();
    await expect(f.client.forAccount(identity).request(current)).rejects.toMatchObject({ code: "session_revoked" });
    expect(f.attempts).toHaveLength(0);
    expect((await f.signIn()).userId).toBe(identity.userId);
    await f.client.signOut(identity);
    expect(f.client.getSnapshot().accounts[0]).toEqual({ identity, state: "signed_out" });
    expect(await f.vault.read(accountKey(identity))).toBeNull();
  });

  it("blocks cross-origin, prefix escapes and every redirect with no second bearer request", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.calls.length = 0;
    const client = f.client.forAccount(identity);
    for (const path of [`${other}${current}`, `https://notes.example.test/study-else${current}`, "/../private", "/%252e%252e/private"]) {
      await expect(client.request(path)).rejects.toBeInstanceOf(ConnectionError);
    }
    expect(f.calls).toEqual([]);
    for (const status of [301, 302, 303, 307, 308]) {
      for (const location of [other, "https://notes.example.test/outside", `${issuer}/same-prefix`]) {
        f.force(({ url }) => (url.endsWith(current) ? reply(status, undefined, { location }) : undefined));
        await expect(client.request(current)).rejects.toMatchObject({ code: "redirect_blocked" });
      }
    }
    expect(f.calls.filter(({ url }) => url !== `${issuer}${current}` && !url.endsWith("/discovery"))).toEqual([]);
    expect(f.calls.every(({ headers }) => !headers.cookie)).toBe(true);
  });

  it("keeps conditional requests, REST errors and upgrade signals typed", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const bound = f.client.forAccount(identity);
    f.force(({ headers, url }) =>
      url.endsWith(current) && headers["if-none-match"] === 'W/"session"' ? reply(304, undefined, { etag: 'W/"session"' }) : undefined,
    );
    await expect(bound.request(current, { ifNoneMatch: 'W/"session"' })).resolves.toEqual({ status: 304, etag: 'W/"session"', notModified: true });
    f.force(({ headers, url }) =>
      url.endsWith(current) && headers["if-match"] === '"lock"' ? reply(423, { error: "locked", message: "not surfaced" }) : undefined,
    );
    await expect(bound.request(current, { method: "PATCH", ifMatch: '"lock"' })).rejects.toMatchObject({ code: "locked" });
    f.requireUpgrade();
    f.advance(60_000);
    f.calls.length = 0;
    await expect(bound.request(current)).rejects.toMatchObject({ code: "upgrade_required" });
    expect(f.calls.every((request) => !request.headers.authorization)).toBe(true);
    expect(f.client.getSnapshot().accounts[0].state).toBe("upgrade_required");
  });

  it("retries read failures with bounded backoff, honors Retry-After and never retries a write", async () => {
    const f = fixture();
    const identity = await f.signIn();
    const bound = f.client.forAccount(identity);
    let failures = 0;
    f.force(({ url }) => (url.endsWith(current) && failures++ < 2 ? reply(429, {}, { "retry-after": "1" }) : undefined));
    await expect(bound.request(current)).resolves.toMatchObject({ status: 200 });
    expect(f.durations).toEqual([1000, 1000]);
    f.calls.length = 0;
    f.force(({ url }) => (url.endsWith(current) ? reply(503) : undefined));
    await expect(bound.request(current, { method: "POST", body: { edit: 1 } })).rejects.toMatchObject({ code: "server_error" });
    expect(f.calls.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("uses the selected instance for offline detection and cancels without sending a bearer", async () => {
    const f = fixture();
    const identity = await f.signIn();
    f.setNetworkError(true);
    const oldCalls = f.calls.length;
    const bound = f.client.forAccount(identity);
    await expect(bound.request(current)).rejects.toMatchObject({ code: "offline" });
    expect(f.client.getSnapshot().accounts[0].state).toBe("offline");
    const abort = new AbortController();
    abort.abort();
    const beforeCancellation = f.calls.length;
    await expect(bound.request(current, { signal: abort.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(f.calls).toHaveLength(beforeCancellation);
    expect(f.calls.slice(oldCalls).every(({ url }) => url === `${issuer}${current}`)).toBe(true);
  });
});

describe("link dispatch", () => {
  const root = "https://notes.example.test";
  const profile = { issuer, instanceId, descriptor: descriptor(), contractVersion: 4 };
  const profiles: ProfileConnection[] = [
    { profile, state: "online" },
    { profile: { ...profile, issuer: root, instanceId: secondId }, state: "online" },
  ];
  const first: AccountIdentity = { issuer, instanceId, userId: "alice" };
  const second = { ...first, userId: "bob" };
  const rootAccount = { issuer: root, instanceId: secondId, userId: "alice" };
  const accounts = [first, rootAccount].map((identity) => ({ identity, state: "offline" as const }));

  it.each([
    [`${issuer}/page/42`, "account", first],
    [`nibloft://open?url=${encodeURIComponent(`${issuer}/page/42`)}`, "account", first],
    [`${root}/study-else/page/42`, "account", rootAccount],
    [`${other}/page/42`, "add_server", undefined],
    ["nibloft://oauth/callback?code=unused", "none", undefined],
    ["nibloft://open?url=javascript%3Aalert%281%29", "none", undefined],
    ["https://nibloft.com/ipad/callback?code=unused", "none", undefined],
  ])("routes %s", (url, kind, expected) => {
    const result = dispatchLink(url, profiles, accounts);
    expect(result.kind).toBe(kind);
    if (result.kind === "account") expect(result.account).toEqual(expected);
  });

  it("asks for account choice on ambiguity and blocks attachment to a replaced instance", () => {
    expect(dispatchLink(`${issuer}/page/42`, profiles, [...accounts, { identity: second, state: "online" }])).toMatchObject({
      kind: "ambiguous",
      accounts: [first, second],
    });
    expect(dispatchLink(`${issuer}/page/42`, [{ profile, state: "server_identity_changed" }, profiles[1]], accounts)).toMatchObject({
      kind: "select_account",
      issuer,
    });
  });
});
