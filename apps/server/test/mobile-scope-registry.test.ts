import { eq } from "drizzle-orm";
import type { FastifyInstance, RouteOptions } from "fastify";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pages } from "../src/db/schema.js";
import { devicePolicy, validateMobileScope, type MobileRouteScope } from "../src/mobile/access/registry.js";
import { contentAdminCompatibility } from "../src/mobile/parity/content-admin/inventory.js";
import { accountAdminCompatibility } from "../src/mobile/parity/account-admin/inventory.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

const CHECK = "/api/mobile/v1/scope-test";
const MEMBER = { name: "Member", email: "member@example.com", password: "member-password" };
const page = {
  credentials: "device",
  methods: ["GET"],
  guests: { method: "GET", route: "/api/pages/:id" },
  kind: "page",
  param: "id",
  minimum: "editor",
} as const;
let app: FastifyInstance;
let reached: string[];
let midFlight: null | (() => Promise<void>);

function register(path: string, scope: MobileRouteScope, extra: Partial<RouteOptions> = {}) {
  app.route({
    method: scope.methods[0]!,
    url: CHECK + path,
    exposeHeadRoute: false,
    config: { mobileScopes: [scope] },
    ...extra,
    handler: async (req) => {
      reached.push(req.method);
      return { grant: req.mobileGrant };
    },
  });
}

