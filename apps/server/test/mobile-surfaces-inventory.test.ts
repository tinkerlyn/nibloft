import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index.js";
import { devicePolicy } from "../src/mobile/access/registry.js";
import { sharingPublicRoutes } from "../src/mobile/parity/sharing/inventory.js";
import { ADMIN, Client, inviteUser, makeApp } from "./helpers.js";
import { PATH } from "./mobile-session-helpers.js";
import { createHeaders, incarnation, json, mobileSurfaces as root, surfaceDevice, surfaceInventory } from "./fixtures/mobile-surfaces.js";

const registered = vi.hoisted(() => new Set<string>());
const beforeHandler = vi.hoisted(() => ({ run: undefined as ((db: Db) => void) | undefined }));
vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", (route) => {
        for (const method of [route.method].flat()) registered.add(method + " " + route.url);
        if (!route.url.startsWith(root + "/")) return;
        const handler = route.handler;
        route.handler = function (req, reply) {
          if (req.headers["x-test-surface-transition"]) beforeHandler.run?.(req.server.db);
          return handler.call(this, req, reply);
        };
      });
      return app;
    },
  };
});

const actors = ["owner", "administrator", "member", "direct guest", "group guest", "viewer", "commenter", "editor", "revoked device"] as const;
type Actor = (typeof actors)[number];
const accounts = new Map<Actor, { browser: Client; headers: Record<string, string> }>();
const page = randomUUID();
const sheet = randomUUID();
const token = "surface-inventory-link";
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let space: string;
let parent: string;
let database: string;

async function guest(name: string) {
  const email = name.replace(" ", "-") + "@example.test";
  const browser = new Client(app);
  const { url } = json(await owner.post("/api/pages/" + parent + "/guests", { email, role: "editor" }));
  json(await browser.post("/api/invitations/" + url.split("/invite/")[1] + "/accept", { name, email, password: "surface-guest", locale: "en" }));
  return browser;
}

