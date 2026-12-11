import { createHash, randomBytes } from "node:crypto";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { ADMIN, Client } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { readPendingTour } from "../../src/setup/browser";
import { createSpaceOrder, prepareSpaceMove } from "../../src/spaces/order";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const roles = ["admin", "owner", "editor", "commenter", "viewer", "guest"];
const cleanup = [];
let fixture;
beforeAll(async () => {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const admin = new Client(instance.app);
  admin.cookie = instance.cookie;
  const owner = await catalogMember(instance.app, admin, "Owner");
  const team = await catalogSpace(owner, "Team");
  const other = await catalogSpace(owner, "Other");
  const page = await owner.createPage(team, "Shared page");
  const guest = await catalogGuest(instance.app, owner, page);
  const browsers = { admin, owner, guest };
  for (const role of ["editor", "commenter", "viewer"]) browsers[role] = await catalogMember(instance.app, admin, role);
  for (const role of ["admin", "editor", "commenter", "viewer"]) {
    for (const space of [team, other]) {
      ok(await owner.put(`/api/workspaces/${space}/members`, { userId: await browsers[role].id(), role: role === "admin" ? "viewer" : role }));
    }
  }
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Study team" })).group.id;
  const targetId = await (await catalogMember(instance.app, admin, "Target")).id();
  const root = await mkdtemp(join(tmpdir(), "nibloft-real-spaces-"));
  cleanup.push(() => removeTestTempDir(root));

  async function device(role, label = role) {
    let catalog = { profiles: [], accounts: [] };
    const secrets = new Map();
    const wire = { count: 0, dropReply: false };
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => {
          catalog = structuredClone(value);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(secrets.get(key) ?? null),
        write: async (key, value) => {
          secrets.set(key, structuredClone(value));
        },
        remove: async (key) => {
          secrets.delete(key);
        },
      },
      transport: async (request) => {
        const isCommand = request.url.endsWith(mobileApiPrefix + "/commands");
        if (isCommand) wire.count++;
        const response = await local.transport(request);
        if (isCommand && wire.dropReply) {
          wire.dropReply = false;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        return response;
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "spaces-integration" }),
    });
    const server = await client.connectServer(instance.issuer);
    const { handle, authorizeUrl } = await client.beginAuthorization(server, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, browsers[role].cookie));
    const manager = new ReplicaManager(nodeSql, nodeFiles(join(root, label)));
    const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
    cleanup.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
    });
    const context = { account: identity.userId, guest: role === "guest", online: true, operations: server.descriptor.operations };
    const operation = createSpaceOrder({
      context: () => context,
      read: engine.readSpaceCatalog,
      refresh: engine.refreshSpaceCatalog,
      send: engine.sendSpaceOrder,
    });
    const plan = (catalog, space = team, offset = -1) => prepareSpaceMove(context, catalog, space, offset);
    const request = client.forAccount(identity).request;
    return { engine, replica, operation, identity, plan, request, wire, profile: server };
  }

  const db = instance.app.db.$client;
  const storedOrder = (userId) => JSON.parse(db.prepare("SELECT space_order FROM users WHERE id = ?").pluck().get(userId));
  fixture = { device, browsers, db, storedOrder, team, other, groupId, targetId };
}, 120_000);

afterAll(async () => {
  for (const stop of cleanup.reverse()) await stop();
});

