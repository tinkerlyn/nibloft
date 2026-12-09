import type { FastifyInstance, RouteOptions } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { attachments, fileAnnotations, pages, surfaceHeads } from "../src/db/schema.js";
import type { MobileRouteScope } from "../src/mobile/access.js";
import { mobileOperationHandler } from "../src/mobile/access/operations.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const CHECK = "/api/mobile/v1/bindings-test";
const MEMBER = { name: "Member", email: "member@example.com", password: "member-password" };
const base = {
  credentials: "device",
  methods: ["GET"],
  guests: { method: "GET", route: "/api/pages/:id" },
  kind: "page",
  param: "id",
  minimum: "viewer",
} as const;
let app: FastifyInstance;
let reached: string[];

const route = (url: string, scope: unknown, method: RouteOptions["method"] = "GET", options: Partial<RouteOptions> = {}) =>
  app.route({
    method,
    url,
    exposeHeadRoute: false,
    config: { mobileScopes: [scope as MobileRouteScope] },
    handler: async (req) => {
      reached.push(req.url);
      return { ok: true };
    },
    ...options,
  });

beforeEach(async () => {
  reached = [];
  app = await makeApp();
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("accepts named optional, constrained and composite parameters and rejects unbound or ambiguous patterns", async () => {
  expect(() => route(`${CHECK}/optional/:id?`, base)).not.toThrow();
  expect(() => route(`${CHECK}/regexp/:id(^[a-z0-9-]+$)`, base)).not.toThrow();
  expect(() => route(`${CHECK}/composite/:id-:cursor`, { ...base, nonResourceParams: { cursor: "cursor" } })).not.toThrow();
  expect(() => route(`${CHECK}/composite-unbound/:id-:other`, base)).toThrow("parameter other is unbound");
  expect(() => route(`${CHECK}/escaped/::id`, base)).toThrow("parameter id is missing");
  expect(() => route(`${CHECK}/nested-regexp/:x(a(b):id)`, base)).toThrow("parameter id is missing");
  expect(() => route(`${CHECK}/wildcard/*`, { ...base, param: "*" })).toThrow();
  expect(() => route(`${CHECK}/wildcard/:id/*`, base)).toThrow("wildcard parameters cannot be scoped");
  expect(() => route(`${CHECK}/repeat/:id/:id`, base)).toThrow("duplicate URL parameter id");
  expect(() => route(`${CHECK}/duplicate/:id/:cursor`, { ...base, nonResourceParams: { id: "cursor", cursor: "cursor" } })).toThrow(
    "parameter id is bound more than once",
  );
  expect(() => route(`${CHECK}/extra/:id/:cursor`, { ...base, nonResourceParams: { cursor: "unchecked" } })).toThrow();
});

it("rejects scoped declarations outside the mobile route tree", () => {
  for (const url of ["/api/other", "/api/mobilefoo", "/api/v1/mobile", "/mobile", "/"]) {
    expect(() => route(url, { credentials: "device", methods: ["GET"], guests: false, kind: "instance", minimum: "viewer" })).toThrow(
      "cannot admit a legacy route",
    );
  }
  expect(() => route("/api/mobile", { credentials: "device", methods: ["GET"], guests: false, kind: "instance", minimum: "viewer" })).not.toThrow();
  expect(() => app.get("/without-mobile-scope", async () => "ok")).not.toThrow();
});

it("rejects a duplicate mobile route even if Fastify can distinguish a host constraint", () => {
  route(`${CHECK}/duplicate/:id`, base);
  expect(() => route(`${CHECK}/duplicate/:id`, { ...base, minimum: "full" })).toThrow("Duplicate mobile route");
  expect(() => route(`${CHECK}/duplicate/:id`, { ...base, minimum: "full" }, "GET", { constraints: { host: "a.example.test" } })).toThrow(
    "Duplicate mobile route",
  );
});

it("rejects duplicate declarations for a method on a single route", () => {
  expect(() => route(`${CHECK}/scope/:id`, base, "GET", { config: { mobileScopes: [base, { ...base, minimum: "full" }] } })).toThrow("Duplicate mobile scope");
});

it("requires a browser guest reference for the same verb and outside the mobile API", () => {
  expect(() => route(`${CHECK}/scope/:id`, { ...base, guests: { method: "GET", route: "/api/mobile/v1/sessions/:id" } })).toThrow(
    "must name a browser API route",
  );
  for (const method of ["PATCH", "PUT"] as const) {
    expect(() => route(`${CHECK}/scope/:id`, { ...base, methods: [method], minimum: "editor" }, method)).toThrow("must match the declared HTTP method");
  }
  // A custom resource route still needs its own browser-versus-device guest parity test.
  expect(() => route(`${CHECK}/page/:id`, { ...base, guests: { method: "GET", route: "/api/capabilities" } })).not.toThrow();
});

it("rejects same-verb guest policy labels on custom instance and space routes", () => {
  const scope = { credentials: "device", methods: ["GET"], minimum: "viewer", guests: { method: "GET", route: "/api/capabilities" } };
  for (const [url, declaration] of [
    ["/directory", { ...scope, kind: "instance" }],
    ["/spaces/:id", { ...scope, kind: "space", param: "id" }],
  ] as const) {
    expect(() => route(CHECK + url, declaration)).toThrow("custom instance and space scopes must set guests: false");
  }
});

it("freezes stored declarations deeply and rejects registration after startup", async () => {
  const scope = {
    ...base,
    guests: { ...base.guests, route: base.guests.route as string },
    methods: ["GET"] as ("GET" | "HEAD")[],
    minimum: "editor",
    nonResourceParams: { format: "format" },
  };
  route(`${CHECK}/frozen/:id/:format`, scope);
  route(`${CHECK}/legacy-head/:id`, base, "GET", { exposeHeadRoute: true });
  const admin = await setupAdmin(app);
  const member = await inviteUser(app, admin, MEMBER);
  const anon = new Client(app);
  const page = await member.createPage(await member.personalWorkspace(), "Page");
  const token = (await signInDevice(anon, admin)).access_token;
  expect(() => route(`${CHECK}/late/:id`, base)).toThrow(/already listening|started|before startup/i);
  expect(() => route(`${CHECK}/late-invalid/:id`, { ...base, param: "missing" })).toThrow(/already listening|started|before startup/i);
  expect((await anon.request("HEAD", `${CHECK}/legacy-head/${page}`, undefined, bearer(token))).statusCode).toBe(403);
  const stored = app.mobileScopes.get(`GET ${CHECK}/frozen/:id/:format`);
  expect(stored?.credentials).toBe("device");
  if (stored?.credentials !== "device") throw new Error("Missing device scope");
  scope.minimum = "viewer";
  scope.methods.push("HEAD");
  scope.guests.route = "/api/tokens";
  expect(stored).toMatchObject({ minimum: "editor", methods: ["GET"], guests: base.guests });
  for (const value of [stored, stored.methods, stored.guests, stored.nonResourceParams]) expect(Object.isFrozen(value)).toBe(true);
  expect(Reflect.set(stored, "minimum", "viewer")).toBe(false);
  expect(Reflect.set(stored.guests as object, "route", "/api/tokens")).toBe(false);
  expect(Reflect.get(app.mobileScopes, "set")).toBeUndefined();
  const registry = app.mobileScopes;
  expect(Reflect.set(app, "mobileScopes", new Map())).toBe(false);
  expect(app.mobileScopes).toBe(registry);
  expect(reached).toEqual([]);
});

it("enforces the named operation's permission floor, lifecycle and browser guest route", () => {
  const comment = { ...base, guests: false, methods: ["POST"], minimum: "commenter", operation: "comment.create" } as const;
  const handler = { handler: mobileOperationHandler };
  expect(() => route(`${CHECK}/weak-comment/:id`, { ...comment, minimum: "viewer" }, "POST", handler)).toThrow(
    "operation requires its browser permission level",
  );
  expect(() => route(`${CHECK}/trash-comment/:id`, { ...comment, minimum: "full", trash: "allow" }, "POST", handler)).toThrow(
    "the operation sets its own lifecycle policy",
  );
  expect(() =>
    route(
      `${CHECK}/unlocked-row/:id`,
      { ...base, guests: false, kind: "row", methods: ["PATCH"], minimum: "editor", operation: "row.edit", lock: "none" },
      "PATCH",
      handler,
    ),
  ).toThrow("the operation sets its own lifecycle policy");
  expect(() => route(`${CHECK}/bad-comment-guest/:id`, { ...comment, guests: { method: "POST", route: "/api/databases/:id/rows" } }, "POST", handler)).toThrow(
    "guest policy must match the operation's browser route",
  );
  expect(() =>
    route(`${CHECK}/comment-guest/:id`, { ...comment, guests: { method: "POST", route: "/api/pages/:pageId/comments" } }, "POST", handler),
  ).not.toThrow();
});

it("rejects unbound parents and verifies every supported parent-child pair with real tokens", async () => {
  const bindings = [
    ["/spaces/:spaceId/pages/:id", { ...base, spaceParam: "spaceId" }],
    ["/spaces/:spaceId/databases/:id", { ...base, kind: "database", spaceParam: "spaceId" }],
    ["/spaces/:spaceId/rows/:id", { ...base, kind: "row", spaceParam: "spaceId" }],
    ["/spaces/:spaceId/files/:id", { ...base, kind: "file", spaceParam: "spaceId" }],
    ["/spaces/:spaceId/annotations/:id", { ...base, kind: "annotation", spaceParam: "spaceId" }],
    ["/spaces/:spaceId/surfaces/:id", { ...base, kind: "surface", spaceParam: "spaceId" }],
    ["/databases/:databaseId/rows/:id", { ...base, kind: "row", databaseParam: "databaseId" }],
    ["/pages/:pageId/files/:id", { ...base, kind: "file", pageParam: "pageId" }],
    ["/pages/:pageId/files/:id/annotations/:annotationId", { ...base, kind: "annotation", pageParam: "pageId", annotationParam: "annotationId" }],
    ["/files/:id/annotations/:annotationId", { ...base, kind: "annotation", annotationParam: "annotationId" }],
  ] as const;
  for (const [url, scope] of bindings) {
    expect(() => route(CHECK + url, { ...base, kind: scope.kind })).toThrow(/parameter \w+ is unbound/);
    route(CHECK + url, scope);
  }
  route(`${CHECK}/flat-row/:id`, { ...base, kind: "row" });
  route(`${CHECK}/flat-page/:id`, base);
  route(`${CHECK}/format/:id/:format/:cursor`, { ...base, nonResourceParams: { format: "format", cursor: "cursor" } });
  route(`${CHECK}/opt/:id?`, base);
  const admin = await setupAdmin(app);
  const member = await inviteUser(app, admin, MEMBER);
  const anon = new Client(app);
  const space = await member.personalWorkspace();
  const hiddenSpace = await admin.personalWorkspace();
  const anotherSpace = (await member.post("/api/workspaces", { name: "Other space" })).json().workspace.id as string;
  const page = await member.createPage(space, "Member page");
  const hiddenPage = await admin.createPage(hiddenSpace, "Admin page");
  const anotherPage = await member.createPage(space, "Different member page");
  const newDatabase = async (client: Client, workspaceId: string) =>
    (await client.post("/api/databases", { workspaceId, parentId: null, title: "Database" })).json().database.id as string;
  const newRow = async (client: Client, database: string) => (await client.post(`/api/databases/${database}/rows`, { values: {} })).json().row.id as string;
  const database = await newDatabase(member, space);
  const anotherDatabase = await newDatabase(member, space);
  const hiddenDatabase = await newDatabase(admin, hiddenSpace);
  const row = await newRow(member, database);
  const hiddenRow = await newRow(admin, hiddenDatabase);
  const memberId = await member.id();
  for (const id of [hiddenPage, hiddenRow]) {
    expect((await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "viewer" })).statusCode).toBe(200);
  }
  const file = "member-file";
  const anotherFile = "other-file";
  const annotation = "member-annotation";
  const surface = "surface";
  app.db
    .insert(attachments)
    .values([
      { id: file, pageId: page, filename: "file.pdf", mimeType: "application/pdf", size: 1 },
      { id: anotherFile, pageId: anotherPage, filename: "other.pdf", mimeType: "application/pdf", size: 1 },
    ])
    .run();
  app.db
    .insert(fileAnnotations)
    .values({ id: annotation, attachmentId: file, kind: "note", color: "yellow", page: 0, anchor: { v: 1 }, seq: 1, updatedAt: new Date() })
    .run();
  app.db.insert(pages).values({ id: surface, workspaceId: space, kind: "page", pageType: "whiteboard", title: "Board" }).run();
  app.db.insert(surfaceHeads).values({ pageId: surface, pageType: "whiteboard", updatedAt: new Date() }).run();
  const token = (await signInDevice(anon, member)).access_token;
  const get = (url: string) => anon.request("GET", CHECK + url, undefined, bearer(token));
  const reject = async (url: string, unknown: string) => {
    const response = await get(url);
    const missing = await get(unknown);
    expect(response.statusCode, url).toBe(404);
    expect(response.body, url).toBe(missing.body);
  };
  for (const [collection, id] of Object.entries({ pages: page, databases: database, rows: row, files: file, annotations: file, surfaces: surface })) {
    expect((await get(`/spaces/${space}/${collection}/${id}`)).statusCode, collection).toBe(200);
    for (const parent of [hiddenSpace, anotherSpace]) await reject(`/spaces/${parent}/${collection}/${id}`, `/spaces/unknown/${collection}/${id}`);
  }
  expect((await get(`/databases/${database}/rows/${row}`)).statusCode).toBe(200);
  await reject(`/databases/${anotherDatabase}/rows/${row}`, `/databases/unknown/rows/${row}`);
  expect((await get(`/pages/${page}/files/${file}`)).statusCode).toBe(200);
  for (const parent of [hiddenPage, anotherPage]) await reject(`/pages/${parent}/files/${file}`, `/pages/unknown/files/${file}`);
  expect((await get(`/pages/${page}/files/${file}/annotations/${annotation}`)).statusCode).toBe(200);
  await reject(`/pages/${anotherPage}/files/${file}/annotations/${annotation}`, `/pages/unknown/files/${file}/annotations/${annotation}`);
  expect((await get(`/files/${file}/annotations/${annotation}`)).statusCode).toBe(200);
  await reject(`/files/${anotherFile}/annotations/${annotation}`, `/files/unknown/annotations/${annotation}`);
  expect((await get(`/flat-row/${hiddenRow}`)).statusCode).toBe(200);
  await reject(`/databases/${hiddenDatabase}/rows/${hiddenRow}`, `/databases/unknown/rows/${hiddenRow}`);
  expect((await get(`/flat-page/${hiddenPage}`)).statusCode).toBe(200);
  await reject(`/spaces/${hiddenSpace}/pages/${hiddenPage}`, `/spaces/unknown/pages/${hiddenPage}`);
  expect((await get(`/format/${page}/json/42`)).statusCode).toBe(200);
  for (const suffix of ["pdf/42", "json/opaque"]) expect((await get(`/format/${page}/${suffix}`)).statusCode).toBe(400);
  expect((await get("/opt")).statusCode).toBe(404);
});

