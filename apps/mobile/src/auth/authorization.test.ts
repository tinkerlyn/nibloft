import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionClient } from "../connection/client";
import type { Catalog, Credentials, CredentialVault, OwedRevocation } from "../connection/credentials";
import { ConnectionError, type ConnectionErrorCode } from "../connection/errors";
import type { WireResponse, WireTransport } from "../connection/http";
import { accountKey, DEFAULT_REDIRECT_URI as SCHEME_CALLBACK, HOSTED_ISSUER, type ServerProfile } from "../connection/types";
import { CATALOGUES, LOCALES } from "../reuse/i18n";
import { allowsCustomScheme, AuthorizationFlow, type AuthBrowser } from "./authorization";
import { authErrorMessage } from "./messages";

const httpsCallback = "https://nibloft.com/ipad/callback";
const owner = Symbol("first window");
const otherWindow = Symbol("second window");

function profile(issuer: string, instanceId: string, redirectUris = [SCHEME_CALLBACK, httpsCallback]): ServerProfile {
  return {
    issuer,
    instanceId,
    contractVersion: 1,
    descriptor: {
      issuer,
      instanceId,
      contractVersion: 1,
      minContractVersion: 1,
      version: "1.0.0",
      oauthMetadataUrl: issuer + "/.well-known/oauth-authorization-server",
      oauthClient: { clientId: "nibloft-ipad", redirectUris },
      sourceCodeUrl: "https://example.test/source",
      branding: { name: "Nibloft", logoUrl: null },
      operations: { sessions: { signIn: true, refresh: true, revoke: true } },
      pageTypes: { supported: [], creatable: [] },
    },
  };
}

const selected = profile(HOSTED_ISSUER, "a".repeat(32));
const alternate = profile("https://elsewhere.example", "b".repeat(32), [SCHEME_CALLBACK]);
const person = { issuer: selected.issuer, instanceId: selected.instanceId, userId: "member" };
const wrongPerson = { ...person, userId: "another-member" };
const display = { name: "Another member", email: "other@example.test" };
const start = { owner, source: { address: selected.issuer }, accounts: [], anchorTag: 20 };
const reauth = { ...start, source: { profile: selected, expectedAccount: person }, accounts: [person] };

const reply = (status: number, body?: unknown, headers: Record<string, string> = {}): WireResponse => ({
  status,
  body: body === undefined ? "" : JSON.stringify(body),
  headers,
});

function callbackFor(authorizeUrl: string) {
  const authorize = new URL(authorizeUrl);
  return new URL(
    authorize.searchParams.get("redirect_uri") +
      "?" +
      new URLSearchParams({
        state: authorize.searchParams.get("state")!,
        iss: authorize.origin + authorize.pathname.replace(/\/oauth\/authorize$/, ""),
        code: authorize.searchParams.get("code_challenge")!,
      }),
  );
}