beforeAll(async () => {
  app = await makeApp();
  owner = new Client(app);
  anon = new Client(app);
  json(await owner.post("/api/setup", { ...ADMIN, locale: "en" }));
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(incarnation);
  json(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  space = json(await owner.post("/api/workspaces", { name: "Surfaces" })).workspace.id;
  parent = await owner.createPage(space, "Drawing folder");
  database = json(await owner.post("/api/databases", { workspaceId: space, parentId: parent, title: "Drawings" })).database.id;
  json(
    await owner.post(
      "/api/pages",
      { id: page, initialSheetId: sheet, workspaceId: space, parentId: parent, pageType: "notebook" },
      createHeaders(randomUUID()),
    ),
  );
  app.db.$client.prepare("INSERT INTO public_links (page_id, token) VALUES (?, ?)").run(page, token);

  const group = json(await owner.post("/api/admin/groups", { name: "Guest editors" })).group.id;
  for (const name of actors) {
    const ownerBrowser = name === "owner" || name === "revoked device";
    const browser = ownerBrowser
      ? owner
      : name.endsWith("guest")
        ? await guest(name)
        : await inviteUser(app, owner, {
            name,
            email: name + "@example.test",
            password: "surface-member",
            locale: "en",
          });
    const id = await browser.id();
    if (name === "administrator") app.db.$client.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(id);
    if (name === "group guest") {
      json(await owner.request("DELETE", "/api/pages/" + parent + "/shares/" + id));
      app.db.$client.prepare("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)").run(group, id);
      json(await owner.put("/api/pages/" + parent + "/group-shares", { groupId: group, role: "editor" }));
    }
    if (name === "viewer" || name === "commenter" || name === "editor") {
      json(await owner.put("/api/workspaces/" + space + "/members", { userId: id, role: name }));
    }
    const headers = await surfaceDevice(app, browser);
    if (name === "revoked device") {
      const { session } = json(await anon.request("GET", PATH + "/current", undefined, headers));
      expect((await owner.delete(PATH + "/" + session.id)).statusCode).toBe(204);
    }
    accounts.set(name, { browser, headers });
  }
}, 30_000);

afterAll(async () => {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

it("lists every registered surface route and its device admission in the README", () => {
  const applicable = [...registered].filter((key) =>
    /\/api\/(?:mobile\/v1\/surfaces(?:\/|$)|import\/surface|capabilities$)|\/surface(?:\/|$)|\/pages\/:id\/body$|^POST \/api\/(?:pages|databases\/:id\/rows)$/.test(
      key,
    ),
  );
  expect(applicable.sort()).toEqual(surfaceInventory.map(({ key }) => key).sort());
  for (const { key, admitted, right, reason } of surfaceInventory) {
    expect(!!devicePolicy(app.mobileScopes.get(key)), key).toBe(admitted);
    expect(right, key).toBeTruthy();
    expect(reason, key).toBeTruthy();
  }
});

function operationPayload() {
  return {
    operations: [
      {
        opId: randomUUID(),
        incarnation,
        generation: 1,
        baseSeq: 1,
        mutations: [
          {
            op: "create",
            item: { id: randomUUID(), scopeId: sheet, order: "a0", type: "text", payload: { x: 0, y: 0, text: "Note", size: 20, color: "default" } },
          },
        ],
      },
    ],
  };
}

function requestInputs(browserPath: string) {
  if (browserPath === "/api/pages") {
    return {
      body: { id: randomUUID(), initialSheetId: randomUUID(), workspaceId: space, parentId: parent, pageType: "notebook" },
      headers: createHeaders(randomUUID()),
    };
  }
  if (browserPath === "/api/databases/:id/rows") {
    return { body: { id: randomUUID(), pageType: "whiteboard" }, headers: createHeaders(randomUUID()) };
  }
  return { body: browserPath.endsWith("/ops") ? operationPayload() : undefined, headers: {} };
}

const result = (response: LightMyRequestResponse) => [response.statusCode, response.body && response.json().error];
const errors = (response: LightMyRequestResponse) => (response.body ? response.json().error : undefined);

it.each(actors)("matches the browser inventory for %s", async (name) => {
  const { browser, headers } = accounts.get(name)!;
  const revoked = name === "revoked device";
  const editor = ["owner", "direct guest", "group guest", "editor", "revoked device"].includes(name);
  const accessible = editor || name === "viewer" || name === "commenter";
  for (const row of surfaceInventory) {
    const address = (url: string) =>
      url
        .replace(":token", token)
        .replace(":pageId", page)
        .replace(":scopeId", sheet)
        .replace(":id", row.browser === "/api/databases/:id/rows" ? database : page);
    const input = requestInputs(row.browser);
    const mobileBody = row.url === root + "/rows" ? { ...input.body, databaseId: database } : input.body;
    const device = await anon.request(row.method, address(row.url), mobileBody, { ...headers, ...input.headers });
    const web = await browser.request(row.method, address(row.browser), input.body, input.headers);
    const context = name + " " + row.key;
    const expectedWeb =
      row.browser === "/api/import/surface"
        ? name.endsWith("guest")
          ? 403
          : 400
        : /\/api\/(capabilities|public\/)/.test(row.browser)
          ? 200
          : row.browser.endsWith("/ops")
            ? editor
              ? 200
              : accessible
                ? 403
                : 404
            : row.method === "POST"
              ? editor
                ? 200
                : 404
              : accessible
                ? 200
                : 404;
    expect(web.statusCode, context + " " + web.body).toBe(expectedWeb);
    if (sharingPublicRoutes.has(row.key)) {
      const anonymous = await anon.request(row.method, address(row.url));
      expect(device.statusCode, context).toBe(anonymous.statusCode);
      expect(device.body, context).toBe(anonymous.body);
    } else if (revoked) {
      expect(device.statusCode, context).toBe(401);
      if (row.method !== "HEAD") expect(errors(device), context).toBe("session_revoked");
    } else if (!row.admitted) {
      expect(device.statusCode, context).toBe(403);
      if (row.method !== "HEAD") expect(errors(device), context).toBe("mobile_route_not_allowed");
    } else {
      expect(result(device), context).toEqual(result(web));
      if (web.statusCode !== 200) continue;
      if (row.url.endsWith("/ops")) {
        const first = web.json().results[0];
        expect(first, context).toMatchObject({ outcome: "applied", replayed: true });
        expect(device.json().results[0], context).toEqual({ ...first, replayed: false });
      } else if (row.url.endsWith("/body")) {
        const { assets, surface, ...rest } = device.json();
        const { surface: webSurface, ...webRest } = web.json();
        expect(assets.pageId, context).toBe(page);
        expect(surface.boardScopeId, context).toBe(webSurface.boardScopeId);
        expect(rest, context).toEqual(webRest);
      } else {
        expect(device.json(), context).toEqual(web.json());
      }
    }
  }
});

it("rechecks the lock after admission and inside the operations transaction", async () => {
  const { headers } = accounts.get("owner")!;
  const count = () => app.db.$client.prepare("SELECT count(*) FROM surface_receipts").pluck().get();
  const before = count();
  beforeHandler.run = (db) => db.$client.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(page);
  try {
    const response = await anon.post(root + "/" + page + "/ops", operationPayload(), { ...headers, "x-test-surface-transition": "1" });
    expect(json(response, 423).error).toBe("locked");
    expect(count()).toBe(before);
  } finally {
    beforeHandler.run = undefined;
    app.db.$client.prepare("UPDATE pages SET locked = 0 WHERE id = ?").run(page);
  }
});

it("binds the scope ID at admission before the item handler runs", async () => {
  const { headers } = accounts.get("owner")!;
  const entered = vi.fn();
  beforeHandler.run = entered;
  try {
    const response = await anon.request("GET", root + "/" + page + "/scopes/" + randomUUID() + "/items", undefined, {
      ...headers,
      "x-test-surface-transition": "1",
    });
    expect(json(response, 404).error).toBe("not_found");
    expect(entered).not.toHaveBeenCalled();
  } finally {
    beforeHandler.run = undefined;
  }
});

it("rejects Documents, databases and Document rows at admission on every surface-targeted route", async () => {
  const { headers } = accounts.get("owner")!;
  const { row } = json(await owner.post("/api/databases/" + database + "/rows", { title: "Document row" }));
  const targets = [parent, database, row.id];
  const entered = vi.fn();
  const routes = surfaceInventory.filter(({ admitted, url }) => admitted && url.startsWith(root + "/:id/"));
  beforeHandler.run = entered;
  try {
    for (const { method, url } of routes) {
      for (const target of targets) {
        const address = url.replace(":id", target).replace(":scopeId", sheet);
        const payload = method === "POST" ? operationPayload() : undefined;
        const response = await anon.request(method, address, payload, { ...headers, "x-test-surface-transition": "1" });
        expect(json(response, 404).error, address).toBe("not_found");
      }
    }
    expect(entered).not.toHaveBeenCalled();
  } finally {
    beforeHandler.run = undefined;
  }
});

it("checks device revocation again after admission for every surface handler", async () => {
  const count = () => app.db.$client.prepare("SELECT count(*) FROM surface_heads").pluck().get();
  const before = count();
  for (const row of surfaceInventory.filter(({ url }) => url.startsWith(root + "/"))) {
    const headers = await surfaceDevice(app, owner);
    const { session } = json(await anon.request("GET", PATH + "/current", undefined, headers));
    const url = row.url.replace(":id", page).replace(":scopeId", sheet);
    const input = requestInputs(row.browser);
    const body = row.url === root + "/rows" ? { ...input.body, databaseId: database } : input.body;
    beforeHandler.run = (db) => db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), session.id);
    try {
      const response = await anon.request(row.method, url, body, { ...headers, ...input.headers, "x-test-surface-transition": "1" });
      expect(json(response, 401).error, row.key).toBe("session_revoked");
    } finally {
      beforeHandler.run = undefined;
    }
  }
  expect(count()).toBe(before);
});
