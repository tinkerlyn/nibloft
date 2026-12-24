import { createHash, randomBytes } from "node:crypto";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { storageAllocations, teamMembers, teams, workspaceOwnership } from "../../../server/src/db/schema.ts";
import { patchPolicy } from "../../../server/src/policy.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { ADMIN, Client } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { RECOVERED_TEXT, recoveryUpdate } from "../../src/document/edit/access";
import { readPendingTour } from "../../src/setup/browser";
import { storageChanged } from "../../src/policy/member-storage";
import { canWriteSpace, spaceAdminClient } from "../../src/spaces/admin";
import { writeSpace } from "../../src/spaces/operation";
import { createSpaceOrder, prepareSpaceMove } from "../../src/spaces/order";
import { ReplicaManager } from "../../src/storage/manager";
import { appendDocumentUpdate } from "../../src/storage";
import { SyncEngine } from "../../src/sync";
import { uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { advanceCatalogWindow } from "../fixtures/catalog-clock.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const roles = ["admin", "owner", "editor", "commenter", "viewer", "guest"];
const cleanup = [];
async function startFixture() {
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
  const browsers = {
    admin,
    owner,
    guest,
    deleteOwner: await catalogMember(instance.app, admin, "DeleteOwner"),
    replayOwner: await catalogMember(instance.app, admin, "ReplayOwner"),
  };
  for (const role of ["editor", "commenter", "viewer"]) browsers[role] = await catalogMember(instance.app, admin, role);
  for (const role of ["admin", "editor", "commenter", "viewer"]) {
    for (const space of [team, other]) {
      ok(await owner.put(`/api/workspaces/${space}/members`, { userId: await browsers[role].id(), role: role === "admin" ? "viewer" : role }));
    }
  }
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Study team" })).group.id;
  const targetId = await (await catalogMember(instance.app, admin, "Target")).id();
  instance.app.db.$client.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(targetId);
  for (const [name, disabled] of [
    ["Hidden", 0],
    ["Disabled", 1],
  ]) {
    const id = await (await catalogMember(instance.app, admin, name)).id();
    instance.app.db.$client.prepare("UPDATE users SET email_verified = ?, disabled = ? WHERE id = ?").run(disabled, disabled, id);
  }
  const root = await mkdtemp(join(tmpdir(), "nibloft-real-spaces-"));
  cleanup.push(() => removeTestTempDir(root));

  async function device(role, label = role) {
    let catalog = { profiles: [], accounts: [] };
    const secrets = new Map();
    const wire = { count: 0, dropReply: false, writes: [], policies: [], adminWrite: undefined };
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
        const writing = request.url.includes("/api/workspaces") && request.method !== "GET";
        const sent = writing && { url: request.url, method: request.method, body: request.body, key: request.headers["idempotency-key"] };
        if (sent) {
          wire.writes.push(sent);
          await wire.adminWrite?.("before", sent);
        }
        if (isCommand) wire.count++;
        const response = await local.transport(request);
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/policy")) wire.policies.push([pathname.slice(mobileApiPrefix.length), response.status]);
        if (sent) await wire.adminWrite?.("after", sent);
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
    const partition = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
    let replica = await manager.open(partition);
    cleanup.push(() => replica.close());
    const openEngine = (value) =>
      SyncEngine.open(value, {
        transport: connectionTransport(client, identity),
        digest: async (value) => createHash("sha256").update(value).digest(),
        randomBytes,
      });
    const engine = openEngine(replica);
    const context = { account: identity.userId, guest: role === "guest", online: true, operations: server.descriptor.operations };
    const operation = createSpaceOrder({
      context: () => context,
      read: engine.readSpaceCatalog,
      refresh: engine.refreshSpaceCatalog,
      send: engine.sendSpaceOrder,
    });
    const plan = (catalog, space = team, offset = -1) => prepareSpaceMove(context, catalog, space, offset);
    const request = client.forAccount(identity).request;
    return {
      engine,
      replica,
      operation,
      identity,
      plan,
      request,
      wire,
      profile: server,
      client,
      async relaunch() {
        await replica.close();
        replica = await new ReplicaManager(nodeSql, nodeFiles(join(root, label))).open(partition);
        return { engine: openEngine(replica), replica };
      },
    };
  }

  const db = instance.app.db.$client;
  const storedOrder = (userId) => JSON.parse(db.prepare("SELECT space_order FROM users WHERE id = ?").pluck().get(userId));
  return { app: instance.app, device, browsers, db, storedOrder, team, other, groupId, targetId };
}

let fixture;
beforeAll(async () => {
  fixture = await startFixture();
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
    const started = performance.now();
    expect(await client.operation.run(client.plan(await client.engine.refreshSpaceCatalog(), team), signal)).toEqual({ notice: "saved" });
    expect(performance.now() - started).toBeLessThan(1_500);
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
  advanceCatalogWindow();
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

    // The tour remains available after either browser or device sign-in.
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

function adminServices(device, engine = device.engine) {
  return {
    engine,
    client: spaceAdminClient(device.request),
    accountId: device.identity.userId,
    guard: (change) => {
      if (!canWriteSpace(device.profile.descriptor.operations, change)) throw new ConnectionError("forbidden");
    },
  };
}

it("replays the persisted create after relaunch and applies the icon exactly once", async () => {
  const { device, browsers, db } = fixture;
  const ipad = await device("owner", "create-relaunch");
  let engine = ipad.engine;
  const change = { kind: "create", name: "Relaunch space", icon: "🌊" };
  ipad.wire.adminWrite = async (stage, sent) => {
    if (stage === "before") {
      const pending = await engine.spaceAdmin.pending();
      expect(pending.key).toBe(sent.key);
      expect(pending.change.kind).toBe(sent.method === "POST" ? "create" : "identity");
    }
    if (stage === "after" && ipad.wire.writes.length === 1) throw new ConnectionError("timeout", { delivery: "unknown" });
  };
  await expect(writeSpace(adminServices(ipad), change, signal)).rejects.toMatchObject({ code: "timeout" });
  const first = ipad.wire.writes[0];
  const pending = await engine.spaceAdmin.pending();
  expect(pending).toMatchObject({ key: first.key, change });
  ({ engine } = await ipad.relaunch());
  await expect(writeSpace(adminServices(ipad, engine), { ...change, name: "Changed after send" }, signal)).rejects.toMatchObject({ code: "locked" });
  expect(ipad.wire.writes).toHaveLength(1);
  const { created, refreshed } = await writeSpace(adminServices(ipad, engine), undefined, signal);
  expect(refreshed).toBe(true);
  expect((await engine.readSpaceCatalog()).spaces.find(({ id }) => id === created)).toMatchObject({ name: change.name, icon: "🌊" });
  expect(ipad.wire.writes[1]).toEqual(first);
  expect(ipad.wire.writes[2]).toMatchObject({ method: "PATCH", body: '{"icon":"🌊"}' });
  expect(ipad.wire.writes[2].key).not.toBe(first.key);
  expect(db.prepare("SELECT count(*) FROM workspaces WHERE name = ?").pluck().get(change.name)).toBe(1);
  const renamed = { kind: "identity", space: created, name: "Renamed and re-iconed", icon: "🌿" };
  expect(await writeSpace(adminServices(ipad, engine), renamed, signal)).toMatchObject({ refreshed: true });
  expect((await engine.readSpaceCatalog()).spaces.find(({ id }) => id === created)).toMatchObject({ name: renamed.name, icon: renamed.icon });
  expect(ok(await browsers.owner.get("/api/workspaces")).workspaces.find(({ id }) => id === created)).toMatchObject({
    name: renamed.name,
    icon: renamed.icon,
  });
  // A rename must omit the icon entirely. Only an explicit null removes an uploaded icon.
  ok(await browsers.owner.patch("/api/workspaces/" + created, { icon: "custom:kept" }));
  await writeSpace(adminServices(ipad, engine), { kind: "identity", space: created, name: "New name" }, signal);
  expect(ipad.wire.writes.at(-1).body).toBe('{"name":"New name"}');
  const current = async () => (await engine.readSpaceCatalog()).spaces.find(({ id }) => id === created);
  expect(await current()).toMatchObject({ name: "New name", icon: "custom:kept" });
  await writeSpace(adminServices(ipad, engine), { kind: "identity", space: created, icon: null }, signal);
  expect(await current()).toMatchObject({ name: "New name", icon: null });
  const generation = (await engine.readSpaceCatalog()).generation;
  ipad.wire.adminWrite = undefined;
  await expect(
    ipad.request("/api/workspaces", {
      method: "POST",
      body: { name: "Different body" },
      idempotencyKey: first.key,
      generation,
    }),
  ).rejects.toMatchObject({ details: { status: 409, serverCode: "idempotency_key_reused" } });
  expect(await engine.spaceAdmin.pending()).toBeUndefined();
});

it("adds by exact email, replays a lost membership reply once, confirms a concurrent role, then removes people and groups", async () => {
  // Keep the membership replay within a fresh owner's catalog snapshot budget.
  const { device, browsers, db, groupId, targetId } = await startFixture();
  const ipad = await device("owner", "manage-members");
  const services = adminServices(ipad);
  const space = await catalogSpace(browsers.owner, "Native membership");
  for (const name of ["absent", "hidden", "disabled", "guest"]) {
    await expect(services.client.lookup(space, name + "@example.com", signal)).rejects.toMatchObject({
      details: { status: 404, serverCode: "unknown_person" },
    });
  }
  expect(ipad.wire.writes).toEqual([]);
  const target = await services.client.lookup(space, "target@example.com", signal);
  expect(target.id).toBe(targetId);
  let lost = true;
  ipad.wire.adminWrite = (stage) => {
    if (stage === "after" && lost) {
      lost = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
  };
  const membership = (role, expectedRole) => ({ kind: "member", space, grant: { id: targetId, role, expectedRole } });
  await expect(writeSpace(services, membership("editor", null), signal)).rejects.toMatchObject({ code: "timeout" });
  await writeSpace(services, undefined, signal);
  expect(ipad.wire.writes[1]).toEqual(ipad.wire.writes[0]);
  expect(db.prepare("SELECT count(*) FROM audit_events WHERE action = 'workspace.member_set' AND target_id = ?").pluck().get(space)).toBe(1);
  expect((await services.client.read(space, signal)).members.find(({ userId }) => userId === targetId).role).toBe("editor");
  ok(await browsers.owner.put(`/api/workspaces/${space}/members`, { userId: targetId, role: "commenter" }));
  await expect(writeSpace(services, membership("viewer", "editor"), signal)).rejects.toMatchObject({
    details: { status: 409, serverCode: "sharing_role_conflict", currentWorkspaceRole: "commenter" },
  });
  expect(await ipad.engine.spaceAdmin.pending()).toBeUndefined();
  await writeSpace(services, membership("viewer", "commenter"), signal);
  expect((await services.client.read(space, signal)).members.find(({ userId }) => userId === targetId).role).toBe("viewer");

  expect(await services.client.groups(signal)).toContainEqual({ id: groupId, name: "Study team" });
  const group = (role, expectedRole) => ({ kind: "group", space, grant: { id: groupId, role, expectedRole } });
  await writeSpace(services, group("viewer", null), signal);
  await writeSpace(services, group("editor", "viewer"), signal);
  expect((await services.client.read(space, signal)).groups).toMatchObject([{ groupId, role: "editor" }]);
  await writeSpace(services, group(null, "editor"), signal);
  await writeSpace(services, membership(null, "viewer"), signal);
  expect(await services.client.read(space, signal)).toMatchObject({ groups: [], members: [{ userId: ipad.identity.userId, role: "owner" }] });
  for (const role of ["viewer", null]) {
    await expect(
      writeSpace(
        services,
        {
          kind: "member",
          space,
          grant: { id: ipad.identity.userId, role, expectedRole: "owner" },
        },
        signal,
      ),
    ).rejects.toMatchObject({ details: { status: 409, serverCode: "last_owner" } });
  }
});

it("leaves as a direct member and drops a switched account's in-flight result", async () => {
  const { device, browsers } = fixture;
  const ipad = await device("editor", "leave-switch");
  const next = await device("owner", "after-switch");
  const space = await catalogSpace(browsers.owner, "Leave as editor");
  ok(await browsers.owner.put(`/api/workspaces/${space}/members`, { userId: ipad.identity.userId, role: "editor" }));
  const { session, generation } = await ipad.engine.refreshSpaceCatalog();
  const scope = { space, session, generation, role: "editor" };
  const membership = { ...(await adminServices(ipad).client.read(space, signal)), readAt: Date.now() };
  expect(await ipad.engine.spaceAdmin.save(scope, membership, signal)).toBe(true);
  expect(await ipad.engine.spaceAdmin.read(scope)).toEqual(membership);
  expect(await next.engine.spaceAdmin.read(scope)).toBeUndefined();
  const controller = new AbortController();
  ipad.wire.adminWrite = (stage) => {
    if (stage === "after") controller.abort();
  };
  const leave = { kind: "member", space, grant: { id: ipad.identity.userId, expectedRole: "editor", role: null } };
  await expect(writeSpace(adminServices(ipad), leave, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
  expect(await next.engine.spaceAdmin.pending()).toBeUndefined();
  expect(await ipad.engine.spaceAdmin.pending()).toMatchObject({ change: leave });
  ipad.wire.adminWrite = undefined;
  await writeSpace(adminServices(ipad), undefined, signal);
  expect(ipad.wire.writes[1]).toEqual(ipad.wire.writes[0]);
  expect((await ipad.engine.readSpaceCatalog()).spaces.map(({ id }) => id)).not.toContain(space);
  expect(await ipad.engine.spaceAdmin.read(scope)).toBeUndefined();
  expect((await next.engine.refreshSpaceCatalog()).spaces.map(({ id }) => id)).toContain(space);
});

it("purges a confirmed space deletion and locks pending work on the device that sees only the removal", async () => {
  const { device, browsers } = fixture;
  const ipad = await device("deleteOwner", "delete-space");
  const otherDevice = await device("deleteOwner", "delete-space-other");
  const space = await catalogSpace(browsers.deleteOwner, "Purge this space");
  const page = await browsers.deleteOwner.createPage(space, "Private title to purge");
  await Promise.all([ipad.engine.refreshSpaceCatalog(), otherDevice.engine.refreshSpaceCatalog()]);
  const { generation } = await ipad.engine.readSpaceCatalog();
  for (const { replica } of [ipad, otherDevice]) {
    await replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: page, operationId: "pending-doc", origin: "local", bytes: recoveryUpdate("Typed offline") });
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages (page_id, kind, generation, body) VALUES (?, ?, ?, ?)", [
        page,
        "document",
        generation,
        Uint8Array.of(2),
      ]);
    });
  }
  expect(await ipad.replica.read("SELECT 1 FROM replica_search_entries WHERE page_id = ?", [page])).toHaveLength(1);
  const refresh = ipad.engine.refreshSpaceCatalog;
  let confirmed = false;
  ipad.wire.adminWrite = (stage) => {
    if (stage === "after") confirmed = true;
  };
  const engine = {
    spaceAdmin: ipad.engine.spaceAdmin,
    refreshSpaceCatalog: () => (confirmed ? Promise.reject(new ConnectionError("offline")) : refresh()),
    removeConfirmedSpace: ipad.engine.removeConfirmedSpace,
    newSpaceAdminKey: ipad.engine.newSpaceAdminKey,
  };
  expect(await writeSpace(adminServices(ipad, engine), { kind: "delete", space }, signal)).toMatchObject({ refreshed: false });
  expect((await ipad.engine.readSpaceCatalog()).spaces.map(({ id }) => id)).not.toContain(space);
  expect((await otherDevice.engine.readSpaceCatalog()).spaces.map(({ id }) => id)).toContain(space);
  await otherDevice.engine.refreshSpaceCatalog();
  for (const { engine, replica } of [ipad, otherDevice]) {
    expect((await engine.readSpaceCatalog()).spaces.map(({ id }) => id)).not.toContain(space);
    for (const table of ["replica_search_entries", "download_pages"]) {
      expect(await replica.read(`SELECT 1 FROM ${table} WHERE page_id = ?`, [page]), table).toEqual([]);
    }
  }
  expect(await ipad.replica.read("SELECT operation_id FROM document_updates WHERE page_id = ?", [page])).toEqual([]);
  expect(await ipad.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [page])).toEqual([{ operation_id: RECOVERED_TEXT }]);
  expect(await otherDevice.replica.read("SELECT operation_id FROM document_updates WHERE page_id = ?", [page])).toEqual([{ operation_id: "pending-doc" }]);
  expect(await otherDevice.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: page }]);
  expect(await otherDevice.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [page])).toEqual([]);
});

