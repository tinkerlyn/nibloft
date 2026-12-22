import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import type { IncomingHttpHeaders, RequestListener } from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outboundRequest } from "../../src/net.js";
import { makeCertificates } from "./certificates.js";
import { APP_ORIGIN, ISSUER_ORIGIN, startInterop, type Interop } from "./server.js";

// Each test starts a server on a new database: a second or two, more on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PASSWORD = "synthetic-admin-password";
const CLIENT = { id: "interop-client", secret: "synthetic-client-secret" };
const nativeFetch = globalThis.fetch;

let dir: string;
let fixture: Interop | undefined;
let issuer: https.Server | undefined;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "i"));
  fixture = await startInterop(dir);
});
afterEach(async () => {
  await stopIssuer();
  await fixture?.close();
  fixture = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: () => any;
}

/** An independent client: nothing but HTTPS over the socket, with the certificate checked. */
function call(method: string, url: string, opts: { headers?: Record<string, string>; body?: unknown; ca?: string; servername?: string } = {}): Promise<Answer> {
  const body = opts.body === undefined || Buffer.isBuffer(opts.body) ? opts.body : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        socketPath: fixture!.paths.appSocket,
        method,
        path: url,
        headers: { host: "shared.signup.test", ...(body === undefined ? {} : { "content-type": "application/json" }), ...opts.headers },
        servername: opts.servername ?? "shared.signup.test",
        ca: opts.ca ?? fs.readFileSync(fixture!.paths.ca, "utf8"),
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode!, headers: res.headers, body: bytes, json: () => JSON.parse(bytes.toString()) });
        });
      },
    );
    req.on("error", reject);
    req.end(body as Buffer | string | undefined);
  });
}

async function setup() {
  const res = await call("POST", "/api/setup", { body: { name: "Admin", email: "admin@example.test", password: PASSWORD, locale: "en" } });
  expect(res.status, res.body.toString()).toBe(200);
  const cookie = res.headers["set-cookie"]!.find((c) => c.startsWith("nibloft_session="))!;
  return { id: res.json().user.id as string, cookie, headers: { cookie: cookie.split(";")[0]!, origin: APP_ORIGIN } };
}

const configureSso = (headers: Record<string, string>) =>
  call("PUT", "/api/admin/sso", {
    headers,
    body: { label: "Test issuer", issuer: ISSUER_ORIGIN, clientId: CLIENT.id, clientSecret: CLIENT.secret, linkByEmail: true },
  });

async function startIssuer(listener: RequestListener, certificates = path.dirname(fixture!.paths.issuerKey)) {
  const read = (name: string) => fs.readFileSync(path.join(certificates, name));
  issuer = https.createServer({ cert: read("issuer.crt"), key: read("issuer.key") }, listener);
  await new Promise<void>((resolve) => issuer!.listen(fixture!.paths.issuerSocket, resolve));
}
async function stopIssuer() {
  issuer?.closeAllConnections();
  if (issuer) await new Promise((resolve) => issuer!.close(resolve));
  issuer = undefined;
}

const discovery = (changes: object = {}) => ({
  issuer: ISSUER_ORIGIN,
  authorization_endpoint: `${ISSUER_ORIGIN}/authorize`,
  token_endpoint: `${ISSUER_ORIGIN}/token`,
  jwks_uri: `${ISSUER_ORIGIN}/keys`,
  ...changes,
});