beforeEach(async () => {
  reached = [];
  midFlight = null;
  app = await makeApp();
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("rejects mixed credentials at registration and authorizes only the device caller on a declared page route", async () => {
  for (const credentials of ["device-or-legacy", "legacy"]) {
    expect(() => register("/mixed/:id", { ...page, credentials } as unknown as MobileRouteScope)).toThrow("Invalid mobile scope");
  }
  register("/page/:id", page);
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const member = await inviteUser(app, admin, MEMBER);
  const secret = await admin.createPage(await admin.personalWorkspace(), "Admin private");
  const url = `${CHECK}/page/${secret}`;
  const token = (await signInDevice(anon, member)).access_token;
  expect((await anon.request("GET", url, undefined, bearer(token))).statusCode).toBe(404);
  expect((await member.get(url)).statusCode).toBe(401);
  expect((await admin.get(url)).statusCode).toBe(401);
  expect(reached).toEqual([]);
  const owner = (await signInDevice(anon, admin)).access_token;
  expect((await anon.request("GET", url, undefined, bearer(owner))).json()).toEqual({ grant: { access: "full" } });
  // S02's shared handler still checks ownership for an existing browser caller.
  const { session } = (await anon.request("GET", PATH + "/current", undefined, bearer(owner))).json();
  expect((await member.delete(`${PATH}/${session.id}`)).statusCode).toBe(404);
  expect((await anon.request("DELETE", `${PATH}/${session.id}`, undefined, bearer(token))).statusCode).toBe(404);
});

it("allows only credential-independent discovery to declare public access", async () => {
  expect(() => register("/public/:id", { ...page, credentials: "public" } as unknown as MobileRouteScope)).toThrow("Invalid mobile scope");
  expect(() => register("/public", { methods: ["GET"], credentials: "public" })).toThrow("only discovery can be public");
  expect(() => validateMobileScope("/api/mobile/discovery", { ...page, credentials: "public" })).toThrow("Invalid mobile scope");
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const token = (await signInDevice(anon, admin)).access_token;
  const discovery = await anon.get("/api/mobile/discovery");
  expect(discovery.statusCode).toBe(200);
  for (const credential of [token, "nm_at_garbage"]) {
    expect((await anon.request("GET", "/api/mobile/discovery", undefined, bearer(credential))).body).toBe(discovery.body);
  }
});

it("rejects trash opt-ins below full access", () => {
  for (const trash of ["allow", "report"] as const) {
    for (const minimum of ["viewer", "commenter", "editor"] as const) {
      expect(() => register("/trash/:id", { ...page, trash, minimum })).toThrow("trash access requires minimum: full");
    }
  }
});

it("rejects route-level hooks before mobile resource authorization", () => {
  for (const hook of ["onRequest", "preParsing", "preValidation"] as const) {
    expect(() => register(`/${hook}/:id`, page, { [hook]: async () => undefined })).toThrow(
      `Mobile route GET ${CHECK}/${hook}/:id cannot use a route-level ${hook} hook`,
    );
  }
});

it("runs a route preHandler only after granting access to the resource", async () => {
  const authorized: unknown[] = [];
  register("/checked/:id", page, {
    preHandler: async (req) => {
      authorized.push(req.mobileGrant);
    },
  });
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const member = await inviteUser(app, admin, MEMBER);
  const secret = await admin.createPage(await admin.personalWorkspace(), "Private page");
  const token = (await signInDevice(anon, member)).access_token;
  const owner = (await signInDevice(anon, admin)).access_token;
  expect((await anon.request("GET", `${CHECK}/checked/${secret}`, undefined, bearer(token))).statusCode).toBe(404);
  expect(authorized).toEqual([]);
  expect((await anon.request("GET", `${CHECK}/checked/${secret}`, undefined, bearer(owner))).statusCode).toBe(200);
  expect(authorized).toEqual([{ access: "full" }]);
});

it("rejects incomplete or unknown declarations at registration", () => {
  const { guests, credentials, ...scope } = page;
  const invalid = [
    { ...page, kind: "unknown" },
    { ...page, methods: [] },
    { ...page, unexpected: true },
    { ...page, guests: true },
    { ...scope, credentials },
    { ...scope, guests },
    { credentials, methods: ["GET"], guests: false, kind: "instance", minimum: "editor" },
  ];
  for (const declaration of invalid) {
    expect(() => register("/invalid/:id", declaration as unknown as MobileRouteScope, { method: "GET" })).toThrow("Invalid mobile scope");
  }
  const write = { credentials, methods: ["POST"], guests: false, minimum: "viewer" } as const;
  for (const [url, declaration] of [
    ["/account", { ...write, kind: "account", target: "self" }],
    ["/instance", { ...write, kind: "instance" }],
    ["/space/:id", { ...write, kind: "space", param: "id" }],
  ] as const) {
    expect(() => register(url, declaration)).toThrow("writes require edit access");
  }
});

it("defaults to the browser's trash and lock behavior and requires explicit trash access", async () => {
  register("/page/:id", { ...page, minimum: "viewer" });
  register("/trash/:id", { ...page, minimum: "full", trash: "allow" });
  register("/report-trash/:id", { ...page, minimum: "full", trash: "report" });
  register("/page/:id", { ...page, methods: ["PATCH"], guests: { method: "PATCH", route: "/api/pages/:id" } });
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const member = await inviteUser(app, admin, MEMBER);
  const space = (await admin.post("/api/workspaces", { name: "Shared" })).json().workspace.id as string;
  expect((await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "viewer" })).statusCode).toBe(200);
  const parent = await admin.createPage(space, "Parent");
  const child = await admin.createPage(space, "Child", parent);
  const ownerToken = (await signInDevice(anon, admin)).access_token;
  const token = (await signInDevice(anon, member)).access_token;
  expect((await admin.patch(`/api/pages/${child}`, { locked: true })).statusCode).toBe(200);
  expect((await admin.patch(`/api/pages/${child}`, { title: "Locked" })).statusCode).toBe(423);
  expect((await anon.request("PATCH", `${CHECK}/page/${child}`, { title: "Locked" }, bearer(ownerToken))).statusCode).toBe(423);
  expect((await member.get(`/api/pages/${child}`)).statusCode).toBe(200);
  expect((await anon.request("GET", `${CHECK}/page/${child}`, undefined, bearer(token))).statusCode).toBe(200);
  expect((await admin.delete(`/api/pages/${parent}`)).statusCode).toBe(200);
  const browser = await member.get(`/api/pages/${child}`);
  const device = await anon.request("GET", `${CHECK}/page/${child}`, undefined, bearer(token));
  expect([browser.statusCode, device.statusCode]).toEqual([404, 404]);
  expect(device.json().error).toBe(browser.json().error);
  expect((await anon.request("GET", `${CHECK}/trash/${child}`, undefined, bearer(ownerToken))).statusCode).toBe(200);
  expect((await anon.request("GET", `${CHECK}/report-trash/${child}`, undefined, bearer(ownerToken))).json()).toMatchObject({ error: "page_trashed" });
});