function setup(claimed: string | null = null, debug = false, profiles = [selected, alternate], allowCustomScheme = true) {
  const credentials = new Map<string, Credentials>();
  let catalog: Catalog = { profiles: [], accounts: [] };
  let queued: OwedRevocation[] = [];
  const vault: CredentialVault = {
    async loadCatalog() {
      return structuredClone(catalog);
    },
    async saveCatalog(data) {
      catalog = structuredClone(data);
    },
    async read(key) {
      return structuredClone(credentials.get(key) ?? null);
    },
    async write(key, data) {
      credentials.set(key, structuredClone(data));
    },
    async remove(key) {
      credentials.delete(key);
    },
    async loadRevocations() {
      return structuredClone(queued);
    },
    async saveRevocations(entries) {
      queued = structuredClone(entries);
    },
  };

  let currentUser = { id: person.userId, name: "Member", email: "member@example.test" };
  let beforeGrant: (() => Promise<void>) | undefined;
  let grants = 0;
  const passwordAnswers: WireResponse[] = [];
  const passwordRequests: { path: string; body: Record<string, unknown> }[] = [];
  const revoked: string[] = [];
  const transport = vi.fn<WireTransport>(async (request) => {
    const server = profiles.find(({ issuer }) => request.url.startsWith(issuer + "/"));
    if (!server) throw new Error("Unexpected test transport origin");
    switch (request.url.slice(server.issuer.length)) {
      case "/api/mobile/discovery":
        return reply(200, server.descriptor);
      case "/.well-known/oauth-authorization-server":
        return reply(200, {
          issuer: server.issuer,
          authorization_endpoint: server.issuer + "/oauth/authorize",
          token_endpoint: server.issuer + "/api/oauth/token",
          revocation_endpoint: server.issuer + "/api/oauth/revoke",
        });
      case "/api/oauth/token": {
        const form = new URLSearchParams(request.body);
        const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
        if (form.get("code") !== challenge) return reply(400, { error: "invalid_grant" });
        await beforeGrant?.();
        grants++;
        return reply(200, { access_token: "access-" + grants, refresh_token: "refresh-" + grants, token_type: "Bearer", expires_in: 60 });
      }
      case "/api/mobile/v1/sessions/password":
      case "/api/mobile/v1/sessions/password/two-factor": {
        passwordRequests.push({ path: request.url.slice(server.issuer.length), body: JSON.parse(request.body!) });
        const answer = passwordAnswers.shift();
        if (answer) return answer;
        grants++;
        return reply(200, { access_token: "access-" + grants, refresh_token: "refresh-" + grants, token_type: "Bearer", expires_in: 60 });
      }
      case "/api/mobile/v1/sessions/current":
        return reply(200, { user: currentUser, session: { id: "session-" + grants } });
      case "/api/oauth/revoke":
        revoked.push(new URLSearchParams(request.body).get("token")!);
        return reply(200);
      default:
        return reply(404);
    }
  });

  const connection = new ConnectionClient({
    vault,
    transport,
    allowLoopbackHttp: debug,
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (verifier) => createHash("sha256").update(verifier).digest("base64url"),
    },
    clock: () => ({ elapsedMs: 1_000, wallMs: 1_700_000_000_000, bootId: "test" }),
  });
  const realBegin = connection.beginAuthorization.bind(connection);
  const connect = vi.spyOn(connection, "connectServer");
  const begin = vi.spyOn(connection, "beginAuthorization");
  const complete = vi.spyOn(connection, "completeAuthorization");
  const browser = {
    acquire: vi.fn<AuthBrowser["acquire"]>(async () => "reservation"),
    start: vi.fn<AuthBrowser["start"]>(async (_id, url) => callbackFor(url).href),
    cancelBrowser: vi.fn<AuthBrowser["cancelBrowser"]>(async () => {}),
    cancel: vi.fn<AuthBrowser["cancel"]>(async () => true),
    beginExchange: vi.fn<AuthBrowser["beginExchange"]>(async () => true),
    release: vi.fn<AuthBrowser["release"]>(async () => {}),
    bringForward: vi.fn<AuthBrowser["bringForward"]>(async () => true),
  };
  return {
    flow: new AuthorizationFlow(connection, browser, claimed, { appVersion: "0.1.0", allowLoopbackHttp: debug, allowCustomScheme }),
    connection,
    browser,
    connect,
    begin,
    complete,
    credentials,
    revoked,
    transport,
    passwordAnswers,
    passwordRequests,
    useWrongUser() {
      currentUser = { id: wrongPerson.userId, ...display };
    },
    useExpectedUser() {
      currentUser = { id: person.userId, name: "Member", email: "member@example.test" };
    },
    holdGrant(wait: () => Promise<void>) {
      beforeGrant = wait;
    },
    alterAuthorizeUrl(alter: (url: string) => string) {
      begin.mockImplementationOnce(async (...args) => {
        const result = await realBegin(...args);
        return { ...result, authorizeUrl: alter(result.authorizeUrl) };
      });
    },
    async pendingHandle() {
      return (await begin.mock.results.at(-1)?.value)?.handle;
    },
  };
}

// There is no confirmation step any more: a server without password sign-in goes straight to the browser.
async function startConfirmed(flow: AuthorizationFlow, input: Parameters<AuthorizationFlow["start"]>[0] = start) {
  const result = await flow.start(input);
  if (!result) throw new Error("Expected the browser flow, not the app's own form");
  return result;
}

async function differentIdentity() {
  const fixture = setup();
  await startConfirmed(fixture.flow);
  const previous = fixture.credentials.get(accountKey(person));
  fixture.useWrongUser();
  expect(await startConfirmed(fixture.flow, reauth)).toEqual({ kind: "identityMismatch", profile: selected, expected: person, received: display });
  expect(fixture.begin).toHaveBeenLastCalledWith(selected, {
    redirectUri: SCHEME_CALLBACK,
    appVersion: "0.1.0",
    expectedAccount: person,
  });
  expect(fixture.credentials.get(accountKey(person))).toEqual(previous);
  expect(fixture.credentials.has(accountKey(wrongPerson))).toBe(false);
  expect(fixture.revoked).toContain("refresh-2");
  return fixture;
}

