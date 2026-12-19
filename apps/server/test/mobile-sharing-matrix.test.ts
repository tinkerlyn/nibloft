import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { groupMembers, users } from "../src/db/schema.js";
import { devicePolicy } from "../src/mobile/access/registry.js";
import { sharingPublicRoutes } from "../src/mobile/parity/sharing/inventory.js";
import { catalogGuest, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";
import { admittedSharing, isSharingRoute, sharingInventory } from "./mobile-sharing-inventory.js";
import { formFixture, formSource, sharingHeaders } from "./mobile-sharing-fixtures.js";
import { eq } from "drizzle-orm";

const registered = vi.hoisted(() => new Set<string>());
vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", (route) => {
        if (isSharingRoute(route.url)) {
          for (const method of [route.method].flat()) registered.add(`${method} ${route.url}`);
        }
      });
      return app;
    },
  };
});

const roles = ["owner", "administrator", "member", "guest direct", "guest through group", "viewer", "commenter", "editor", "revoked"] as const;
type Role = (typeof roles)[number];
// The browser status for each role in the order above. A revoked device belongs to the owner.
const expectedBrowserStatus: Record<string, readonly [number, number, number, number, number, number, number, number, number]> = {
  "GET /api/groups": [200, 200, 200, 403, 403, 200, 200, 200, 200],
  "GET /api/users/lookup": [200, 200, 200, 403, 403, 200, 200, 200, 200],
  "GET /api/pages/:id/shares": [200, 404, 200, 200, 200, 200, 200, 200, 200],
  "PUT /api/pages/:id/shares": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "DELETE /api/pages/:id/shares/:userId": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "PUT /api/pages/:id/group-shares": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "DELETE /api/pages/:id/group-shares/:groupId": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "POST /api/pages/:id/guests": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "DELETE /api/pages/:id/guests/:invitationId": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "GET /api/pages/:id/public-link": [200, 404, 200, 404, 200, 404, 404, 404, 200],
  "PUT /api/pages/:id/public-link": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "DELETE /api/pages/:id/public-link": [200, 404, 200, 403, 403, 404, 404, 404, 200],
  "GET /api/buttons/public-link": [200, 404, 200, 200, 200, 404, 404, 200, 200],
  "PUT /api/buttons/public-link": [200, 404, 200, 403, 403, 404, 404, 200, 200],
  "DELETE /api/buttons/public-link": [200, 404, 200, 403, 403, 404, 404, 200, 200],
  "GET /api/admin/guests": [403, 200, 403, 403, 403, 403, 403, 403, 403],
  "GET /api/admin/invitations": [403, 200, 403, 403, 403, 403, 403, 403, 403],
  "POST /api/admin/invitations": [403, 200, 403, 403, 403, 403, 403, 403, 403],
  "DELETE /api/admin/invitations/:id": [403, 200, 403, 403, 403, 403, 403, 403, 403],
};
const accounts = new Map<Role, Client>();
let app: FastifyInstance;
let anon: Client;
let admin: Client;
let owner: Client;
let page: string;
let groupId: string;
let targetId: string;
let publish: Awaited<ReturnType<typeof formFixture>>["publish"];

beforeAll(async () => {
  app = await makeApp();
  anon = new Client(app);
  admin = await setupAdmin(app);
  owner = await catalogMember(app, admin, "Owner");
  const fixture = await formFixture(owner);
  ({ page, publish } = fixture);
  const target = await catalogMember(app, admin, "Target");
  targetId = await target.id();
  app.db.update(users).set({ emailVerified: true }).where(eq(users.id, targetId)).run();
  groupId = ok(await admin.post("/api/admin/groups", { name: "Share target" })).group.id;
  const inherited = ok(await admin.post("/api/admin/groups", { name: "Inherited" })).group.id;
  const guestDirect = await catalogGuest(app, owner, page);
  const guestGroup = await catalogMember(app, admin, "Grouped");
  const groupedId = await guestGroup.id();
  ok(await owner.put(`/api/pages/${page}/group-shares`, { groupId: inherited, role: "full" }));
  ok(await admin.put(`/api/admin/groups/${inherited}/members`, { userId: groupedId }));
  // The web prevents adding a guest to a group. Seed a pre-existing membership to exercise that boundary.
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, groupedId)).run();
  expect(app.db.select().from(groupMembers).where(eq(groupMembers.userId, groupedId)).get()).toBeDefined();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: await guestDirect.id(), role: "editor" }));

  accounts.set("owner", owner);
  accounts.set("administrator", admin);
  accounts.set("guest direct", guestDirect);
  accounts.set("guest through group", guestGroup);
  accounts.set("revoked", owner);
  for (const role of ["member", "viewer", "commenter", "editor"] as const) {
    const browser = await catalogMember(app, admin, role);
    accounts.set(role, browser);
    ok(await owner.put(`/api/pages/${page}/shares`, { userId: await browser.id(), role: role === "member" ? "full" : role }));
  }
});

afterAll(async () => {
  await app.close();
  app.db.$client.close();
});

