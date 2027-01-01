import type { FastifyInstance, HTTPMethods } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { s256 } from "../src/oauth.js";
import type { RegisteredMobileScope } from "../src/mobile/access/registry.js";
import { ADMIN, Client, makeApp, offerSpaceFeatures } from "./helpers.js";
import { bearer, signInDevice, VERIFIER } from "./mobile-session-helpers.js";

const routes = vi.hoisted(() => new Map<string, { method: HTTPMethods; url: string }>());
const probe = "x-test-admission-probe";
const link = "/api/auth/sso/link";
const identityRoutes = new Set([link, `${link}/start`, `${link}/confirm`, "/api/machine/v1/accounts/:accountId/identity-check"]);

vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", (route) => {
        for (const method of [route.method].flat()) routes.set(`${method} ${route.url}`, { method, url: route.url });
        // These handlers enforce credential rules of their own. Exercise them past the global hooks.
        if (identityRoutes.has(route.url)) return;
        const handler = route.handler;
        route.handler = function (req, reply) {
          if (req.headers[probe]) {
            const r = req as typeof req & { mobilePrincipal?: unknown };
            const identity = r.mobilePrincipal ? "device" : req.tokenScope ? (req.tokenScope.readOnly ? "read" : "write") : req.user ? "user" : "anonymous";
            return reply.header(probe, identity).code(204).send();
          }
          return handler.call(this, req, reply);
        };
      });
      return app;
    },
  };
});

let app: FastifyInstance;
let browser: Client;
afterAll(async () => {
  await app.close();
  app.db.$client.close();
});

async function grantOAuth(anon: Client, owner: Client, workspaceId: string, readOnly: boolean) {
  const redirect = "https://agent.example.test/callback";
  const registration = await anon.post("/api/oauth/register", { client_name: "Fixture Agent", redirect_uris: [redirect] });
  expect(registration.statusCode, registration.body).toBe(201);
  const clientId = registration.json().client_id;
  const consent = await owner.post("/api/oauth/authorize", {
    clientId,
    redirectUri: redirect,
    codeChallenge: s256(VERIFIER),
    state: "fixture-state",
    workspaceIds: [workspaceId],
    readOnly,
  });
  expect(consent.statusCode, consent.body).toBe(200);
  const code = new URL(consent.json().redirectUrl).searchParams.get("code");
  const token = await anon.post("/api/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirect,
    code_verifier: VERIFIER,
  });
  expect(token.statusCode, token.body).toBe(200);
  return bearer(token.json().access_token);
}

const legacyTable = new Map<string, string[]>();
const deviceTable = new Map<string, string[]>();
const group = (table: Map<string, string[]>, verdict: string, route: string) => {
  const routes = table.get(verdict) ?? [];
  routes.push(route);
  table.set(verdict, routes);
};

beforeAll(async () => {
  routes.clear();
  app = await makeApp();
  browser = new Client(app);
  expect((await browser.post("/api/setup", ADMIN)).statusCode).toBe(200);
  await offerSpaceFeatures(app, browser);
  const anon = new Client(app);
  const space = await browser.personalWorkspace();
  const personal = async (name: string, readOnly: boolean) => {
    const response = await browser.post("/api/tokens", { name, workspaceIds: [space], readOnly, expiresInDays: null });
    expect(response.statusCode, response.body).toBe(200);
    return bearer(response.json().token);
  };
  const signIn = async () => bearer((await signInDevice(anon, browser)).access_token);
  let device = await signIn();
  let mixed = await signIn();
  const creds: Record<string, Record<string, string>> = {
    browser: { cookie: browser.cookie },
    apiRead: await personal("Read", true),
    apiWrite: await personal("Write", false),
    oauthRead: await grantOAuth(anon, browser, space, true),
    oauthWrite: await grantOAuth(anon, browser, space, false),
    mcp: await personal("MCP", true),
    deviceQuery: {},
    deviceCookieOnly: { cookie: `nibloft_session=${device.authorization.slice(7)}` },
  };
  const queryToken = device.authorization.slice(7);
  const request = async (method: HTTPMethods, url: string, headers: Record<string, string>) => {
    const response = await app.inject({ method, url, headers: { ...headers, [probe]: "1" } });
    expect(response.statusCode, `${method} ${url.split("?")[0]}`).toBeLessThan(500);
    if (response.headers[probe]) return response.headers[probe];
    const body = response.headers["content-type"]?.startsWith("application/json") && response.body ? response.json()?.error : undefined;
    return `${response.statusCode}${body ? ":" + body : ""}`;
  };
  const limit = Number(process.env.API_RATE_LIMIT ?? 300);
  const ordered = [...routes.keys()].sort();
  expect(ordered.length).toBeGreaterThan(200);
  for (const [index, label] of ordered.entries()) {
    const { method, url } = routes.get(label)!;
    const target = url.replace(/:[\w]+/g, "route-probe").replace(/\*$/, "route-probe");
    const legacy: string[] = [];
    for (const [name, headers] of Object.entries(creds)) {
      const address = name === "deviceQuery" ? `${target}?access_token=${queryToken}` : target;
      legacy.push(`${name}=${await request(method, address, headers)}`);
    }
    group(legacyTable, legacy.join(" "), label);
    if (index && index % limit === 0) {
      device = await signIn();
      mixed = await signIn();
    }
    const mobile = await request(method, target, device);
    const withCookie = await request(method, target, { ...mixed, cookie: browser.cookie });
    expect(withCookie, label).toBe(mobile);
    group(deviceTable, `device=${mobile} deviceCookie=${withCookie}`, label);
  }
}, 120_000);

// Run this test by name on an unmodified server checkout to regenerate the legacy baseline.
it("preserves legacy admission across the registered route table", () => {
  expect(Object.fromEntries(legacyTable)).toMatchSnapshot();
});

it("snapshots device admission and every registered declaration", () => {
  expect(Object.fromEntries(deviceTable)).toMatchSnapshot("device admission");
  const scopes: ReadonlyMap<string, RegisteredMobileScope> = app.mobileScopes;
  expect(scopes.size).toBeGreaterThan(0);
  expect(Object.fromEntries([...scopes.keys()].sort().map((key) => [key, scopes.get(key)]))).toMatchSnapshot("declared scope");
});

it("requires instance account-write authority for staged creation and activation", async () => {
  const accountId = await browser.id();
  const anon = new Client(app);
  for (const { scope, action, status, error } of [
    { scope: { kind: "instance" }, action: "accounts:read", status: 403, error: "machine_action_not_allowed" },
    { scope: { kind: "account", id: accountId }, action: "policy:read", status: 404, error: "not_found" },
    { scope: { kind: "instance" }, action: "accounts:write", status: 428, error: "idempotency_key_required" },
  ]) {
    const issued = await browser.post("/api/admin/machine-keys", { name: "Admission fixture", scope, actions: [action] });
    expect(issued.statusCode, issued.body).toBe(200);
    const key = bearer(issued.json().secret);
    for (const path of ["staged", `${accountId}/activate`]) {
      const response = await anon.post(`/api/machine/v1/accounts/${path}`, {}, key);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json().error).toBe(error);
    }
  }
});