/** Issues one code, for the sign-in Nibloft asked for in `authorizeUrl`. */
async function realIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const seen: string[] = [];
  let grant: { nonce: string; challenge: string; code: string };
  await startIssuer(async (req, res) => {
    seen.push(`${req.method} ${req.headers.host}${req.url}`);
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/openid-configuration") return json(200, discovery());
    if (req.url === "/keys") return json(200, { keys: [jwk] });
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (form.get("code") !== grant.code || form.get("client_secret") !== CLIENT.secret || challenge !== grant.challenge)
      return json(400, { error: "invalid_grant" });
    const claims = { nonce: grant.nonce, email: "admin@example.test", email_verified: true, auth_time: Math.floor(Date.now() / 1000) };
    const token = new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(ISSUER_ORIGIN).setAudience(CLIENT.id).setSubject("Subject-1");
    json(200, { token_type: "Bearer", access_token: "unused", id_token: await token.setIssuedAt().setExpirationTime("5m").sign(privateKey) });
  });
  return {
    seen,
    authorize(authorizeUrl: string) {
      const query = new URL(authorizeUrl).searchParams;
      grant = { nonce: query.get("nonce")!, challenge: query.get("code_challenge")!, code: randomBytes(16).toString("hex") };
      return `/api/auth/sso/callback?${new URLSearchParams({ code: grant.code, state: query.get("state")! })}`;
    },
  };
}

it("carries setup, machine discovery and a policy's life through the socket unchanged", async () => {
  expect((await call("GET", "/api/setup")).json()).toMatchObject({ needsSetup: true, mail: false, sso: null });
  const admin = await setup();
  expect(admin.cookie).toMatch(/; HttpOnly; Secure; SameSite=Lax/);
  expect((await call("PUT", "/api/admin/settings", { headers: { ...admin.headers, origin: "https://elsewhere.test" }, body: {} })).status).toBe(403);

  const issued = await call("POST", "/api/admin/machine-keys", {
    headers: admin.headers,
    body: { name: "Interop", scope: { kind: "instance" }, actions: ["policy:read", "policy:write"], expiresInDays: 1 },
  });
  const bearer = { authorization: `Bearer ${issued.json().secret}` };
  const instance = await call("GET", "/api/machine/v1/instance", { headers: bearer });
  expect(instance.status).toBe(200);
  expect(instance.headers["cache-control"]).toBe("no-store");
  expect(instance.json()).toMatchObject({ api: { version: 1 }, version: "0.2.0", instanceId: expect.stringMatching(/^[0-9a-f]{32}$/) });

  const policy = "/api/machine/v1/instance/policy";
  expect((await call("GET", policy, { headers: bearer })).headers.etag).toBe('"0"');
  const patch = () =>
    call("PATCH", policy, {
      headers: { ...bearer, "if-match": '"0"', "idempotency-key": "policy-1" },
      body: { limits: { storageBytes: 1024 }, reason: "Été" },
    });
  const [first, replay] = [await patch(), await patch()];
  expect([first.status, first.headers.etag, first.headers["idempotent-replayed"]]).toEqual([200, '"1"', undefined]);
  expect([replay.status, replay.headers.etag, replay.headers["idempotent-replayed"]]).toEqual([200, '"1"', "true"]);
  expect(replay.body).toEqual(first.body);
  expect((await call("PATCH", policy, { headers: { ...bearer, "if-match": '"0"' }, body: { limits: { storageBytes: 1 } } })).status).toBe(412);

  const gone = await call("DELETE", "/api/machine/v1/key", { headers: bearer });
  expect([gone.status, gone.body.length]).toEqual([204, 0]);
  expect((await call("GET", policy, { headers: bearer })).status).toBe(401);
});