it("shares the lookup rate limit and returns Retry-After without automatically sending a second lookup", async () => {
  const { device, team } = fixture;
  const ipad = await device("owner", "lookup-limit");
  const { client } = adminServices(ipad);
  for (let index = 0; index < 21; index++) {
    try {
      await client.lookup(team, "target@example.com", signal);
    } catch (error) {
      expect(error).toMatchObject({ code: "throttled", details: { status: 429, retryAfterMs: expect.any(Number) } });
      expect(error.details.retryAfterMs).toBeGreaterThan(0);
      await expect(ipad.request("/api/users/lookup?email=target@example.com", { retryRead: false })).rejects.toMatchObject({ code: "throttled" });
      return;
    }
  }
  throw new Error("The shared lookup limit did not take effect");
});

it("settles a replay after browser deletion without exposing the space or applying its requested icon", async () => {
  const { device, browsers } = fixture;
  const ipad = await device("replayOwner", "replay-access-lost");
  ipad.wire.adminWrite = async (stage) => {
    if (stage === "after" && ipad.wire.writes.length === 1) throw new ConnectionError("timeout", { delivery: "unknown" });
  };
  await expect(writeSpace(adminServices(ipad), { kind: "create", name: "Probe lost", icon: "🌊" }, signal)).rejects.toMatchObject({ code: "timeout" });
  const created = ok(await browsers.replayOwner.get("/api/workspaces")).workspaces.find(({ name }) => name === "Probe lost");
  expect(created).toBeTruthy();
  ok(await browsers.replayOwner.delete(`/api/workspaces/${created.id}`));
  ipad.wire.adminWrite = undefined;
  await expect(writeSpace(adminServices(ipad), undefined, signal)).resolves.toMatchObject({
    accessLost: true,
    created: undefined,
    refreshed: true,
  });
  expect(ipad.wire.writes).toEqual([ipad.wire.writes[0], ipad.wire.writes[0]]);
  expect(await ipad.engine.spaceAdmin.pending()).toBeUndefined();
}, 120_000);