describe("browser sign-in", () => {
  it("goes straight to a private browser session for a server without password sign-in and grants a real C01 session", async () => {
    const { flow, begin, browser, connection, credentials } = setup();
    const result = flow.start({ ...start, source: { address: " HTTPS://APP.NIBLOFT.COM/ " } });
    expect(await result).toEqual({ kind: "signedIn", account: person });
    expect(begin).toHaveBeenCalledOnce();
    expect(browser.start).toHaveBeenCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
    expect(connection.getSnapshot().accounts).toEqual([{ identity: person, state: "online", displayName: "Member" }]);
    expect(credentials.get(accountKey(person))).toMatchObject({ refreshToken: "refresh-1" });
  });

  it.each([
    ["different origin", (url: string) => url.replace(HOSTED_ISSUER, alternate.issuer)],
    ["different scheme", (url: string) => url.replace("https:", "http:")],
    ["different redirect", (url: string) => url.replace(encodeURIComponent(SCHEME_CALLBACK), encodeURIComponent(httpsCallback))],
    ["duplicate redirect", (url: string) => url + "&redirect_uri=" + encodeURIComponent(SCHEME_CALLBACK)],
    ["fragment", (url: string) => url + "#fragment"],
  ])("rejects a configured authorization URL with a %s", async (_label, alter) => {
    const { flow, complete, browser, alterAuthorizeUrl, pendingHandle } = setup();
    alterAuthorizeUrl(alter);
    expect(await startConfirmed(flow)).toEqual({ kind: "error", code: "authorize_configuration" });
    expect(browser.start).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith(await pendingHandle(), null);
  });

  it.each([
    ["/team/a/oauth/authorize", true],
    ["/team/ab/oauth/authorize", false],
    ["/team/a/%2e%2e/oauth/authorize", false],
    ["/team/a/%2Felsewhere", false],
  ])("enforces an issuer's path boundary for %s", async (path, allowed) => {
    const scoped = profile("https://server.example/team/a", selected.instanceId);
    const { flow, browser, alterAuthorizeUrl } = setup(null, false, [scoped]);
    alterAuthorizeUrl((url) => new URL(url).origin + path + new URL(url).search);
    const result = await startConfirmed(flow, { ...start, source: { address: scoped.issuer } });
    expect(result.kind).toEqual(allowed ? "signedIn" : "error");
    expect(browser.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it.each([
    [false, "http://localhost:5173", false],
    [true, "http://localhost:5173", true],
    [true, "http://non-loopback.example", false],
  ])("limits HTTP authorization to debug loopback (%s, %s)", async (debug, issuer, allowed) => {
    const { flow, browser } = setup(null, debug, [profile(issuer, selected.instanceId)]);
    await startConfirmed(flow, { ...start, source: { address: issuer } });
    expect(browser.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it.each(["state_mismatch", "issuer_mismatch", "callback_mismatch", "replayed_callback"])("forwards the unchanged callback and reports %s", async (code) => {
    const { flow, connection, complete, browser, pendingHandle } = setup();
    let received: string;
    browser.start.mockImplementationOnce(async (_id, authorize) => {
      const url = callbackFor(authorize);
      url.searchParams.set("extra", "/");
      if (code === "state_mismatch") url.searchParams.set("state", "unmatched");
      if (code === "issuer_mismatch") url.searchParams.set("iss", alternate.issuer);
      if (code === "callback_mismatch") url.pathname = "/wrong-path";
      if (code === "replayed_callback") await connection.completeAuthorization((await pendingHandle())!, null).catch(() => undefined);
      received = url.href;
      return received;
    });
    expect(await startConfirmed(flow)).toEqual({ kind: "error", code });
    expect(complete).toHaveBeenLastCalledWith(await pendingHandle(), received!);
    expect(authErrorMessage(code)).not.toBe(authErrorMessage("unknown"));
  });

  it("treats a C01 consent decline like browser cancellation", async () => {
    const { flow, complete, browser, credentials } = setup();
    browser.start.mockImplementationOnce(async (_id, authorize) => {
      const url = callbackFor(authorize);
      url.searchParams.delete("code");
      url.searchParams.set("error", "access_denied");
      return url.href;
    });
    expect(await startConfirmed(flow)).toEqual({ kind: "cancelled" });
    await expect(complete.mock.results[0]?.value).rejects.toMatchObject({ code: "cancelled", details: { reason: "access_denied" } });
    expect(credentials.size).toBe(0);
  });

  it.each(["cancelled", "browser_busy"])("discards the C01 handle after a native %s", async (code) => {
    const { flow, complete, browser, pendingHandle } = setup();
    browser.start.mockRejectedValueOnce(Object.assign(new Error("Fixture browser response"), { code }));
    expect(await startConfirmed(flow)).toEqual(code === "cancelled" ? { kind: "cancelled" } : { kind: "error", code });
    expect(complete).toHaveBeenCalledWith(await pendingHandle(), null);
    expect(browser.release).toHaveBeenCalledWith("reservation");
  });

  it("uses the installed HTTPS redirect only when advertised by the selected server", async () => {
    const { flow, browser, begin } = setup(httpsCallback);
    await startConfirmed(flow);
    expect(begin).toHaveBeenLastCalledWith(selected, { redirectUri: httpsCallback, appVersion: "0.1.0" });
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), httpsCallback, true);
    await startConfirmed(flow, { ...start, source: { address: alternate.issuer } });
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
  });

  it.each([[{ ...person, issuer: alternate.issuer }], [{ ...person, instanceId: alternate.instanceId }], [person], [undefined]])(
    "always uses a private browser session, so iOS asks no sign-in question and no earlier browser sign-in approves the iPad (%#)",
    async (account) => {
      const { flow, browser } = setup();
      await startConfirmed(flow, { ...start, accounts: account ? [account] : [] });
      expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
    },
  );

  it("probes only the explicitly confirmed redirect target", async () => {
    const { flow, connect, browser, transport } = setup();
    transport.mockResolvedValueOnce(reply(302, undefined, { location: alternate.issuer + "/api/mobile/discovery" }));
    expect(await flow.start({ ...start, source: { address: "https://alias.example" } })).toEqual({ kind: "confirmRedirect", origin: alternate.issuer });
    expect(browser.start).not.toHaveBeenCalled();
    await startConfirmed(flow, { ...start, source: { address: alternate.issuer } });
    expect(connect).toHaveBeenLastCalledWith(alternate.issuer, { signal: expect.any(AbortSignal) });
  });

  it("only accepts a replacement after an explicit choice and signs in to a separate account", async () => {
    const servers = [selected];
    const { flow, connection, credentials, connect, begin, browser, revoked } = setup(null, false, servers);
    await startConfirmed(flow);
    const previous = credentials.get(accountKey(person));
    const replacement = profile(selected.issuer, "c".repeat(32));
    const newPerson = { ...person, instanceId: replacement.instanceId };
    servers[0] = replacement;
    const expected = { kind: "confirmReplacement", issuer: selected.issuer, instanceId: replacement.instanceId };

    expect(await flow.start(start)).toEqual(expected);
    expect(flow.chooseReplacement(otherWindow, 21, [person])).toBeUndefined();
    flow.clear(owner);
    expect(flow.chooseReplacement(owner, 20, [person])).toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connection.getSnapshot().profiles.map(({ profile: saved }) => saved.instanceId)).toEqual([selected.instanceId]);
    expect(browser.start).toHaveBeenCalledTimes(1);

    expect(await flow.start(start)).toEqual(expected);
    const attempt = flow.chooseReplacement(owner, 20, [person]);
    expect(await attempt).toEqual({ kind: "signedIn", account: newPerson });
    expect(connect).toHaveBeenLastCalledWith(selected.issuer, { signal: expect.any(AbortSignal), acceptReplacement: replacement.instanceId });
    expect(browser.start).toHaveBeenCalledTimes(2);
    expect(begin).toHaveBeenLastCalledWith(replacement, { redirectUri: SCHEME_CALLBACK, appVersion: "0.1.0" });
    expect(connection.getSnapshot().accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ identity: person, state: "server_identity_changed" }),
        expect.objectContaining({ identity: newPerson, state: "online" }),
      ]),
    );
    expect(credentials.get(accountKey(person))).toEqual(previous);
    expect(credentials.get(accountKey(newPerson))).toMatchObject({ refreshToken: "refresh-2" });
    expect(revoked).toEqual([]);
  });

  it("asks again if the replacement changes before acceptance", async () => {
    const servers = [selected];
    const { flow, browser } = setup(null, false, servers);
    await startConfirmed(flow);
    servers[0] = profile(selected.issuer, "c".repeat(32));
    expect(await flow.start(start)).toMatchObject({ kind: "confirmReplacement", instanceId: servers[0].instanceId });
    servers[0] = profile(selected.issuer, "d".repeat(32));
    expect(await flow.chooseReplacement(owner, 20, [person])).toMatchObject({
      kind: "confirmReplacement",
      instanceId: servers[0].instanceId,
    });
    expect(browser.start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["invalid_url", reply(200)],
    ["not_nibloft", reply(404)],
    ["update_server", reply(503, { error: "mobile_unavailable" })],
    ["upgrade_required", reply(426)],
    ["tls", new ConnectionError("tls")],
    ["offline", new ConnectionError("offline")],
  ] as const)("gives a specific message for %s", async (code: ConnectionErrorCode, response) => {
    const { flow, transport, browser } = setup();
    if (response instanceof ConnectionError) transport.mockRejectedValueOnce(response);
    else transport.mockResolvedValueOnce(response);
    const input = code === "invalid_url" ? { ...start, source: { address: "https://user@notes.example" } } : start;
    expect(await flow.start(input)).toEqual({ kind: "error", code });
    expect(authErrorMessage(code)).not.toBe(authErrorMessage("unknown"));
    expect(browser.start).not.toHaveBeenCalled();
  });
});