it("refuses invalid resource, parameter and write declarations before they can serve requests", async () => {
  expect(() => register("/typo/:pageId", page)).toThrow("parameter id is missing");
  expect(() => register("/row/:id", { ...page, kind: "row", databaseParam: "databaseId" })).toThrow("parameter databaseId is missing");
  expect(() => register("/annotation/:id", { ...page, kind: "annotation", annotationParam: "annotationId" })).toThrow("parameter annotationId is missing");
  expect(() =>
    register("/user", { credentials: "device", methods: ["GET"], guests: false, kind: "account", target: { userParam: "userId" }, minimum: "full" }),
  ).toThrow("parameter userId is missing");
  const browserSession = { credentials: "device", methods: ["GET"], guests: false, kind: "account", minimum: "full" } as const;
  expect(() => register("/browser", { ...browserSession, target: { browserSessionParam: "id" } })).toThrow("parameter id is missing");
  expect(() => register("/browser/:id/:other", { ...browserSession, target: { browserSessionParam: "id" } })).toThrow("parameter other is unbound");
  expect(() => register("/browser/:id", { ...browserSession, target: { browserSessionParam: "id", deviceParam: "id" } } as unknown as MobileRouteScope)).toThrow(
    "Invalid mobile scope",
  );
  expect(() =>
    register("/admin", { credentials: "device", methods: ["GET"], kind: "admin", minimum: "admin", guests: false } as unknown as MobileRouteScope),
  ).toThrow("Invalid mobile scope");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    const write = { ...page, guests: false, methods: [method] } as const;
    expect(() => register("/write/:id", { ...write, minimum: "viewer" })).toThrow("writes require edit access");
    expect(() => register("/write/:id", { ...write, lock: "none" })).toThrow("writes require a page lock check");
  }
  app.register(async (plugin) => {
    plugin.get(`${CHECK}/nested/:id`, { config: { mobileScopes: [{ ...page, param: "missing" }] } }, async () => null);
  });
  await expect(app.ready()).rejects.toThrow("parameter missing is missing");
});

const legacyAccountParams = new Set([
  "PATCH /api/auth/passkeys/:id",
  "DELETE /api/auth/passkeys/:id",
  "DELETE /api/tokens/:id",
  "DELETE /api/plugins/accounts/:id",
  // The sharing handlers authorize the page and bind any recipient or invitation to it.
  "DELETE /api/pages/:id/group-shares/:groupId",
  "PUT /api/pages/:id/group-shares",
  "DELETE /api/pages/:id/guests/:invitationId",
  "POST /api/pages/:id/guests",
  "DELETE /api/pages/:id/shares/:userId",
  "GET /api/pages/:id/shares",
  "PUT /api/pages/:id/shares",
  "DELETE /api/pages/:id/public-link",
  "GET /api/pages/:id/public-link",
  "PUT /api/pages/:id/public-link",
  // The workspace handlers bind resource parameters after checking for an account receipt.
  "POST /api/teams/:teamId/workspaces",
  "PATCH /api/workspaces/:id",
  "DELETE /api/workspaces/:id",
  "GET /api/workspaces/:id/member-lookup",
  "GET /api/workspaces/:id/members",
  "PUT /api/workspaces/:id/members",
  "DELETE /api/workspaces/:id/members/:userId",
  "PUT /api/workspaces/:id/groups",
  "DELETE /api/workspaces/:id/groups/:groupId",
  // The handlers ask whether the person owns the space, or reads the page in a space where the feature is on.
  "GET /api/workspaces/:id/features",
  "PATCH /api/workspaces/:id/features/:feature",
  "GET /api/features/product_management/progress/:pageId",
]);

it("validates all registered declarations and rejects an unknown guest parity route at startup", async () => {
  for (const [key, registered] of app.mobileScopes) {
    const [method, url] = key.split(" ") as [string, string];
    const policy = devicePolicy(registered);
    // These fixed legacy routes run the handler checks documented at accountAdminCompatibility.
    const legacyInstance = policy?.kind === "instance" && (key === "GET /api/capabilities" || accountAdminCompatibility.has(key));
    const contentResource = contentAdminCompatibility.has(key) && url.includes(":");
    if (policy && !legacyInstance && !contentResource) {
      // Check the remaining declaration even for the fixed handlers that bind their own path parameters.
      const path = legacyAccountParams.has(key) ? url.replace(/\/:[\w]+/g, "") : url;
      const checked = validateMobileScope(path, policy);
      expect(checked).toEqual(policy);
      expect(checked.methods).toContain(method);
    } else if (registered.credentials === "public") {
      expect(validateMobileScope(url, registered)).toEqual(registered);
      expect(registered.methods).toContain(method);
    }
  }
  expect(app.mobileScopes.size).toBeGreaterThan(0);
  register("/typo/:id", { ...page, guests: { method: "GET", route: "/api/not-a-browser-route" } });
  await expect(app.ready()).rejects.toThrow("unknown guest policy route");
});