const signal = new AbortController().signal;
it.each(roles.slice(0, -1))(
  "matches the browser's stored sidebar order and a second client for %s",
  async (role) => {
    const { device, browsers, storedOrder, team } = fixture;
    const client = await device(role);
    const second = await device(role, role + "-second");
    const browser = browsers[role];
    const before = await client.engine.refreshSpaceCatalog();
    const intent = client.plan(before);
    const userId = client.identity.userId;
    expect(before.readAt).toBeGreaterThan(0);
    expect(client.engine.getSnapshot().phase).toBe("idle");
    expect(await client.engine.readSpaceCatalog()).toEqual(before);
    expect(ok(await browser.post("/api/workspaces/order", { workspaceIds: intent.ids }))).toEqual({ ok: true });
    const expected = storedOrder(userId);
    ok(await browser.post("/api/workspaces/order", { workspaceIds: before.spaces.map(({ id }) => id) }));
    if (role === "owner") client.wire.dropReply = true;
    expect(await client.operation.run(client.plan(await client.engine.refreshSpaceCatalog(), team), signal)).toEqual({ notice: "saved" });
    expect(client.wire.count).toBe(1);
    expect(storedOrder(userId)).toEqual(expected);
    expect((await second.engine.refreshSpaceCatalog()).spaces.map(({ id }) => id)).toEqual(expected);
    expect(ok(await browser.get("/api/workspaces")).workspaces.map(({ id }) => id)).toEqual(expected);
    expect(await client.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  },
  120_000,
);

it("does not offer guest order or expose space roles, and the server drops inaccessible IDs from a raw command", async () => {
  const { device, browsers, storedOrder } = fixture;
  const guest = await device("guest");
  const snapshot = await guest.engine.refreshSpaceCatalog();
  expect(snapshot.spaces).toEqual([]);
  expect(ok(await browsers.guest.get("/api/workspaces")).workspaces).toEqual([]);
  expect(() => guest.plan(snapshot)).toThrow("guest");
  const before = storedOrder(guest.identity.userId);
  expect(await guest.engine.sendSpaceOrder([fixture.team], snapshot, signal, async () => {})).toMatchObject({ outcome: "applied" });
  expect(storedOrder(guest.identity.userId)).toEqual(before);
}, 120_000);

it("fences an open sheet when the browser changes the account’s space role", async () => {
  const { device, browsers, team, storedOrder } = fixture;
  const ipad = await device("viewer", "viewer-role-change");
  const before = await ipad.engine.refreshSpaceCatalog();
  const intent = ipad.plan(before, team, before.spaces[0].id === team ? 1 : -1);
  const order = storedOrder(ipad.identity.userId);
  ok(await browsers.owner.put(`/api/workspaces/${team}/members`, { userId: ipad.identity.userId, role: "editor" }));
  expect(await ipad.operation.run(intent, signal)).toEqual({ notice: "changed" });
  expect(ipad.wire.count).toBe(0);
  expect(storedOrder(ipad.identity.userId)).toEqual(order);
  expect((await ipad.engine.readSpaceCatalog()).spaces.find(({ id }) => id === team).role).toBe("editor");
  ok(await browsers.owner.put(`/api/workspaces/${team}/members`, { userId: ipad.identity.userId, role: "viewer" }));
}, 120_000);

it.each(roles)(
  "applies the S16 role contract to a %s device with browser parity",
  async (role) => {
    const { device, db, groupId, targetId, browsers } = fixture;
    const ipad = await device(role, role + "-admission");
    const browser = browsers[role];
    const owner = browsers.owner;
    const userId = ipad.identity.userId;
    const isOwner = role === "owner";
    const isGuest = role === "guest";
    const generation = (await ipad.engine.refreshSpaceCatalog()).generation;
    // Keep the browser and device mutations on separate spaces with equivalent grants.
    const browserSpace = await catalogSpace(owner, "Admission team");
    const deviceSpace = await catalogSpace(owner, "Admission team");
    if (!isOwner && !isGuest) {
      for (const id of [browserSpace, deviceSpace]) {
        ok(await owner.put(`/api/workspaces/${id}/members`, { userId, role: role === "admin" ? "viewer" : role }));
      }
    }

    async function compare(method, route, { body, error } = {}) {
      const expected = await browser.request(method, route.replace(":space", browserSpace), body);
      const request = ipad.request(route.replace(":space", deviceSpace), {
        method,
        body,
        ...(method !== "GET" && { generation, idempotencyKey: uuid7(randomBytes(16), Date.now()) }),
      });
      const label = `${role} ${method} ${route}`;
      if (error) {
        expect(expected.json().error, label).toBe(error);
        await expect(request, label).rejects.toMatchObject({ details: { status: expected.statusCode, serverCode: error } });
        return;
      }
      const baseline = ok(expected);
      const actual = await request;
      expect(actual.status, label).toBe(expected.statusCode);
      if (method === "POST" && route === "/api/workspaces") {
        expect(actual.data, label).toEqual({ workspace: { ...baseline.workspace, id: expect.any(String) } });
        expect(actual.data.workspace.id, label).not.toBe(baseline.workspace.id);
      } else {
        expect(actual.data, label).toEqual(baseline);
      }
      return actual.data;
    }

    const workspace = "/api/workspaces/:space";
    const members = workspace + "/members";
    const ownerOnly = isOwner ? undefined : "not_found";
    const guestForbidden = isGuest ? "guest_forbidden" : undefined;
    const identity = { name: "Renamed team", icon: "🌊" };
    await compare("POST", "/api/workspaces", { body: { name: "New space" }, error: guestForbidden });
    await compare("PATCH", workspace, { body: { name: identity.name }, error: ownerOnly });
    await compare("PATCH", workspace, { body: { icon: identity.icon }, error: ownerOnly });
    await compare("GET", members, { error: isGuest ? "not_found" : undefined });
    await compare("PUT", members, { body: { userId: targetId, role: "editor" }, error: ownerOnly });
    const lookup = (id) => `/api/workspaces/${id}/member-lookup?email=target@example.com`;
    const browserLookup = await browser.get(lookup(browserSpace));
    expect(browserLookup.statusCode).toBe(401);
    expect(browserLookup.json().error).toBe("unauthorized");
    const deviceLookup = ipad.request(lookup(deviceSpace));
    if (isOwner) {
      expect(await deviceLookup).toMatchObject({ status: 200, data: { user: { id: targetId, email: "target@example.com" } } });
    } else {
      await expect(deviceLookup).rejects.toMatchObject({ details: { status: isGuest ? 403 : 404, serverCode: guestForbidden ?? ownerOnly } });
    }
    await compare("GET", "/api/groups", { error: guestForbidden });
    await compare("PUT", workspace + "/groups", { body: { groupId, role: "viewer" }, error: ownerOnly });
    if (isOwner) {
      expect(await compare("GET", members)).toMatchObject({
        members: expect.arrayContaining([expect.objectContaining({ userId: targetId, role: "editor" })]),
        groups: expect.arrayContaining([expect.objectContaining({ groupId, role: "viewer" })]),
      });
    }
    await compare("DELETE", members + "/" + targetId, { error: ownerOnly });
    await compare("DELETE", workspace + "/groups/" + groupId, { error: ownerOnly });
    await compare("DELETE", members + "/" + userId, { error: isOwner ? "last_owner" : isGuest ? "not_found" : undefined });

    const list = async () => ok(await owner.get("/api/workspaces")).workspaces;
    if (isOwner) {
      for (const id of [browserSpace, deviceSpace]) expect((await list()).find((space) => space.id === id)).toMatchObject(identity);
    }
    await compare("DELETE", workspace, { error: ownerOnly });
    for (const id of [browserSpace, deviceSpace]) {
      const space = (await list()).find((space) => space.id === id);
      if (isOwner) {
        expect(space).toBeUndefined();
      } else {
        expect(ok(await owner.get(`/api/workspaces/${id}/members`)).members.map((member) => member.userId)).not.toContain(targetId);
        expect(space).toMatchObject({ name: "Admission team", icon: null });
      }
    }

    // Only the tour flag is consumed by the iPad's first-sign-in flow.
    expect(ipad.profile.descriptor.operations.spaceAdmin).toMatchObject({ spaces: true, membership: true, setupAssistant: true, bootstrap: false });
    expect(ipad.profile.spaceTour).toBe(true);
    const pending = await compare("GET", "/api/onboarding");
    const readOnboarding = async () => (await ipad.request("/api/onboarding")).data;
    expect(await readPendingTour(ipad.profile.spaceTour, async () => (await ipad.request("/api/auth/me")).data.user.role, readOnboarding)).toBe(!isGuest);
    try {
      await compare("POST", "/api/onboarding/tour/done");
      expect(await readOnboarding()).toMatchObject({ tour: false });
    } finally {
      if (!isGuest) db.prepare("UPDATE users SET tour_pending = ? WHERE id = ?").run(Number(pending.tour), userId);
    }
    const adminOnly = role === "admin" ? undefined : "forbidden";
    await compare("GET", "/api/admin/setup", { error: adminOnly });
    await compare("POST", "/api/admin/setup/done", { error: adminOnly });

    // The full directory stays browser-only, and bootstrap is a separate unauthenticated flow.
    expect(ok(await browser.get("/api/users")).users).toBeInstanceOf(Array);
    expect(ok(await browser.get("/api/setup"))).toMatchObject({ needsSetup: false });
    expect((await browser.post("/api/setup", ADMIN)).json().error).toBe("already_setup");
    for (const [method, route, body] of [
      ["GET", "/api/users"],
      ["GET", "/api/setup"],
      ["POST", "/api/setup", ADMIN],
    ]) {
      await expect(ipad.request(route, { method, body }), `${role} ${method} ${route}`).rejects.toMatchObject({
        details: { status: 403, serverCode: "mobile_route_not_allowed" },
      });
    }
  },
  120_000,
);

it("keeps last-owner checks and first-run completion in the browser service", async () => {
  const { browsers, team } = fixture;
  const owner = browsers.owner;
  const ownerId = await owner.id();
  const path = `/api/workspaces/${team}/members`;
  expect((await owner.delete(path + "/" + ownerId)).json().error).toBe("last_owner");
  expect((await owner.put(path, { userId: ownerId, role: "viewer" })).json().error).toBe("last_owner");
  expect(ok(await owner.get("/api/onboarding")).tour).toBe(true);
  ok(await owner.post("/api/onboarding/tour/done"));
  expect(ok(await owner.get("/api/onboarding")).tour).toBe(false);
  expect(ok(await browsers.guest.get("/api/onboarding")).tour).toBe(false);
});