const passwordServer: ServerProfile = (() => {
  const base = profile("https://notes.example", "e".repeat(32));
  return { ...base, descriptor: { ...base.descriptor, operations: { sessions: { signIn: true, refresh: true, revoke: true, password: true } } } };
})();
const notesPerson = { issuer: passwordServer.issuer, instanceId: passwordServer.instanceId, userId: person.userId };
const notesStart = { ...start, source: { address: passwordServer.issuer } };

describe("password sign-in in the app's own form", () => {
  it("shows the form without opening the browser, then signs in with one request", async () => {
    const { flow, browser, connection, credentials, passwordRequests } = setup(null, false, [passwordServer]);
    expect(await flow.start(notesStart)).toBeUndefined();
    expect(flow.getState(owner)).toEqual({ kind: "credentials", profile: expect.objectContaining({ issuer: passwordServer.issuer }) });
    expect(browser.acquire).not.toHaveBeenCalled();

    const done = await flow.submitPassword(owner, " Member@Example.test ", "secret password");
    expect(done).toEqual({ kind: "signedIn", account: notesPerson });
    expect(flow.getState(owner)).toEqual({ kind: "signedIn", account: notesPerson });
    expect(passwordRequests).toEqual([
      {
        path: "/api/mobile/v1/sessions/password",
        body: {
          clientId: "nibloft-ipad",
          email: "member@example.test",
          password: "secret password",
          device: { deviceName: "iPad", platform: "iPadOS", appVersion: "0.1.0" },
        },
      },
    ]);
    expect(browser.acquire).not.toHaveBeenCalled();
    expect(connection.getSnapshot().accounts).toEqual([{ identity: notesPerson, state: "online", displayName: "Member" }]);
    expect(credentials.get(accountKey(notesPerson))).toMatchObject({ refreshToken: "refresh-1", tokenUrl: passwordServer.issuer + "/api/oauth/token" });
  });

  it.each([
    [reply(401, { error: "bad_credentials" }), "bad_credentials"],
    [reply(403, { error: "disabled" }), "disabled"],
    [reply(403, { error: "sso_only" }), "sso_only"],
    [reply(403, { error: "guests_off" }), "guests_off"],
    [reply(429, { error: "too_many_requests" }), "throttled"],
  ])("keeps the form with a clear message for %#", async (answer, code) => {
    const { flow, credentials, passwordAnswers } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    passwordAnswers.push(answer);
    expect(await flow.submitPassword(owner, "member@example.test", "wrong")).toMatchObject({ kind: "credentials", error: code });
    expect(authErrorMessage(code)).not.toBe(authErrorMessage("unknown"));
    expect(credentials.size).toBe(0);
  });

  it("refuses an empty or malformed email before sending anything", async () => {
    const { flow, passwordRequests } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    expect(await flow.submitPassword(owner, "not an email", "secret")).toMatchObject({ kind: "credentials", error: "invalid_request" });
    expect(passwordRequests).toEqual([]);
  });

  it("asks for the authenticator code, keeps the challenge after a wrong one and signs in", async () => {
    const { flow, passwordAnswers, passwordRequests, credentials } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    const challenge = "c".repeat(43);
    passwordAnswers.push(reply(200, { twoFactorRequired: true, challenge, expiresIn: 600 }), reply(401, { error: "bad_code" }));
    expect(await flow.submitPassword(owner, "member@example.test", "secret")).toMatchObject({ kind: "code" });
    expect(await flow.submitCode(owner, "000000")).toMatchObject({ kind: "code", error: "bad_code" });
    expect(await flow.submitCode(owner, " 123456 ")).toEqual({ kind: "signedIn", account: notesPerson });
    expect(passwordRequests.slice(1).map(({ path, body }) => [path, body.challenge, body.code])).toEqual([
      ["/api/mobile/v1/sessions/password/two-factor", challenge, "000000"],
      ["/api/mobile/v1/sessions/password/two-factor", challenge, "123456"],
    ]);
    expect(credentials.has(accountKey(notesPerson))).toBe(true);
  });

  it("goes back to the password when the challenge expires, and on request", async () => {
    const { flow, passwordAnswers } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    passwordAnswers.push(reply(200, { twoFactorRequired: true, challenge: "c".repeat(43) }), reply(401, { error: "challenge_expired" }));
    await flow.submitPassword(owner, "member@example.test", "secret");
    expect(await flow.submitCode(owner, "123456")).toMatchObject({ kind: "credentials", error: "challenge_expired" });
    passwordAnswers.push(reply(200, { twoFactorRequired: true, challenge: "d".repeat(43) }));
    await flow.submitPassword(owner, "member@example.test", "secret");
    flow.backToCredentials(owner);
    expect(flow.getState(owner)).toMatchObject({ kind: "credentials" });
    expect(flow.getState(owner)).not.toHaveProperty("error");
  });

  it("offers the browser as another option, always in a private session", async () => {
    const { flow, browser, begin } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    expect(await flow.useBrowser(owner, 20, [])).toEqual({ kind: "signedIn", account: notesPerson });
    expect(begin).toHaveBeenCalledOnce();
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
  });

  it("stores nothing and revokes the new session when reauthentication signs in to another account", async () => {
    const fixture = setup(null, false, [passwordServer]);
    await fixture.flow.start(notesStart);
    await fixture.flow.submitPassword(owner, "member@example.test", "secret");
    const previous = fixture.credentials.get(accountKey(notesPerson));
    fixture.useWrongUser();
    await fixture.flow.start({ ...start, source: { profile: passwordServer, expectedAccount: notesPerson }, accounts: [notesPerson] });
    expect(fixture.flow.getState(owner)).toMatchObject({ kind: "credentials", expectedAccount: notesPerson });
    expect(await fixture.flow.submitPassword(owner, "other@example.test", "secret")).toMatchObject({
      kind: "identityMismatch",
      expected: notesPerson,
      received: display,
    });
    expect(fixture.credentials.get(accountKey(notesPerson))).toEqual(previous);
    expect(fixture.credentials.has(accountKey({ ...notesPerson, userId: wrongPerson.userId }))).toBe(false);
    expect(fixture.revoked).toContain("refresh-2");
  });

  it("returns a cancelled attempt to the form without a message", async () => {
    const { flow, transport } = setup(null, false, [passwordServer]);
    await flow.start(notesStart);
    const sending = Promise.withResolvers<void>();
    transport.mockImplementationOnce(async (request) => {
      if (!request.url.endsWith("/api/mobile/discovery")) throw new Error("Expected the discovery revalidation first");
      sending.resolve();
      return new Promise((_resolve, reject) => request.signal!.addEventListener("abort", () => reject(new ConnectionError("cancelled")), { once: true }));
    });
    const attempt = flow.submitPassword(owner, "member@example.test", "secret");
    await sending.promise;
    expect(flow.getState(owner)).toEqual({ kind: "busy", phase: "signingIn" });
    expect(flow.getState(otherWindow)).toEqual({ kind: "otherWindow", cancellable: true });
    await flow.cancel();
    expect(await attempt).toEqual({ kind: "credentials", profile: expect.anything(), error: undefined });
  });
});