it("keeps local pages after an owner refusal or a stale-generation delete confirmation", async () => {
  const { device, browsers } = fixture;
  const ipad = await device("replayOwner", "replay-refused-delete");
  const space = await catalogSpace(browsers.replayOwner, "Probe refused delete");
  const page = await browsers.replayOwner.createPage(space, "Keep me");
  ok(await browsers.replayOwner.put(`/api/workspaces/${space}/members`, { userId: await browsers.editor.id(), role: "owner" }));
  await ipad.engine.refreshSpaceCatalog();
  const ownerId = await browsers.replayOwner.id();
  ipad.wire.adminWrite = async (stage) => {
    if (stage === "before") ok(await browsers.editor.put(`/api/workspaces/${space}/members`, { userId: ownerId, role: "editor" }));
  };
  const outcome = await writeSpace(adminServices(ipad), { kind: "delete", space }, signal).catch((error) => error);
  expect(outcome).toMatchObject({ details: { serverCode: "not_found" } });
  expect(await ipad.engine.spaceAdmin.pending()).toBeUndefined();
  expect(await ipad.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + page])).toHaveLength(1);
  ipad.wire.adminWrite = undefined;
  await ipad.engine.removeConfirmedSpace(space, "another-generation");
  expect(await ipad.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + page])).toHaveLength(1);
  expect((await ipad.engine.readSpaceCatalog()).spaces.map(({ id }) => id)).toContain(space);
}, 120_000);