it("accounts for every registered sharing method and its exact admission", () => {
  expect(sharingInventory.map(({ key }) => key).sort()).toEqual([...registered].sort());
  expect(Object.keys(expectedBrowserStatus).sort()).toEqual(admittedSharing.map(({ key }) => key).sort());
  for (const row of sharingInventory) {
    const entry = app.mobileScopes.get(row.key);
    expect(!!devicePolicy(entry), row.key).toBe(row.admitted);
    expect(row.online, row.key).toBe(row.admitted ? "Yes" : "—");
    expect(row.reason, row.key).toBeTruthy();
    expect(entry?.credentials === "legacy" && !!entry.ignoreDeviceBearer, row.key).toBe(sharingPublicRoutes.has(row.key));
  }
});

it("declares the page role each sharing handler checks", () => {
  for (const row of admittedSharing.filter(({ url }) => url.startsWith("/api/pages/") || url.startsWith("/api/buttons/"))) {
    const minimum = row.role.startsWith("Full") ? "full" : row.role.startsWith("Editor") ? "editor" : "viewer";
    expect(devicePolicy(app.mobileScopes.get(row.key)), row.key).toMatchObject({ kind: "account", target: "self", minimum });
  }
});

const params = (invitationId: string) => ({ id: page, groupId, userId: targetId, invitationId });
function requestFor(row: (typeof admittedSharing)[number], invitationId: string) {
  const bound = params(invitationId);
  let url = row.url.replace(/:(\w+)/g, (_, field: keyof typeof bound) => bound[field]);
  let body: object | undefined;
  switch (row.key) {
    case "GET /api/users/lookup":
      url += "?email=target@example.com";
      break;
    case "POST /api/admin/invitations":
      body = { role: "member" };
      break;
    case "POST /api/pages/:id/guests":
      body = { email: "target@example.com", role: "viewer" };
      break;
    case "PUT /api/pages/:id/group-shares":
      body = { groupId, role: "viewer" };
      break;
    case "PUT /api/pages/:id/shares":
      body = { userId: targetId, role: "viewer" };
      break;
    case "PUT /api/pages/:id/public-link":
      body = { includeSubpages: false };
      break;
    case "GET /api/buttons/public-link":
      url += `?pageId=${page}&blockId=${formSource.blockId}`;
      break;
    case "PUT /api/buttons/public-link":
      body = { ...formSource, pageId: page, expiresAt: null };
      break;
    case "DELETE /api/buttons/public-link":
      body = { ...formSource, pageId: page };
      break;
  }
  return { url, body };
}

it.each(roles)("compares browser and device answers for %s", async (role) => {
  const browser = accounts.get(role)!;
  const auth = bearer((await signInDevice(anon, browser)).access_token);
  const pageInvitation = ok(await owner.post(`/api/pages/${page}/guests`, { email: "pending@example.com", role: "viewer" }));
  ok(await owner.put(`/api/pages/${page}/public-link`, {}));
  ok(await owner.put("/api/buttons/public-link", { ...formSource, pageId: page, publish }));
  if (role === "revoked") {
    const current = ok(await anon.request("GET", PATH + "/current", undefined, auth));
    expect((await anon.request("DELETE", PATH + "/" + current.session.id, undefined, auth)).statusCode).toBe(204);
  }
  for (const row of admittedSharing) {
    const { url, body } = requestFor(row, pageInvitation.invitation.id);
    const roleIndex = roles.indexOf(role);
    const remoteAddress = `192.0.2.${roleIndex + 1}`;
    const request = (headers: Record<string, string>) => app.inject({ method: row.method, url, payload: body, headers, remoteAddress });
    const web = await request({ cookie: browser.cookie });
    const ipad = await request(row.method === "GET" ? auth : sharingHeaders(app, auth));
    const expected = expectedBrowserStatus[row.key]![roleIndex];
    expect(web.statusCode, row.key).toBe(expected);
    if (expected === 404) expect(web.json().error, row.key).toBe("not_found");
    if (expected === 403) {
      const error = role.startsWith("guest") && !row.url.startsWith("/api/admin/") ? "guest_forbidden" : "forbidden";
      expect(web.json().error, row.key).toBe(error);
    }
    if (role === "revoked") {
      expect(ipad.statusCode, row.key).toBe(401);
      expect(ipad.json().error, row.key).toBe("session_revoked");
    } else if (role === "administrator" && row.role === "Administrator" && row.method !== "GET") {
      expect(ipad.statusCode, row.key).toBe(403);
      expect(ipad.json().error, row.key).toBe("step_up_required");
    } else if (role === "administrator" && row.key === "GET /api/admin/guests") {
      expect(ipad.statusCode).toBe(expected);
      expect(ipad.json().guests).toEqual(
        web.json().guests.map(({ id, name, email, avatarUrl, role, disabled, createdAt, pages }: Record<string, unknown>) => ({
          id,
          name,
          email,
          avatarUrl,
          role,
          disabled,
          createdAt,
          pages,
        })),
      );
    } else {
      expect(ipad.statusCode, row.key).toBe(expected);
      expect(ipad.json(), row.key).toEqual(web.json());
    }
    if (row.key === "GET /api/pages/:id/shares" && role.startsWith("guest")) {
      expect(ipad.statusCode).toBe(200);
      expect(ipad.json()).toMatchObject({ groupShares: [], pendingGuests: [] });
    }
  }
});