describe("sign-in callback configuration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses only the claimed HTTPS callback in a release build by default", async () => {
    vi.stubEnv("EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME", undefined);
    const allowed = allowsCustomScheme(false);
    expect(allowed).toBe(false);
    const { flow, begin, browser } = setup(httpsCallback, false, [selected, alternate], allowed);
    expect((await startConfirmed(flow)).kind).toBe("signedIn");
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), httpsCallback, true);
    expect(await flow.start({ ...start, source: { address: alternate.issuer } })).toEqual({ kind: "error", code: "unsupported_callback" });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(browser.start).toHaveBeenCalledTimes(1);
    const coldStart = setup(httpsCallback, false, [selected], allowed).flow;
    expect(await coldStart.receiveCallback(SCHEME_CALLBACK + "?state=unused", true)).toBe("handled");
    expect(coldStart.getIncoming()).toBeUndefined();
  });

  it.each([
    ["development", true, undefined],
    ["a free-team build", false, "true"],
  ] as const)("uses the advertised custom scheme in %s", async (_mode, development, setting) => {
    vi.stubEnv("EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME", setting);
    const { flow, browser } = setup(null, development, [selected], allowsCustomScheme(development));
    expect((await startConfirmed(flow)).kind).toBe("signedIn");
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
  });

  it("shows a clear error before opening the browser when the server turns the custom scheme off", async () => {
    const profiles = [selected];
    const { flow, begin, browser } = setup(null, false, profiles);
    expect((await startConfirmed(flow)).kind).toBe("signedIn");
    profiles[0] = profile(selected.issuer, selected.instanceId, [httpsCallback]);
    for (const attempt of [start, reauth]) {
      expect(await flow.start(attempt)).toEqual({ kind: "error", code: "custom_scheme_unavailable" });
      expect(authErrorMessage("custom_scheme_unavailable")).toBe("This server does not allow sign-in through the Nibloft app link.");
    }
    expect(begin).toHaveBeenCalledTimes(1);
    expect(browser.start).toHaveBeenCalledTimes(1);
  });
});