it("rejects unrelated write reasons, wrong kinds and a custom handler for a named operation", () => {
  const write = { ...base, guests: false } as const;
  expect(() => route(`${CHECK}/comment/:id`, { ...write, methods: ["PATCH"], minimum: "commenter", writeReason: "comment", lock: "none" }, "PATCH")).toThrow();
  expect(() => route(`${CHECK}/unlock/:id`, { ...write, methods: ["PUT"], minimum: "editor", operation: "page.unlock" }, "PUT")).toThrow(
    "does not match the resource kind and HTTP method",
  );
  expect(() =>
    route(`${CHECK}/comment/:id`, { ...write, methods: ["POST"], kind: "database", minimum: "commenter", operation: "comment.create" }, "POST"),
  ).toThrow("does not match the resource kind and HTTP method");
  expect(() => route(`${CHECK}/comment/:id`, { ...write, methods: ["POST"], minimum: "commenter", operation: "comment.create" }, "POST")).toThrow(
    "requires the fixed mobile operation handler",
  );
});

it("lets commenters create only comments on a locked page and accepts only unlocking on the unlock operation", async () => {
  const write = { ...base, guests: false } as const;
  route(`${CHECK}/comments/:id`, { ...write, methods: ["POST"], minimum: "commenter", operation: "comment.create" }, "POST", {
    handler: mobileOperationHandler,
  });
  route(`${CHECK}/unlock/:id`, { ...write, methods: ["PATCH"], minimum: "editor", operation: "page.unlock" }, "PATCH", { handler: mobileOperationHandler });
  const admin = await setupAdmin(app);
  const member = await inviteUser(app, admin, MEMBER);
  const anon = new Client(app);
  const id = await admin.createPage(await admin.personalWorkspace(), "Original title");
  expect((await admin.put(`/api/pages/${id}/shares`, { userId: await member.id(), role: "commenter" })).statusCode).toBe(200);
  expect((await admin.patch(`/api/pages/${id}`, { locked: true })).statusCode).toBe(200);
  const commenter = bearer((await signInDevice(anon, member)).access_token);
  const owner = bearer((await signInDevice(anon, admin)).access_token);
  expect((await anon.post(`${CHECK}/comments/${id}`, { body: "A comment", title: "Wrong" }, commenter)).statusCode).toBe(400);
  const comment = await anon.post(`${CHECK}/comments/${id}`, { body: "A comment" }, commenter);
  expect(comment.statusCode, comment.body).toBe(200);
  expect((await admin.get(`/api/pages/${id}/comments`)).json().threads).toHaveLength(1);
  for (const body of [{ locked: true }, { locked: false, title: "Wrong" }, { title: "Wrong" }]) {
    expect((await anon.request("PATCH", `${CHECK}/unlock/${id}`, body, owner)).statusCode).toBe(400);
  }
  expect((await anon.request("PATCH", `${CHECK}/unlock/${id}`, { locked: false }, commenter)).statusCode).toBe(403);
  expect((await admin.get(`/api/pages/${id}`)).json().page).toMatchObject({ title: "Original title", locked: true });
  expect((await anon.request("PATCH", `${CHECK}/unlock/${id}`, { locked: false }, owner)).statusCode).toBe(200);
  expect((await admin.get(`/api/pages/${id}`)).json().page).toMatchObject({ title: "Original title", locked: false });
});
