import { admittedContent } from "./content-admin-inventory.js";
import { pushInventory } from "./mobile-push-inventory.js";
import { personalInventory } from "./mobile-personal-inventory.js";
import { admittedAccountAdmin, sensitiveAccountAdmin } from "./account-admin-inventory.js";
import { writeFileSync } from "node:fs";
import type { FastifyInstance, HTTPMethods } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { s256 } from "../src/oauth.js";
import { ADMIN, Client, makeApp, offerSpaceFeatures } from "./helpers.js";
import { bearer, signInDevice, VERIFIER } from "./mobile-session-helpers.js";
import { featureCompatibility } from "../src/mobile/parity/features/inventory.js";
import { sharingCompatibility, sharingPublicRoutes } from "../src/mobile/parity/sharing/inventory.js";
import { newSurfaceRoutes } from "./fixtures/mobile-surfaces.js";
import { spaceAdminInventory } from "./mobile-space-admin-inventory.js";

const routes = vi.hoisted(() => new Map<string, { method: HTTPMethods; url: string }>());
const probe = "x-test-admission-probe";

vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", (route) => {
        for (const method of [route.method].flat()) routes.set(`${method} ${route.url}`, { method, url: route.url });
        // The browser directory checks the session in its handler. Keep that check in the matrix.
        if (route.url === "/api/teams/:teamId/directory") return;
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
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

async function grantOAuth(anon: Client, owner: Client, workspaceId: string, readOnly: boolean) {
  const redirect = "https://agent.example.test/callback";
  const registration = await anon.post("/api/oauth/register", { client_name: "Fixture Agent", redirect_uris: [redirect] });
  const clientId = registration.json().client_id;
  const consent = await owner.post("/api/oauth/authorize", {
    clientId,
    redirectUri: redirect,
    codeChallenge: s256(VERIFIER),
    state: "fixture-state",
    workspaceIds: [workspaceId],
    readOnly,
  });
  const code = new URL(consent.json().redirectUrl).searchParams.get("code");
  const token = await anon.post("/api/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirect,
    code_verifier: VERIFIER,
  });
  return bearer(token.json().access_token);
}