describe("reauthentication", () => {
  it("passes the expected identity again when retrying, with a private browser", async () => {
    const { flow, browser, begin, credentials, useExpectedUser } = await differentIdentity();
    useExpectedUser();
    const attempt = flow.chooseMismatch(owner, "retry", 20, [person]);
    expect(await attempt).toEqual({ kind: "signedIn", account: person });
    expect(begin).toHaveBeenLastCalledWith(selected, expect.objectContaining({ expectedAccount: person }));
    expect(browser.start).toHaveBeenLastCalledWith("reservation", expect.any(String), SCHEME_CALLBACK, true);
    expect([...credentials.keys()]).toEqual([accountKey(person)]);
  });

  it("requires a fresh ordinary sign-in before storing the different account", async () => {
    const { flow, browser, begin, credentials } = await differentIdentity();
    expect(credentials.has(accountKey(wrongPerson))).toBe(false);
    const attempt = flow.chooseMismatch(owner, "add", 20, [person]);
    expect(await attempt).toEqual({ kind: "signedIn", account: wrongPerson });
    expect(browser.start).toHaveBeenCalledTimes(3);
    expect(begin.mock.lastCall?.[1]).not.toHaveProperty("expectedAccount");
    expect([...credentials.keys()]).toEqual([accountKey(person), accountKey(wrongPerson)]);
  });

  it("dismisses a mismatch without starting another browser or keeping a session for the wrong account", async () => {
    const { flow, begin, credentials } = await differentIdentity();
    flow.clear(owner);
    expect(flow.getState(owner)).toEqual({ kind: "idle" });
    expect(begin).toHaveBeenCalledTimes(2);
    expect([...credentials.keys()]).toEqual([accountKey(person)]);
  });

  it("rejects a pinned profile for a replaced instance", async () => {
    const { flow, begin } = setup();
    expect(await flow.start({ ...reauth, source: { ...reauth.source, profile: { ...selected, instanceId: alternate.instanceId } } })).toEqual({
      kind: "error",
      code: "reauth_server_changed",
    });
    expect(begin).not.toHaveBeenCalled();
  });
});

