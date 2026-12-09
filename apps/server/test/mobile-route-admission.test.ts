import type { FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { attachments, fileAnnotations, pages, pagePermissions, workspaceMembers, workspaces } from "../src/db/schema.js";
import { s256 } from "../src/oauth.js";
import { ADMIN, Client, inviteUser, makeApp } from "./helpers.js";
import { bearer, PATH, signInDevice, VERIFIER } from "./mobile-session-helpers.js";

const desktopSecret = "desktop-fixture-token".repeat(2);

let app: FastifyInstance;
afterEach(async () => {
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

async function credentials() {
  app = await makeApp(undefined, { NIBLOFT_DESKTOP_TOKEN: desktopSecret });
  const browser = new Client(app);
  const setup = await browser.post("/api/setup", ADMIN, { "x-nibloft-desktop-token": desktopSecret });
  expect(setup.statusCode, setup.body).toBe(200);
  const anon = new Client(app);
  const space = await browser.personalWorkspace();
  async function personalToken(name: string, readOnly: boolean) {
    const response = await browser.post("/api/tokens", { name, workspaceIds: [space], readOnly, expiresInDays: null });
    expect(response.statusCode, response.body).toBe(200);
    return bearer(response.json().token);
  }
  return {
    anon,
    browser,
    space,
    legacy: {
      browser: { cookie: browser.cookie },
      desktop: { "x-nibloft-desktop-token": desktopSecret },
      apiRead: await personalToken("Read", true),
      apiWrite: await personalToken("Write", false),
      oauthRead: await grantOAuth(anon, browser, space, true),
      oauthWrite: await grantOAuth(anon, browser, space, false),
      mcp: await personalToken("MCP", true),
    },
  };
}

// Captured on the unmodified server before adding the mobile access layer.
it("preserves response bytes through the legacy page and reader authorization paths", async () => {
  const { anon, browser, legacy } = await credentials();
  const ownerId = await browser.id();
  const guest = await inviteUser(app, browser, { name: "Reader", email: "reader@example.com", password: "reader-password" });
  const guestId = await guest.id();
  const timestamp = new Date("2026-01-01T12:00:00Z");
  app.db.insert(workspaces).values({ id: "legacy-space", kind: "shared", name: "Fixture scope" }).run();
  app.db.insert(workspaceMembers).values({ workspaceId: "legacy-space", userId: ownerId, role: "owner" }).run();
  app.db
    .insert(pages)
    .values([
      { id: "legacy-parent", workspaceId: "legacy-space", kind: "page", title: "Hidden ancestor", createdAt: timestamp, updatedAt: timestamp },
      {
        id: "legacy-page",
        workspaceId: "legacy-space",
        kind: "page",
        title: "Shared page",
        parentId: "legacy-parent",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ])
    .run();
  app.db.insert(pagePermissions).values({ pageId: "legacy-page", userId: guestId, role: "commenter" }).run();
  app.db
    .insert(attachments)
    .values({ id: "legacy-file", pageId: "legacy-page", filename: "reader.pdf", mimeType: "application/pdf", size: 12, sha256: "a".repeat(64) })
    .run();
  const annotationId = "00000000-0000-4000-8000-000000000001";
  app.db
    .insert(fileAnnotations)
    .values({
      id: annotationId,
      attachmentId: "legacy-file",
      kind: "note",
      color: "yellow",
      page: 0,
      anchor: { v: 1 },
      seq: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  const annotation = `/api/attachments/legacy-file/annotations/${annotationId}`;
  const responses = await Promise.all([
    browser.get("/api/pages/legacy-page"),
    guest.get("/api/pages/legacy-page"),
    guest.get("/api/pages/legacy-parent"),
    anon.request("GET", "/api/pages/legacy-page", undefined, legacy.apiRead),
    anon.request("PATCH", "/api/pages/legacy-page", { title: "Denied" }, legacy.apiRead),
    browser.get("/api/attachments/missing/info"),
    guest.patch(annotation, { color: "yellow" }),
    browser.patch(annotation, { color: "yellow" }),
    browser.get("/api/mobile/v1/sessions/current"),
  ]);
  expect(responses.map(({ statusCode, body }) => [statusCode, body])).toMatchSnapshot();
});

it("keeps desktop and MCP credentials on their original handlers and denies legacy credentials on device endpoints", async () => {
  const { anon, browser, space, legacy } = await credentials();
  const ticket = await anon.post("/api/desktop/ticket", {}, legacy.desktop);
  expect(ticket.statusCode, ticket.body).toBe(200);
  const desktopBrowser = new Client(app);
  const exchange = await desktopBrowser.get(`/api/desktop/session?ticket=${ticket.json().ticket}`);
  expect(exchange.statusCode, exchange.body).toBe(302);
  expect(await desktopBrowser.id()).toBe(await browser.id());

  const page = await browser.createPage(space, "Legacy document");
  expect((await anon.request("GET", `/api/pages/${page}`, undefined, legacy.apiRead)).json().page.role).toBe("viewer");
  expect((await anon.request("GET", `/api/pages/${page}`, undefined, legacy.oauthWrite)).json().page.role).toBe("full");
  const rpc = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Fixture", version: "1" } },
  };
  const rpcHeaders = { accept: "application/json, text/event-stream" };
  expect((await anon.post("/mcp", rpc, { ...legacy.mcp, ...rpcHeaders })).statusCode).toBe(200);
  expect((await anon.post("/mcp", rpc, rpcHeaders)).statusCode).toBe(401);
  const device = bearer((await signInDevice(anon, browser)).access_token);
  expect((await anon.post("/mcp", rpc, { ...device, ...rpcHeaders })).json().error).toBe("mobile_route_not_allowed");
  expect((await anon.post("/api/desktop/ticket", {}, { ...legacy.desktop, ...device })).json().error).toBe("mobile_route_not_allowed");
  for (const headers of [legacy.apiRead, legacy.apiWrite, legacy.oauthRead, legacy.oauthWrite, legacy.mcp]) {
    for (const url of [PATH, PATH + "/current"]) {
      const response = await anon.request("GET", url, undefined, headers);
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error).toBe("token_not_allowed");
    }
  }
  expect((await anon.request("GET", PATH, undefined, legacy.desktop)).statusCode).toBe(401);
  expect((await desktopBrowser.get(PATH)).statusCode).toBe(200);
});