it("carries binary bodies byte for byte, and answers HEAD without a body", async () => {
  const { headers } = await setup();
  const image = fs.readFileSync(path.join(import.meta.dirname, "../fixtures/invoice.png"));
  const boundary = "interop-boundary";
  const part = `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="invoice.png"\r\ncontent-type: image/png\r\n\r\n`;
  const spaces = (await call("GET", "/api/workspaces", { headers })).json().workspaces;
  const page = (await call("POST", "/api/pages", { headers, body: { workspaceId: spaces[0].id, title: "Files", parentId: null } })).json().page;
  const uploaded = await call("POST", `/api/pages/${page.id}/attachments`, {
    headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat([Buffer.from(part), image, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
  expect(uploaded.status, uploaded.body.toString()).toBeLessThan(300);
  const url = `/api/attachments/${uploaded.json().attachment.id}`;
  const download = await call("GET", url, { headers });
  expect(download.status).toBe(200);
  expect(download.body.equals(image)).toBe(true);
  const head = await call("HEAD", "/api/health");
  expect([head.status, head.body.length]).toEqual([200, 0]);
});

it("captures mail privately, for reserved addresses only", async () => {
  const { headers } = await setup();
  expect(fs.readdirSync(fixture!.paths.mail)).toEqual([]);
  const smtp = { host: "smtp.example.test", port: 587, security: "starttls", user: "interop", password: "synthetic-smtp-password" };
  expect((await call("PUT", "/api/admin/mail", { headers, body: { provider: "smtp", from: "Nibloft <nibloft@example.test>", smtp } })).status).toBe(200);
  expect((await call("POST", "/api/auth/forgot", { body: { email: "admin@example.test" } })).status).toBe(200);
  expect(fs.readdirSync(fixture!.paths.mail)).toEqual(["000001.json"]);
  const file = path.join(fixture!.paths.mail, "000001.json");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const mail = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(mail).toMatchObject({ to: "admin@example.test", from: "Nibloft <nibloft@example.test>" });
  const token = /https:\/\/shared\.signup\.test\/reset\/(\S+)/.exec(mail.text)![1];
  expect((await call("POST", "/api/auth/reset", { body: { token, password: "another-synthetic-password" } })).status).toBe(200);

  const signedIn = await call("POST", "/api/auth/login", { body: { email: "admin@example.test", password: "another-synthetic-password" } });
  const cookie = signedIn.headers["set-cookie"]![0]!.split(";")[0]!;
  for (const to of ["someone@nibloft.com", "someone@example.test.nibloft.com"]) {
    expect((await call("POST", "/api/admin/mail/test", { headers: { cookie }, body: { to } })).status).not.toBe(200);
  }
  expect(fs.readdirSync(fixture!.paths.mail)).toEqual(["000001.json"]);
});

it("answers the documented mail, reset and sign-in requests the documented way", async () => {
  const { headers } = await setup();
  const email = "admin@example.test";
  const forgot = (address: string) => call("POST", "/api/auth/forgot", { body: { email: address } });
  expect([(await forgot(email)).json().error, (await forgot("nobody@example.test")).json().error]).toEqual(["mail_off", "mail_off"]);

  // The smallest SMTP settings, and what the server fills in.
  const saveMail = (smtp: object) => call("PUT", "/api/admin/mail", { headers, body: { provider: "smtp", from: "nibloft@example.test", smtp } });
  const minimum = {
    provider: "smtp",
    from: "nibloft@example.test",
    smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" },
    hasSecret: false,
  };
  expect((await saveMail({ host: "smtp.example.test" })).json()).toEqual({ settings: minimum });
  expect((await saveMail({ host: "smtp.example.test", user: "u", password: "synthetic" })).json().settings.hasSecret).toBe(true);
  // A password left out is the saved one, for the same host, port, security and user only. A refused save changes nothing.
  expect((await saveMail({ host: "smtp.example.test", user: "u" })).json().settings.hasSecret).toBe(true);
  const saved = (await call("GET", "/api/admin/mail", { headers })).json();
  for (const change of [{ host: "other.example.test" }, { port: 2525 }, { security: "none" }, { user: "v" }]) {
    const refused = await saveMail({ host: "smtp.example.test", user: "u", ...change });
    expect([refused.status, refused.json().error]).toEqual([400, "invalid_input"]);
  }
  expect((await call("GET", "/api/admin/mail", { headers })).json()).toEqual(saved);
  expect((await saveMail({ host: "other.example.test", user: "u", password: "synthetic-2" })).json().settings.hasSecret).toBe(true);
  expect((await saveMail({ host: "smtp.example.test" })).json().settings.hasSecret).toBe(false);
  expect((await call("PUT", "/api/admin/mail", { headers, body: { provider: "smtp", from: "nibloft@example.test" } })).json().error).toBe("invalid_input");

  const [known, unknown] = [await forgot(email), await forgot("nobody@example.test")];
  expect([known.status, known.json()]).toEqual([200, { ok: true }]);
  expect([unknown.status, unknown.json()]).toEqual([200, { ok: true }]);
  expect(fs.readdirSync(fixture!.paths.mail)).toHaveLength(1);
  const mail = JSON.parse(fs.readFileSync(path.join(fixture!.paths.mail, "000001.json"), "utf8"));
  const [, token] = /https:\/\/shared\.signup\.test\/reset\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(mail.text)!;
  expect(mail.html).toContain(`href="${APP_ORIGIN}/reset/${token}"`);
  expect((await call("GET", `/api/auth/reset/${token}`)).json()).toEqual({ email });
  const reset = (password: string, origin = APP_ORIGIN) => call("POST", "/api/auth/reset", { headers: { origin }, body: { token, password } });
  expect((await reset("another-synthetic-password", "https://elsewhere.test")).json().error).toBe("bad_origin");
  expect((await reset("short")).json().error).toBe("invalid_input");
  const done = await reset("another-synthetic-password");
  expect([done.status, done.json(), done.headers["set-cookie"]]).toEqual([200, { ok: true }, undefined]);
  const spent = await reset("another-synthetic-password");
  expect([spent.status, spent.json().error]).toEqual([404, "invalid_link"]);
  expect((await call("GET", "/api/auth/me", { headers })).status).toBe(401);

  const login = (address: string, password: string) => call("POST", "/api/auth/login", { body: { email: address, password } });
  const [wrong, nobody] = [await login(email, PASSWORD), await login("nobody@example.test", PASSWORD)];
  expect([wrong.status, wrong.json().error]).toEqual([401, "bad_credentials"]);
  expect([nobody.status, nobody.json()]).toEqual([401, wrong.json()]);
  const signedIn = await login(email, "another-synthetic-password");
  expect(signedIn.json()).toMatchObject({ user: { email, role: "admin", twoFactor: false } });
  expect(signedIn.headers["set-cookie"]!.find((c) => c.startsWith("nibloft_session="))).toMatch(/; Path=\/; .*HttpOnly; Secure; SameSite=Lax/);

  // Two kinds of 429: this one, per address, says when to try again.
  let limited = await login(email, PASSWORD);
  for (let i = 0; limited.status !== 429 && i < 10; i++) limited = await login(email, PASSWORD);
  expect([limited.status, limited.json().error]).toEqual([429, "request_error"]);
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
});

it("keeps, resets and reports SSO settings as documented", async () => {
  const { headers } = await setup();
  const save = async (body: object) => (await call("PUT", "/api/admin/sso", { headers, body })).json();
  const required = { label: "Test issuer", issuer: `${ISSUER_ORIGIN}/`, clientId: CLIENT.id };
  expect((await call("GET", "/api/admin/sso", { headers })).json()).toEqual({ settings: null });
  expect((await call("GET", "/api/auth/sso/link", { headers })).json()).toBeNull();
  expect((await save(required)).error).toBe("invalid_input");
  const defaults = {
    label: "Test issuer",
    issuer: ISSUER_ORIGIN,
    clientId: CLIENT.id,
    signup: "invited",
    signupRole: "member",
    domains: [],
    linkByEmail: false,
    trustProviderEmail: false,
    passwordLogin: true,
    sessionHours: 12,
    deviceSessionHours: null,
    hasSecret: true,
    redirectUri: `${APP_ORIGIN}/api/auth/sso/callback`,
    scim: { url: `${APP_ORIGIN}/api/scim/v2`, enabled: false },
  };
  // Strict linking: false, though the default is true.
  expect(await save({ ...required, clientSecret: CLIENT.secret })).toEqual({ settings: defaults });

  const status = async () => (await call("GET", "/api/auth/sso/link", { headers })).json();
  const before = await status();
  expect(before).toEqual({
    provider: { label: "Test issuer", issuer: ISSUER_ORIGIN, revision: expect.any(String) },
    linked: false,
    localSession: true,
    twoFactor: false,
    review: null,
  });
  // Only the secret and the iPad limit survive being left out, and any save makes a new revision.
  await save({ ...required, sessionHours: 2, deviceSessionHours: 24, signup: "anyone" });
  expect((await save(required)).settings).toEqual({ ...defaults, deviceSessionHours: 24 });
  expect((await status()).provider.revision).not.toBe(before.provider.revision);
  expect((await save({ ...required, clientId: "another-client" })).error).toBe("invalid_input");
  expect((await save({ ...required, signup: "domains" })).error).toBe("invalid_input");

  const start = (body: object) => call("POST", "/api/auth/sso/link/start", { headers, body });
  const stale = await start({ password: PASSWORD, revision: before.provider.revision });
  expect([stale.status, stale.json().error]).toEqual([409, "sso_link_expired"]);
  const { revision } = (await status()).provider;
  const wrong = await start({ password: "not-the-password", revision });
  expect([wrong.status, wrong.json().error]).toEqual([400, "bad_password"]);
  // Nothing listens on the issuer's socket.
  const unreachable = await start({ password: PASSWORD, revision });
  expect([unreachable.status, unreachable.json().error]).toEqual([502, "sso_unreachable"]);
  const callback = async (query: string, sent = {}) => (await call("GET", `/api/auth/sso/callback?${query}`, { headers: sent })).headers.location;
  expect(await callback("error=access_denied")).toBe("/login?sso_error=denied");
  expect(await callback("code=x&state=x")).toBe("/login?sso_error=expired");
  expect(await callback("code=x&state=link.x", headers)).toBe("/account/security?ssoLink=failed");
});

it("approves an iPad sign-in with the documented fields and exchanges its code once", async () => {
  const { headers } = await setup();
  const { issuer, oauthClient } = (await call("GET", "/api/mobile/discovery")).json();
  expect({ issuer, oauthClient }).toEqual({
    issuer: APP_ORIGIN,
    oauthClient: { clientId: "nibloft-ipad", redirectUris: ["https://nibloft.com/ipad/callback"] },
  });
  const redirectUri = oauthClient.redirectUris[0];
  const verifier = randomBytes(32).toString("base64url");
  const body = {
    clientId: oauthClient.clientId,
    redirectUri,
    responseType: "code",
    codeChallengeMethod: "S256",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    state: "synthetic+state",
    deviceName: "Study iPad",
    decision: "allow",
  };
  const authorize = (changes: object = {}, sent: Record<string, string> = headers) =>
    call("POST", "/api/mobile/v1/sessions/authorize", { headers: sent, body: { ...body, ...changes } });
  const refusal = async (answer: Promise<Answer>) => [(await answer).status, (await answer).json().error];
  expect(await refusal(authorize({}, {}))).toEqual([401, "unauthorized"]);
  expect(await refusal(authorize({}, { ...headers, origin: "https://elsewhere.test" }))).toEqual([403, "bad_origin"]);
  expect(await refusal(authorize({}, { ...headers, "content-type": "text/plain" }))).toEqual([415, "invalid_input"]);
  expect(await refusal(authorize({ deviceName: undefined }))).toEqual([400, "invalid_input"]);
  // The desktop app's client and return address belong to its own endpoint.
  expect(await refusal(authorize({ clientId: "nibloft-desktop" }))).toEqual([400, "invalid_input"]);
  expect(await refusal(authorize({ redirectUri: "http://127.0.0.1:49152/callback" }))).toEqual([404, "not_found"]);

  const denied = new URL((await authorize({ decision: "deny" })).json().redirectUrl);
  expect(Object.fromEntries(denied.searchParams)).toEqual({ state: body.state, iss: issuer, error: "access_denied" });
  const allowed = await authorize();
  expect([allowed.status, allowed.headers["cache-control"], Object.keys(allowed.json())]).toEqual([200, "no-store", ["redirectUrl"]]);
  const url = new URL(allowed.json().redirectUrl);
  expect(url.origin + url.pathname).toBe(redirectUri);
  expect(Object.fromEntries(url.searchParams)).toEqual({ state: body.state, iss: issuer, code: expect.any(String) });
  const form = {
    grant_type: "authorization_code",
    client_id: body.clientId,
    code: url.searchParams.get("code")!,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  };
  const exchange = () =>
    call("POST", "/api/oauth/token", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: Buffer.from(new URLSearchParams(form).toString()),
    });
  const tokens = (await exchange()).json();
  expect(tokens).toEqual({ access_token: expect.any(String), token_type: "Bearer", expires_in: 720, refresh_token: expect.any(String) });
  const current = await call("GET", "/api/mobile/v1/sessions/current", { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(current.json().session).toMatchObject({ clientId: "nibloft-ipad", deviceName: "Study iPad" });
  expect(await refusal(authorize({}, { authorization: `Bearer ${tokens.access_token}` }))).toEqual([403, "mobile_route_not_allowed"]);
  expect((await exchange()).json()).toMatchObject({ error: "invalid_grant", error_reason: "code_reused" });
});

it("links an identity with the issuer on the other socket, under strict linking", async () => {
  const admin = await setup();
  const provider = await realIssuer();
  const saved = await configureSso(admin.headers);
  // Strict linking wins over what the client asked for.
  expect(saved.json().settings).toMatchObject({ linkByEmail: false, redirectUri: `${APP_ORIGIN}/api/auth/sso/callback` });

  // A matching verified address alone never links.
  const start = await call("GET", "/api/auth/sso/start");
  expect(start.status).toBe(302);
  const state = start.headers["set-cookie"]![0]!.split(";")[0]!;
  const refused = await call("GET", provider.authorize(start.headers.location!), { headers: { cookie: state } });
  expect(refused.headers.location).toBe("/login?sso_error=not_linked");

  const { revision } = (await call("GET", "/api/auth/sso/link", { headers: admin.headers })).json().provider;
  const link = await call("POST", "/api/auth/sso/link/start", { headers: admin.headers, body: { password: PASSWORD, revision } });
  expect(link.status, link.body.toString()).toBe(200);
  const back = await call("GET", provider.authorize(link.json().url), { headers: admin.headers });
  expect(back.headers.location).toBe("/account/security?ssoLink=review");
  const { review } = (await call("GET", "/api/auth/sso/link", { headers: admin.headers })).json();
  expect(review).toEqual({
    confirmation: expect.stringMatching(/^[\w-]{43}$/),
    issuer: ISSUER_ORIGIN,
    subject: "Subject-1",
    email: "admin@example.test",
    expiresAt: expect.any(Number),
  });
  const { confirmation } = review;
  expect((await call("POST", "/api/auth/sso/link/confirm", { headers: admin.headers, body: { confirmation, accept: true } })).status).toBe(200);

  const key = await call("POST", "/api/admin/machine-keys", {
    headers: admin.headers,
    body: { name: "Identity", scope: { kind: "account", id: admin.id }, actions: ["accounts:identity-check"] },
  });
  const check = await call("POST", `/api/machine/v1/accounts/${admin.id}/identity-check`, {
    headers: { authorization: `Bearer ${key.json().secret}` },
    body: { issuer: ISSUER_ORIGIN, subject: "Subject-1", clientId: CLIENT.id },
  });
  expect(check.json()).toEqual({ matched: true });
  const host = new URL(ISSUER_ORIGIN).host;
  expect(new Set(provider.seen)).toEqual(new Set([`GET ${host}/.well-known/openid-configuration`, `POST ${host}/token`, `GET ${host}/keys`]));
});

it("refuses a client that expects another authority or name, and requests for another host", async () => {
  const other = path.join(dir, "other");
  makeCertificates(other, { app: "shared.signup.test" });
  await expect(call("GET", "/api/health", { ca: fs.readFileSync(path.join(other, "ca.crt"), "utf8") })).rejects.toMatchObject({
    code: expect.stringMatching(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_SIGNATURE_FAILURE/),
  });
  await expect(call("GET", "/api/health", { servername: "elsewhere.test" })).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  expect((await call("GET", "/api/health", { headers: { host: "elsewhere.test" } })).status).toBe(421);
});

it("refuses an issuer from another authority or under another name", async () => {
  const { headers } = await setup();
  await configureSso(headers);
  const wrongAuthority = path.join(dir, "wrong-ca");
  makeCertificates(wrongAuthority, { issuer: "id.console.example.test" });
  let asked = 0;
  const answer: RequestListener = (_req, res) => (asked++, res.end(JSON.stringify(discovery())));
  await startIssuer(answer, wrongAuthority);
  expect((await call("GET", "/api/auth/sso/start")).json().error).toBe("sso_unreachable");
  await stopIssuer();

  // The app's own certificate: the right authority, the wrong name.
  const wrongName = path.join(dir, "wrong-name");
  fs.mkdirSync(wrongName);
  const tls = path.dirname(fixture!.paths.issuerKey);
  for (const kind of ["crt", "key"]) fs.copyFileSync(path.join(tls, `app.${kind}`), path.join(wrongName, `issuer.${kind}`));
  await startIssuer(answer, wrongName);
  expect((await call("GET", "/api/auth/sso/start")).json().error).toBe("sso_unreachable");
  expect(asked).toBe(0);
  await stopIssuer();

  await startIssuer(answer);
  expect((await call("GET", "/api/auth/sso/start")).status).toBe(302);
  expect(asked).toBe(1);
});

it("lets nothing out but the issuer's discovery, token and key requests", async () => {
  const refused = /refused by the interoperability fixture/;
  let document = discovery({ jwks_uri: "https://keys.example.test/keys" });
  const seen: string[] = [];
  await startIssuer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === "/moved/.well-known/openid-configuration") return res.writeHead(302, { location: "https://elsewhere.test/" }).end();
    res.end(JSON.stringify(document));
  });
  const token = `${ISSUER_ORIGIN}/token`;
  await expect(fetch(token, { method: "POST" })).rejects.toThrow(refused);
  expect((await fetch(`${ISSUER_ORIGIN}/.well-known/openid-configuration`)).status).toBe(200);
  expect((await fetch(token, { method: "POST", body: "a=1" })).status).toBe(200);
  expect((await fetch(`${ISSUER_ORIGIN}/moved/.well-known/openid-configuration`)).status).toBe(302);
  for (const url of [
    `${ISSUER_ORIGIN}/`,
    `${ISSUER_ORIGIN}/.well-known/openid-configuration?x=1`,
    token,
    `${ISSUER_ORIGIN}/keys`,
    "https://keys.example.test/keys",
    "http://id.console.example.test/.well-known/openid-configuration",
    "https://id.console.example.test:8443/.well-known/openid-configuration",
    "https://api.github.com/",
  ]) {
    await expect(fetch(url), url).rejects.toThrow(refused);
  }
  expect(seen).toEqual(["GET /.well-known/openid-configuration", "POST /token", "GET /moved/.well-known/openid-configuration"]);
  document = discovery();
  await fetch(`${ISSUER_ORIGIN}/.well-known/openid-configuration`);
  expect((await fetch(`${ISSUER_ORIGIN}/keys`)).status).toBe(200);

  // Below fetch: the server's other clients, plain sockets, names and datagrams.
  await expect(nativeFetch("https://example.test/")).rejects.toMatchObject({ cause: { message: expect.stringMatching(refused) } });
  await expect(outboundRequest("http://127.0.0.1:9/", { allowPrivate: true })).rejects.toThrow(refused);
  await expect(new Promise((_, reject) => net.connect(9, "127.0.0.1").on("error", reject))).rejects.toThrow(refused);
  await expect(new Promise((_, reject) => net.connect(path.join(dir, "other.sock")).on("error", reject))).rejects.toThrow(refused);
  await expect(new Promise((_, reject) => dns.lookup("example.test", reject))).rejects.toThrow(refused);
  await expect(dns.promises.resolve("example.test")).rejects.toThrow(refused);
  const socket = dgram.createSocket("udp4");
  expect(() => socket.send("x", 9, "127.0.0.1")).toThrow(refused);
  socket.close();
});

it("keeps its files to their owner and says nothing secret in ready.json", async () => {
  await configureSso((await setup()).headers);
  const walk = (folder: string): string[] =>
    fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => [path.join(folder, e.name), ...(e.isDirectory() ? walk(path.join(folder, e.name)) : [])]);
  const { appSocket, mail, ca, issuerKey } = fixture!.paths;
  const tls = path.dirname(ca);
  for (const file of [mail, tls, path.join(dir, "data"), appSocket, issuerKey, path.join(tls, "app.key"), path.join(dir, "ready.json")]) {
    expect(fs.statSync(file).mode & 0o077, file).toBe(0);
  }
  expect(fs.readdirSync(tls).sort()).toEqual(["app.crt", "app.key", "ca.crt", "issuer.crt", "issuer.key"]);
  const ready = JSON.parse(fs.readFileSync(path.join(dir, "ready.json"), "utf8"));
  expect(ready).toEqual({ pid: process.pid, appOrigin: APP_ORIGIN, issuerOrigin: ISSUER_ORIGIN, simulatedVersion: "0.2.0", ...fixture!.paths });
  // What the client sent is hashed or encrypted in the database, and nowhere else.
  for (const file of walk(dir).filter((f) => fs.statSync(f).isFile())) {
    for (const secret of [PASSWORD, CLIENT.secret]) expect(fs.readFileSync(file).includes(secret), file).toBe(false);
  }
});

it("refuses folders that aren't private, new or outside the checkout", async () => {
  await expect(startInterop(dir)).rejects.toThrow("One interoperability fixture at a time");
  await fixture!.close();
  fs.chmodSync(dir, 0o750);
  await expect(startInterop(dir)).rejects.toThrow("mode 0700");
  fs.chmodSync(dir, 0o700);
  fs.symlinkSync(dir, path.join(dir, "link"));
  await expect(startInterop(path.join(dir, "link"))).rejects.toThrow("mode 0700");
  fs.mkdirSync(path.join(dir, "mail"));
  await expect(startInterop(dir)).rejects.toThrow('already holds "mail"');
  expect(fs.readdirSync(dir).sort()).toEqual(["link", "mail"]);
});

it("deletes what it made and gives the process its network back", async () => {
  const version = process.env.NIBLOFT_VERSION;
  await setup();
  fs.writeFileSync(path.join(dir, "drivers-own"), "");
  expect(globalThis.fetch).not.toBe(nativeFetch);
  await fixture!.close();
  expect(fs.readdirSync(dir)).toEqual(["drivers-own"]);
  expect(globalThis.fetch).toBe(nativeFetch);
  expect(version).toBe("0.2.0");
  expect(process.env.NIBLOFT_VERSION).toBeUndefined();
  await expect(call("GET", "/api/health", { ca: "" })).rejects.toMatchObject({ code: "ENOENT" });
  // A closed fixture leaves room for the next one.
  fixture = await startInterop(dir);
  expect((await call("GET", "/api/setup")).json().needsSetup).toBe(true);
});