it("checks device admission alongside the legacy compatibility table", async () => {
  routes.clear();
  app = await makeApp();
  const browser = new Client(app);
  expect((await browser.post("/api/setup", ADMIN)).statusCode).toBe(200);
  await offerSpaceFeatures(app, browser);
  const anon = new Client(app);
  const space = await browser.personalWorkspace();
  const personal = async (name: string, readOnly: boolean) =>
    bearer((await browser.post("/api/tokens", { name, workspaceIds: [space], readOnly, expiresInDays: null })).json().token);
  let device = bearer((await signInDevice(anon, browser)).access_token);
  let deviceCookieToken = bearer((await signInDevice(anon, browser)).access_token);
  const creds: Record<string, Record<string, string>> = {
    browser: { cookie: browser.cookie },
    apiRead: await personal("Read", true),
    apiWrite: await personal("Write", false),
    oauthRead: await grantOAuth(anon, browser, space, true),
    oauthWrite: await grantOAuth(anon, browser, space, false),
    device,
    deviceCookie: { ...deviceCookieToken, cookie: browser.cookie },
    deviceQuery: {},
    deviceCookieOnly: { cookie: `nibloft_session=${device.authorization.slice(7)}` },
  };
  const table: Record<string, string> = {};
  let n = 0;
  for (const [label, { method, url }] of [...routes].sort(([a], [b]) => a.localeCompare(b))) {
    if (n++ % 100 === 0 && n > 1) {
      device = bearer((await signInDevice(anon, browser)).access_token);
      deviceCookieToken = bearer((await signInDevice(anon, browser)).access_token);
      creds.device = device;
      creds.deviceCookie = { ...deviceCookieToken, cookie: browser.cookie };
      creds.deviceCookieOnly = { cookie: `nibloft_session=${device.authorization.slice(7)}` };
    }
    const verdicts: string[] = [];
    for (const [name, headers] of Object.entries(creds)) {
      let target = url.replace(/:[\w]+/g, "route-probe").replace(/\*$/, "route-probe");
      if (name === "deviceQuery") target += (target.includes("?") ? "&" : "?") + `access_token=${device.authorization.slice(7)}`;
      const response = await app.inject({ method, url: target, headers: { ...headers, [probe]: "1" } });
      const body = response.headers[probe]
        ? ""
        : (() => {
            try {
              return ":" + response.json().error;
            } catch {
              return "";
            }
          })();
      verdicts.push(`${name}=${response.headers[probe] ?? response.statusCode + body}`);
    }
    table[label] = verdicts.join(" ");
  }
  expect(Object.keys(table)).toHaveLength(routes.size);
  expect(routes.size).toBeGreaterThan(400);
  const allowed = new Map([
    ["GET /api/capabilities", "device"],
    ["GET /api/mobile/v1/account/policy", "device"],
    ["GET /api/mobile/v1/account/teams", "device"],
    ["GET /api/mobile/v1/account/team-invitations", "device"],
    ["POST /api/mobile/v1/account/team-invitations/accept", "device"],
    ["POST /api/mobile/v1/account/draft-recovery/scope", "device"],
    ["POST /api/mobile/v1/account/draft-recovery/request", "device"],
    ["POST /api/mobile/v1/account/draft-recovery/check", "device"],
    ["GET /api/mobile/v1/teams/:teamId/directory", "404:not_found"],
    ["GET /api/mobile/v1/workspaces/:workspaceId/policy", "404:not_found"],
    ["GET /api/users/:id/avatar", "404:not_found"],
    ["DELETE /api/mobile/v1/account", "403:step_up_required"],
    ["GET /api/mobile/v1/sessions", "device"],
    ["GET /api/mobile/v1/covers/search", "device"],
    ["GET /api/mobile/v1/covers/sources", "device"],
    ["POST /api/mobile/v1/covers/photo", "device"],
    ["POST /api/mobile/v1/covers/upload", "device"],
    ["GET /api/mobile/v1/icons", "device"],
    ["GET /api/mobile/v1/icons/image", "device"],
    ["HEAD /api/mobile/v1/icons/image", "device"],
    ["GET /api/mobile/v1/catalog/snapshot", "device"],
    ["GET /api/mobile/v1/catalog/trash", "device"],
    ["GET /api/mobile/v1/commands/revisions", "device"],
    ["POST /api/mobile/v1/commands/revisions/batch", "device"],
    ["GET /api/mobile/v1/database/changes", "device"],
    ["GET /api/mobile/v1/database/groups", "device"],
    ["GET /api/mobile/v1/database/section", "device"],
    ["GET /api/mobile/v1/database/membership", "device"],
    ["GET /api/mobile/v1/database/people", "device"],
    ["GET /api/mobile/v1/database/projection", "device"],
    ["GET /api/mobile/v1/database/rows", "device"],
    ["GET /api/mobile/v1/library/saved-searches", "device"],
    ["POST /api/mobile/v1/library/links", "device"],
    ["GET /api/mobile/v1/actions/revisions", "device"],
    ["GET /api/mobile/v1/annotations", "device"],
    ["POST /api/mobile/v1/annotations", "device"],
    ["POST /api/mobile/v1/annotations/batch", "device"],
    ["GET /api/mobile/v1/assets/download", "device"],
    ["GET /api/mobile/v1/assets/manifest", "device"],
    ["GET /api/mobile/v1/assets/uploads", "device"],
    ["HEAD /api/mobile/v1/assets/download", "device"],
    ["PATCH /api/mobile/v1/assets/uploads", "device"],
    ["POST /api/mobile/v1/assets/manifest", "device"],
    ["POST /api/mobile/v1/assets/uploads", "device"],
    ["POST /api/mobile/v1/assets/uploads/finalize", "device"],
    ["POST /api/mobile/v1/catalog/changes", "device"],
    ["POST /api/mobile/v1/catalog/revisions", "device"],
    ["POST /api/mobile/v1/commands", "device"],
    ["GET /api/mobile/v1/documents/snapshot", "device"],
    ["POST /api/mobile/v1/documents/changes", "device"],
    ["POST /api/mobile/v1/documents/snapshots", "device"],
    ["POST /api/mobile/v1/documents/updates", "device"],
    ["GET /api/mobile/v1/sessions/current", "device"],
    ["DELETE /api/mobile/v1/sessions/:id", "404:not_found"],
    // The guard matches the browser session ID against the caller's own sessions before step-up.
    ["DELETE /api/mobile/v1/account/browser-sessions/:id", "404:not_found"],
    ["GET /api/mobile/discovery", "anonymous"],
    ["HEAD /api/mobile/discovery", "anonymous"],
  ]);
  for (const { key } of [...personalInventory, ...pushInventory]) allowed.set(key, "device");
  for (const { key } of admittedAccountAdmin) {
    if (!allowed.has(key)) allowed.set(key, sensitiveAccountAdmin.has(key) ? "403:step_up_required" : "device");
  }
  for (const { key, url } of newSurfaceRoutes) allowed.set(key, url.includes("/:id/") ? "404:not_found" : "device");
  for (const key of sharingCompatibility.keys()) allowed.set(key, sharingPublicRoutes.has(key) ? "anonymous" : "device");
  for (const key of admittedContent) allowed.set(key, "device");
  for (const { key, mode } of spaceAdminInventory) if (mode === "Device") allowed.set(key, "device");
  for (const key of featureCompatibility.keys()) allowed.set(key, "device");
  for (const [label, columns] of Object.entries(table)) {
    const expected = allowed.get(label) ?? (label.startsWith("HEAD ") ? "403" : "403:mobile_route_not_allowed");
    for (const credential of ["device", "deviceCookie"]) expect(columns.split(" "), label).toContain(`${credential}=${expected}`);
    expect(columns).not.toContain("deviceQuery=device");
    expect(columns).not.toContain("deviceCookieOnly=device");
  }
  if (process.env.MOBILE_ADMISSION_OUT) writeFileSync(process.env.MOBILE_ADMISSION_OUT, JSON.stringify(table, null, 1));
}, 300_000);