describe("callback links", () => {
  it.each([
    "nibloft://oauth/callback.evil?state=unused",
    "nibloft://oauth/callback/../x?state=unused",
    "NIBLOFT://oauth/callback?state=unused",
    "nibloft://user@oauth/callback?state=unused",
    "nibloft://oauth/callbackx",
    "https://evil.example/ipad/callback?state=unused",
    "https://nibloft.com.evil.example/ipad/callback?state=unused",
    "https://nibloft.com/ipad/callback/x?state=unused",
  ])("leaves a different callback address to the link dispatcher (%s)", async (url) => {
    const { flow, complete } = setup(httpsCallback);
    expect(await flow.receiveCallback(url)).toBe("unrelated");
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([SCHEME_CALLBACK, SCHEME_CALLBACK + "?state=unused&code=sample", SCHEME_CALLBACK + "?state=one&state=two", SCHEME_CALLBACK + "?state=one#fragment"])(
    "ignores an unknown callback during a warm launch (%s)",
    async (url) => {
      const { flow, complete } = setup();
      expect(await flow.receiveCallback(url)).toBe("handled");
      expect(flow.getState(owner)).toEqual({ kind: "idle" });
      expect(flow.getIncoming()).toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it("shows interrupted sign-in after a cold launch with no pending authorization", async () => {
    const { flow, complete } = setup();
    expect(await flow.receiveCallback(SCHEME_CALLBACK + "?state=unused&code=sample", true)).toBe("showSignIn");
    flow.claimIncoming(owner);
    expect(flow.getState(owner)).toEqual({ kind: "error", code: "interrupted" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps the existing decision and success states when a callback has no match", async () => {
    const { flow } = await differentIdentity();
    const decision = flow.getState(owner);
    expect(await flow.receiveCallback(SCHEME_CALLBACK + "?state=unsolicited")).toBe("handled");
    expect(flow.getState(owner)).toBe(decision);
    await startConfirmed(flow);
    const success = flow.getState(owner);
    expect(await flow.receiveCallback(SCHEME_CALLBACK)).toBe("handled");
    expect(flow.getState(owner)).toBe(success);
  });

  it("delivers the exact live callback to C01 and ignores another profile's pending authorization", async () => {
    const { flow, connection, complete, browser, pendingHandle } = setup();
    const other = await connection.beginAuthorization(await connection.connectServer(alternate.issuer));
    const browserStarted = Promise.withResolvers<string>();
    const sheet = Promise.withResolvers<string>();
    browser.start.mockImplementationOnce((_id, authorize) => {
      browserStarted.resolve(callbackFor(authorize).href);
      return sheet.promise;
    });
    const attempt = startConfirmed(flow);
    const activeCallback = await browserStarted.promise;
    expect(await flow.receiveCallback(callbackFor(other.authorizeUrl).href)).toBe("handled");
    expect(complete).not.toHaveBeenCalled();
    expect(await flow.receiveCallback(activeCallback)).toBe("handled");
    expect(await attempt).toEqual({ kind: "signedIn", account: person });
    expect(browser.cancelBrowser).toHaveBeenCalledWith("reservation");
    expect(complete).toHaveBeenCalledExactlyOnceWith(await pendingHandle(), activeCallback);
    sheet.reject(new Error("Fixture browser closed"));
  });

  it("ignores the live state on the other installed redirect and leaves the browser open", async () => {
    const { flow, complete, browser } = setup(httpsCallback);
    const browserStarted = Promise.withResolvers<string>();
    const sheet = Promise.withResolvers<string>();
    browser.start.mockImplementationOnce((_id, authorize) => {
      browserStarted.resolve(callbackFor(authorize).href);
      return sheet.promise;
    });
    const attempt = startConfirmed(flow);
    const activeCallback = await browserStarted.promise;
    const wrongRedirect = SCHEME_CALLBACK + new URL(activeCallback).search;
    try {
      expect(await flow.receiveCallback(wrongRedirect)).toBe("handled");
      expect(browser.cancelBrowser).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(await flow.receiveCallback(activeCallback)).toBe("handled");
      expect(await attempt).toEqual({ kind: "signedIn", account: person });
    } finally {
      sheet.resolve(activeCallback);
    }
  });
});

describe("window coordination", () => {
  it("offers a second window a way to bring forward or cancel the live sign-in", async () => {
    const { flow, begin, browser } = setup();
    browser.start.mockImplementationOnce(() => new Promise<string>(() => {}));
    const first = flow.start(start);
    await vi.waitFor(() => expect(browser.start).toHaveBeenCalled());
    expect(flow.getState(otherWindow)).toEqual({ kind: "otherWindow", cancellable: true });
    expect(await flow.start({ ...start, owner: otherWindow })).toEqual({ kind: "error", code: "browser_busy" });
    expect(await flow.bringForward()).toBe(true);
    expect(browser.bringForward).toHaveBeenCalledWith("reservation");
    await flow.cancel();
    expect(await first).toEqual({ kind: "cancelled" });
    expect(browser.cancel).toHaveBeenCalledWith("reservation");
    expect(begin).toHaveBeenCalledOnce();
    expect(flow.getState(otherWindow)).toEqual({ kind: "idle" });
    expect(await startConfirmed(flow)).toEqual({ kind: "signedIn", account: person });
    expect(flow.getState(otherWindow)).toEqual({ kind: "idle" });
  });

  it("projects native activity in a different runtime without displaying its result", async () => {
    const { flow, browser, connect } = setup();
    flow.observe({ id: "another-runtime", cancelled: false, finishing: false });
    expect(flow.getState(owner)).toEqual({ kind: "otherWindow", cancellable: true });
    expect(await flow.start(start)).toEqual({ kind: "error", code: "browser_busy" });
    expect(connect).not.toHaveBeenCalled();
    await flow.cancel();
    expect(browser.cancel).toHaveBeenCalledWith("another-runtime");
    flow.observe({ id: "another-runtime", cancelled: true, finishing: false });
    expect(flow.getState(owner)).toEqual({ kind: "otherWindow", cancellable: false });
    flow.observe({ id: null, cancelled: false, finishing: false });
    expect(flow.getState(owner)).toEqual({ kind: "idle" });
  });

  it("aborts C01 discovery and keeps the browser closed when the owner cancels", async () => {
    const { flow, browser, transport } = setup();
    const probing = Promise.withResolvers<AbortSignal>();
    transport.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener("abort", () => reject(new ConnectionError("cancelled")), { once: true });
          probing.resolve(signal!);
        }),
    );
    const attempt = flow.start(start);
    const signal = await probing.promise;
    await flow.cancel();
    expect(signal.aborted).toBe(true);
    expect(await attempt).toEqual({ kind: "cancelled" });
    expect(browser.start).not.toHaveBeenCalled();
  });

  it("keeps the reservation until a C01 token exchange finishes", async () => {
    const { flow, browser, holdGrant } = setup();
    const exchanging = Promise.withResolvers<void>();
    const exchange = Promise.withResolvers<void>();
    holdGrant(() => {
      exchanging.resolve();
      return exchange.promise;
    });
    const attempt = startConfirmed(flow);
    await exchanging.promise;
    expect(flow.getState(otherWindow)).toEqual({ kind: "otherWindow", cancellable: false });
    await flow.cancel();
    expect(browser.cancel).not.toHaveBeenCalled();
    expect(browser.release).not.toHaveBeenCalled();
    exchange.resolve();
    expect(await attempt).toEqual({ kind: "signedIn", account: person });
    expect(browser.release).toHaveBeenCalledWith("reservation");
  });
});

describe("sign-in translations", () => {
  const keys = Object.keys(CATALOGUES.en).filter((key) => key.startsWith("mobileAuth."));
  it.each(LOCALES)("provides every sign-in message in %s", (locale) => {
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(CATALOGUES[locale]).toHaveProperty([key], expect.stringMatching(/\S/));
    }
  });
});