it("scopes unresolved writes by space and never saves a new attempt during account recovery", async () => {
  const { device, browsers } = fixture;
  const ipad = await device("replayOwner", "scoped-attempts");
  const space = await catalogSpace(browsers.replayOwner, "Pending space");
  const another = await catalogSpace(browsers.replayOwner, "Unrelated space");
  const refuseReply = (stage) => {
    if (stage === "after") throw new ConnectionError("timeout", { delivery: "unknown" });
  };
  ipad.wire.adminWrite = refuseReply;
  const services = adminServices(ipad);
  for (const id of [space, another]) {
    await expect(writeSpace(services, { kind: "identity", space: id, icon: "🌱" }, signal)).rejects.toMatchObject({ code: "timeout" });
  }
  const attempts = await ipad.engine.spaceAdmin.attempts();
  expect(attempts.map(({ change }) => change.space).sort()).toEqual([space, another].sort());
  await expect(writeSpace(services, { kind: "delete", space }, signal)).rejects.toMatchObject({ code: "locked" });
  await expect(writeSpace(services, undefined, signal, "missing")).resolves.toBeUndefined();
  ipad.wire.adminWrite = undefined;
  const settled = attempts.find(({ change }) => change.space === another);
  await writeSpace(services, undefined, signal, settled.key);
  expect(await ipad.engine.spaceAdmin.attempts()).toEqual(attempts.filter(({ key }) => key !== settled.key));
  await ipad.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'needs_sign_in', 'choice')"));
  await expect(
    ipad.engine.spaceAdmin.put({
      key: ipad.engine.newSpaceAdminKey(),
      generation: settled.generation,
      change: { kind: "identity", space: another, name: "Do not save" },
    }),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(await ipad.engine.spaceAdmin.attempts()).toHaveLength(1);
});