it("rejects declared methods that Fastify never registered", async () => {
  register("/unregistered-method/:id", { ...page, guests: false, methods: ["GET", "PATCH"] });
  await expect(app.ready()).rejects.toThrow("Mobile scope without a matching registered route: PATCH");
});

it("returns the same response for unknown IDs and IDs of the wrong kind", async () => {
  for (const kind of ["page", "database", "row", "file", "annotation", "surface", "space"] as const) {
    register(`/${kind}/:id`, { ...page, minimum: "viewer", kind, guests: false });
  }
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const space = await admin.personalWorkspace();
  const pageId = await admin.createPage(space, "Page");
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).json().database.id as string;
  const row = (await admin.post(`/api/databases/${database}/rows`, { values: {} })).json().row.id as string;
  const token = (await signInDevice(anon, admin)).access_token;
  const ids = { page: pageId, database, row, space };
  for (const kind of ["page", "database", "row", "file", "annotation", "surface", "space"] as const) {
    const request = (id: string) => anon.request("GET", `${CHECK}/${kind}/${id}`, undefined, bearer(token));
    const missing = await request("unknown");
    expect(missing.statusCode).toBe(404);
    for (const [actual, id] of Object.entries(ids)) {
      if (actual === kind) expect((await request(id)).statusCode).toBe(200);
      else expect((await request(id)).body).toBe(missing.body);
    }
  }
  expect(app.db.select({ kind: pages.kind }).from(pages).where(eq(pages.id, row)).get()?.kind).toBe("row");
});

it("charges refused scopes against the same budget as allowed requests", async () => {
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const token = (await signInDevice(anon, admin)).access_token;
  const limit = Number(process.env.API_RATE_LIMIT ?? 300);
  for (let i = 0; i < limit; i++) {
    expect((await anon.request("GET", "/api/pages/anything", undefined, bearer(token))).json().error).toBe("mobile_route_not_allowed");
  }
  for (const url of ["/api/pages/anything", PATH + "/current"]) {
    const response = await anon.request("GET", url, undefined, bearer(token));
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("60");
  }
});

it("stops a request after rotation during body processing and permits retry with the successor", async () => {
  // The app-level hook simulates rotation while the request body is being processed.
  app.addHook("preValidation", async (req) => {
    if (req.routeOptions.url === CHECK + "/slow-body") await midFlight?.();
  });
  register("/slow-body", { credentials: "device", methods: ["POST"], kind: "account", target: "self", minimum: "full", guests: false });
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const pair = await signInDevice(anon, admin);
  let successor = "";
  midFlight = async () => {
    midFlight = null;
    const response = await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: pair.refresh_token,
      refresh_request_id: "A".repeat(43),
    });
    expect(response.statusCode, response.body).toBe(200);
    successor = response.json().access_token;
  };
  const request = (token: string) => anon.request("POST", CHECK + "/slow-body", { large: "body" }, bearer(token));
  const first = await request(pair.access_token);
  expect(first.statusCode).toBe(401);
  expect(first.json().error).toBe("bad_token");
  expect(reached).toEqual([]);
  expect((await request(successor)).statusCode).toBe(200);
  expect(reached).toEqual(["POST"]);
});

it("uses the shared mobile codes for parsing, transport and server errors", async () => {
  const scope = { credentials: "device", methods: ["POST"], kind: "account", target: "self", minimum: "full", guests: false } as const;
  register("/bounded-body", scope, { bodyLimit: 64 });
  register("/busy", scope, {
    preHandler: async () => {
      throw Object.assign(new Error("Database busy"), { code: "SQLITE_BUSY" });
    },
  });
  register("/internal", scope, {
    preHandler: async () => {
      throw new Error("Unexpected error");
    },
  });
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const token = (await signInDevice(anon, admin)).access_token;
  const request = (path: string, payload: string) =>
    app.inject({ method: "POST", url: CHECK + path, headers: { ...bearer(token), "content-type": "application/json" }, payload });
  for (const [path, payload, status, code] of [
    ["/bounded-body", "{", 400, "invalid_input"],
    ["/bounded-body", JSON.stringify("x".repeat(65)), 413, "payload_too_large"],
    ["/busy", "{}", 503, "busy"],
    ["/internal", "{}", 500, "internal"],
  ] as const) {
    const response = await request(path, payload);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: code });
    if (code === "busy") expect(response.headers["retry-after"]).toBe("1");
  }
});