it.each([false, true])("hides pages after leave before another sync and reconciles remaining group access (%s)", async (keepGroup) => {
  const { device, browsers, groupId } = fixture;
  const ipad = await device("commenter", "immediate-leave-" + keepGroup);
  const browser = browsers.replayOwner;
  const space = await catalogSpace(browser, "Immediate leave " + keepGroup);
  const page = await browser.createPage(space, "Hidden while access is checked");
  ok(await browser.put(`/api/workspaces/${space}/members`, { userId: ipad.identity.userId, role: "commenter" }));
  if (keepGroup) {
    ok(await browsers.admin.put(`/api/admin/groups/${groupId}/members`, { userId: ipad.identity.userId }));
    ok(await browser.put(`/api/workspaces/${space}/groups`, { groupId, role: "editor" }));
  }
  await ipad.engine.refreshSpaceCatalog();
  await ipad.replica.write((tx) => appendDocumentUpdate(tx, { pageId: page, operationId: "unsent", origin: "local", bytes: recoveryUpdate("Typed offline") }));
  let confirmed = false;
  ipad.wire.adminWrite = (stage) => {
    if (stage === "after") confirmed = true;
  };
  const engine = {
    spaceAdmin: ipad.engine.spaceAdmin,
    newSpaceAdminKey: ipad.engine.newSpaceAdminKey,
    removeConfirmedSpace: ipad.engine.removeConfirmedSpace,
    refreshSpaceCatalog: () => (confirmed ? Promise.reject(new ConnectionError("offline")) : ipad.engine.refreshSpaceCatalog()),
  };
  await expect(
    writeSpace(
      adminServices(ipad, engine),
      {
        kind: "member",
        space,
        grant: { id: ipad.identity.userId, role: null, expectedRole: "commenter" },
      },
      signal,
    ),
  ).resolves.toMatchObject({ refreshed: false });
  expect(await ipad.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + page])).toHaveLength(0);
  expect(await ipad.replica.read("SELECT operation_id FROM document_updates WHERE page_id = ?", [page])).toHaveLength(1);

  await ipad.engine.refreshSpaceCatalog();
  expect(await ipad.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + page])).toHaveLength(keepGroup ? 1 : 0);
  expect(await ipad.replica.read("SELECT operation_id FROM document_updates WHERE page_id = ?", [page])).toEqual([{ operation_id: "unsent" }]);
  expect(await ipad.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [page])).toEqual([]);
  expect(await ipad.replica.read("SELECT page_id FROM document_edit_holds")).toEqual(keepGroup ? [] : [{ page_id: page }]);
});

function delayNextRefresh(engine) {
  const refresh = engine.refreshSpaceCatalog;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const finished = Promise.withResolvers();
  engine.refreshSpaceCatalog = async () => {
    engine.refreshSpaceCatalog = refresh;
    entered.resolve();
    await resume.promise;
    const catalog = await refresh();
    finished.resolve();
    return catalog;
  };
  return { entered: entered.promise, resume: resume.resolve, finished: finished.promise };
}

// Mounting a sheet opens another authenticated device and syncs its catalog.
// Keep these authorizations out of the role and rate-limit fixtures above.
describe("Space settings cancellation", () => {
  let settings;
  let mountSettings;
  beforeAll(async () => {
    settings = await startFixture();
    ({ mountSettings } = await import("./settings-ui.mjs"));
  }, 120_000);

  async function findPerson(ui) {
    ui.press("workspace.addPerson");
    ui.type("auth.email", "target@example.com");
    ui.press("mobileSpaces.findPerson");
    await ui.wait(() => expect(ui.control("common.add")?.disabled).toBe(false));
  }

  it.each(["grant", "rename"])("prevents a discarded inline %s from reaching the server after catalog refresh", async (kind) => {
    const { device, browsers, targetId } = settings;
    const name = "Discard " + kind;
    const space = await catalogSpace(browsers.owner, name);
    const ipad = await device("owner", "discard-" + kind);
    const ui = mountSettings(ipad, space);
    let delay;
    try {
      await ui.wait(() => expect(ui.control("workspace.addPerson")?.disabled).toBe(false));
      if (kind === "grant") {
        await findPerson(ui);
      } else {
        ui.press("common.rename");
        ui.type("workspace.name", "Discarded rename");
      }
      delay = delayNextRefresh(ipad.engine);
      ui.press(kind === "grant" ? "common.add" : "common.save");
      await delay.entered;
      ui.press("common.cancel");
      expect(ui.prompt.mock.lastCall[0].options[0]).toBe("mobileSpaces.discardChanges");
      ui.decide(0);
      expect(ui.control("sheet").dirty).toBe(false);
      expect(ipad.wire.writes).toEqual([]);
      delay.resume();
      await delay.finished;
      await ui.wait(() => expect(ui.control("common.rename")?.disabled).toBe(false));
      expect(ipad.wire.writes).toEqual([]);
      expect(await ipad.engine.spaceAdmin.attempts()).toEqual([]);
      expect((await adminServices(ipad).client.read(space, signal)).members.some(({ userId }) => userId === targetId)).toBe(false);
      expect(ok(await browsers.owner.get("/api/workspaces")).workspaces.find(({ id }) => id === space).name).toBe(name);
    } finally {
      delay?.resume();
      await ui.unmount();
    }
  });

  it("waits for the inline decision, then protects the dispatched rename and its exact retry", async () => {
    const { device, browsers } = settings;
    const space = await catalogSpace(browsers.owner, "Keep editing");
    const ipad = await device("owner", "keep-editing");
    const ui = mountSettings(ipad, space);
    const reply = Promise.withResolvers();
    let delay;
    try {
      await ui.wait(() => expect(ui.control("workspace.addPerson")?.disabled).toBe(false));
      ui.press("common.rename");
      ui.type("workspace.name", "Accepted rename");
      delay = delayNextRefresh(ipad.engine);
      ipad.wire.adminWrite = async (stage) => {
        if (stage === "after") {
          await reply.promise;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      };
      ui.press("common.save");
      await delay.entered;
      ui.press("common.cancel");
      const stale = ui.prompt.mock.lastCall[1];
      delay.resume();
      await delay.finished;
      await new Promise((resolve) => setImmediate(resolve));
      expect(ipad.wire.writes).toEqual([]);
      expect(await ipad.engine.spaceAdmin.attempts()).toEqual([]);
      ui.decide(1);
      await ui.wait(() => {
        expect(ipad.wire.writes).toHaveLength(1);
        expect(ui.control("common.cancel")).toBeUndefined();
        expect(ui.control("sheet")).toMatchObject({ dirty: false, leading: "close" });
      });
      stale(0);
      expect(ui.control("workspace.name").value).toBe("Accepted rename");
      reply.resolve();
      await ui.wait(() => expect(ui.control("mobileAuth.tryAgain")?.disabled).toBe(false));
      expect(ui.control("common.cancel")).toBeUndefined();
      expect(ui.control("sheet").dirty).toBe(false);
      expect(await ipad.engine.spaceAdmin.pending()).toMatchObject({ key: ipad.wire.writes[0].key });
      ipad.wire.adminWrite = undefined;
      // A lost transport reply marks the account offline. Reconnect before retrying.
      await adminServices(ipad).client.read(space, signal);
      ui.press("mobileAuth.tryAgain");
      await ui.wait(() => expect(ui.control("common.rename")?.disabled).toBe(false));
      expect(ipad.wire.writes).toEqual([ipad.wire.writes[0], ipad.wire.writes[0]]);
      expect(await ipad.engine.spaceAdmin.attempts()).toEqual([]);
      ui.press("common.rename");
      expect(ui.control("workspace.name").value).toBe("Accepted rename");
      ui.type("workspace.name", "Another draft");
      ui.press("common.cancel");
      stale(0);
      ui.decide(1);
      expect(ui.control("workspace.name").value).toBe("Another draft");
      ui.press("common.cancel");
      ui.decide(0);
      expect(ui.control("workspace.name")).toBeUndefined();
    } finally {
      delay?.resume();
      reply.resolve();
      await ui.unmount();
    }
  });

  it("keeps a failed grant editable and closes a dispatched grant without discarding its receipt", async () => {
    const { device, browsers, targetId } = settings;
    const space = await catalogSpace(browsers.owner, "Grant after refresh failure");
    const ipad = await device("owner", "grant-reentry");
    const ui = mountSettings(ipad, space);
    const reply = Promise.withResolvers();
    try {
      await ui.wait(() => expect(ui.control("workspace.addPerson")?.disabled).toBe(false));
      await findPerson(ui);
      const refresh = ipad.engine.refreshSpaceCatalog;
      ipad.engine.refreshSpaceCatalog = async () => {
        throw new ConnectionError("offline");
      };
      ui.press("common.add");
      await ui.wait(() => expect(ui.control("common.add")?.disabled).toBe(false));
      expect(ipad.wire.writes).toEqual([]);
      ui.press("common.cancel");
      ui.decide(1);
      ipad.engine.refreshSpaceCatalog = refresh;
      const applied = Promise.withResolvers();
      ipad.wire.adminWrite = async (stage) => {
        if (stage === "after") {
          applied.resolve();
          await reply.promise;
        }
      };
      ui.press("common.add");
      await applied.promise;
      expect(ipad.wire.writes).toHaveLength(1);
      expect(ui.control("common.cancel")).toBeUndefined();
      ui.control("sheet").onCancel();
      expect(ui.prompt).toHaveBeenCalledOnce();
      expect(ui.close).toHaveBeenCalledOnce();
    } finally {
      await ui.unmount();
      reply.resolve();
    }
    await ui.wait(() => expect(ipad.engine.spaceAdmin.sending).toBe(false));
    expect(await ipad.engine.spaceAdmin.pending()).toMatchObject({
      key: ipad.wire.writes[0].key,
      change: { kind: "member", grant: { id: targetId, role: "viewer", expectedRole: null } },
    });
  });
});

describe("Space settings storage", () => {
  let storage;
  let mountSettings;
  beforeAll(async () => {
    storage = await startFixture();
    ({ mountSettings } = await import("./settings-ui.mjs"));
    const { app, browsers, team } = storage;
    const [ownerId, editorId] = [await browsers.owner.id(), await browsers.editor.id()];
    app.db.insert(teams).values({ id: "research", name: "Research" }).run();
    app.db
      .insert(teamMembers)
      .values([
        { teamId: "research", userId: ownerId, role: "owner" },
        { teamId: "research", userId: editorId, role: "member" },
      ])
      .run();
    app.db.insert(workspaceOwnership).values({ workspaceId: team, teamId: "research" }).run();
    app.db.insert(storageAllocations).values({ teamId: "research", accountId: editorId, bytes: 2048 }).run();
    patchPolicy(app.db, { kind: "team", id: "research" }, 0, { limits: { storageBytes: 1024 * 1024 } });
  }, 120_000);

  const figures = (used, allocation, uploading, available) => [
    "policy.storage.used, " + used,
    "policy.storage.allocation, " + allocation,
    "policy.storage.uploading, " + uploading,
    "policy.storage.available, " + available,
  ];

  it("shows nothing for a space no team owns", async () => {
    const { device, other } = storage;
    const ipad = await device("editor", "storage-other");
    expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
    const ui = mountSettings(ipad, other, { storage: true });
    const reads = () => ipad.wire.policies.filter(([path, status]) => path === `/workspaces/${other}/policy` && status === 200).length;
    try {
      // Only a section on display reads again after a change, so this shows that it asked and got an answer.
      await ui.wait(async () => {
        const before = reads();
        storageChanged(ipad.identity);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(reads()).toBeGreaterThan(before);
      });
      expect([ui.figures(), ui.texts()]).toEqual([[], []]);
    } finally {
      await ui.unmount();
    }
  });

  it("shows the server's figures for the person's own part, reads them again after a change, and removes them once they leave the team", async () => {
    const { app, browsers, device, team } = storage;
    const ipad = await device("editor", "storage-team");
    const read = `/workspaces/${team}/policy`;
    const ui = mountSettings(ipad, team, { storage: true });
    try {
      await ui.wait(() => expect(ui.figures()).toEqual(figures("0 bytes", "2 kB", "0 bytes", "2 kB")));
      expect(ui.texts()).toContain("policy.storage.advice");

      app.db.update(storageAllocations).set({ bytes: 4096 }).run();
      storageChanged(ipad.identity);
      await ui.wait(() => expect(ui.figures()).toEqual(figures("0 bytes", "4 kB", "0 bytes", "4 kB")));

      const scope = { kind: "team", id: "research" };
      const key = ok(await browsers.admin.post("/api/admin/machine-keys", { name: "Team", scope, actions: ["members:write"] }));
      const removed = await new Client(app).request("DELETE", `/api/machine/v1/teams/research/members/${ipad.identity.userId}`, undefined, {
        authorization: "Bearer " + key.secret,
      });
      expect(removed.statusCode, removed.body).toBe(204);
      storageChanged(ipad.identity);
      await ui.wait(() => expect(ipad.wire.policies).toContainEqual([read, 404]));
      await ui.wait(() => expect([ui.figures(), ui.texts()]).toEqual([[], []]));
    } finally {
      await ui.unmount();
    }
  });
});
