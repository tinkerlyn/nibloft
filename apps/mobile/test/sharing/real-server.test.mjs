import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_SHARING_RECEIPTS_PER_SESSION } from "../../../server/src/mobile/parity/sharing/write.ts";
import { groups as groupTable, teamMembers, teams, workspaceOwnership } from "../../../server/src/db/schema.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client } from "../../../server/test/helpers.ts";
import { preferenceCommandId } from "../../src/account/preferences/sync";
import { ConnectionError } from "../../src/connection/errors";
import { ConnectionClient } from "../../src/connection/client";
import { MOBILE_COMMAND_RETENTION_MS } from "../../src/reuse/contracts";
import { SharingCache } from "../../src/sharing/cache";
import { sharingClient, sharingClientForSession } from "../../src/sharing/client";
import { allowsChange, sharingModel } from "../../src/sharing/model";
import { createSharingOperation, sharingOptions } from "../../src/sharing/operation";
import { spaceAdminClient } from "../../src/spaces/admin";
import { writeSpace } from "../../src/spaces/operation";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { fixtureRoles } from "./fixtures";

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const newKey = (time = Date.now()) => preferenceCommandId(time, randomBytes(16));

async function fixture({ legacy = false, team = false } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const admin = new Client(instance.app);
  admin.cookie = instance.cookie;
  const owner = await catalogMember(instance.app, admin, "Owner");
  const workspace = await catalogSpace(owner, "Private sharing");
  const parent = await owner.createPage(workspace, "Parent");
  const page = await owner.createPage(workspace, "Share page", parent);
  const path = `/api/pages/${page}`;
  const target = await catalogMember(instance.app, admin, "Target");
  const targetId = await target.id();
  instance.app.db.$client.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(targetId);
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Study team" })).group.id;
  const inheritedGroup = ok(await admin.post("/api/admin/groups", { name: "Lab team" })).group.id;
  ok(await owner.put(`/api/pages/${parent}/group-shares`, { groupId: inheritedGroup, role: "viewer" }));
  ok(await owner.put(`/api/pages/${parent}/shares`, { userId: await admin.id(), role: "viewer" }));
  const accounts = { owner, manager: await catalogMember(instance.app, admin, "Manager") };
  ok(await owner.put(path + "/shares", { userId: await accounts.manager.id(), role: "full" }));
  for (const { fixture: role } of fixtureRoles) {
    if (role === "owner") continue;
    if (role === "guest") accounts.guest = await catalogGuest(instance.app, owner, page);
    else {
      accounts[role] = await catalogMember(instance.app, admin, role);
      ok(await owner.put(path + "/shares", { userId: await accounts[role].id(), role }));
    }
  }
  const teamGroup = "fixture-team-readers";
  if (team) {
    instance.app.db
      .insert(teams)
      .values([
        { id: "research", name: "Research" },
        { id: "other", name: "Other" },
      ])
      .run();
    instance.app.db
      .insert(teamMembers)
      .values([
        { teamId: "research", userId: await owner.id(), role: "owner" },
        { teamId: "research", userId: await accounts.manager.id(), role: "member" },
        { teamId: "research", userId: targetId, role: "member" },
        { teamId: "other", userId: await admin.id(), role: "owner" },
        { teamId: "other", userId: await accounts.manager.id(), role: "member" },
      ])
      .run();
    instance.app.db
      .insert(workspaceOwnership)
      .values({ workspaceId: workspace, teamId: "research", teamGrantsOnly: true })
      .onConflictDoUpdate({ target: workspaceOwnership.workspaceId, set: { accountId: null, teamId: "research", teamGrantsOnly: true } })
      .run();
    instance.app.db
      .insert(groupTable)
      .values([
        { id: teamGroup, name: "Readers", teamId: "research" },
        { id: "fixture-other-readers", name: "Readers", teamId: "other" },
      ])
      .run();
  }

  let catalog = { profiles: [], accounts: [] };
  const secrets = new Map();
  const control = {
    writes: [],
    workspaceWrites: [],
    reads: [],
    lookups: [],
    dropReply: false,
    dropWorkspaceReply: false,
    dropShareReads: false,
    afterWrite: undefined,
  };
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
      const { pathname, search } = new URL(request.url);
      const write = pathname.startsWith(path + "/") && request.method !== "GET";
      if (request.method === "GET") control.reads.push(pathname);
      if (request.method === "GET" && pathname === path + "/shares" && control.dropShareReads) {
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      if (pathname === "/api/users/lookup") control.lookups.push(pathname + search);
      if (write) {
        control.writes.push({
          path: pathname,
          method: request.method,
          body: request.body,
          key: request.headers["idempotency-key"],
          generation: request.headers["x-nibloft-generation"],
        });
      }
      let response;
      if (legacy && write) {
        // The pre-receipt device writes used the browser handler without the receipt wrapper.
        const reply = await owner.request(request.method, pathname, request.body ? JSON.parse(request.body) : undefined);
        response = { status: reply.statusCode, headers: {}, body: reply.body };
      } else {
        // Node's HTTPS client needs explicit framing for a DELETE with a JSON body.
        const headers = request.body ? { ...request.headers, "content-length": String(Buffer.byteLength(request.body)) } : request.headers;
        response = await local.transport({ ...request, headers });
      }
      if (legacy && pathname === "/api/mobile/discovery" && response.status === 200) {
        const descriptor = JSON.parse(response.body);
        for (const flag of ["writeReceipts", "expectedRoles", "emailLookup"]) delete descriptor.operations.sharing[flag];
        return { ...response, body: JSON.stringify(descriptor) };
      }
      if (pathname.startsWith(`/api/workspaces/${workspace}/`) && request.method !== "GET") {
        control.workspaceWrites.push({ body: request.body, key: request.headers["idempotency-key"], status: response.status });
        if (control.dropWorkspaceReply) {
          control.dropWorkspaceReply = false;
          expect(response.status, response.body).toBe(200);
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      if (write) {
        await control.afterWrite?.(response);
        if (control.dropReply) {
          control.dropReply = false;
          expect(response.status, response.body).toBe(200);
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "sharing-integration" }),
  });
  const pinned = await client.connectServer(instance.issuer);
  const root = await mkdtemp(join(tmpdir(), "nibloft-real-sharing-"));
  cleanup.push(() => removeTestTempDir(root));
  const replicas = new ReplicaManager(nodeSql, nodeFiles(root));
  async function device(role) {
    const { handle, authorizeUrl } = await client.beginAuthorization(pinned, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, accounts[role].cookie));
    const replica = await replicas.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
    cleanup.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
    });
    expect((await engine.sync()).phase).toBe("idle");
    const api = sharingClient(client.forAccount(identity).request);
    const options = sharingOptions(pinned.descriptor.operations.sharing, {
      randomBytes,
      pin: async (session, signal) => sharingClientForSession((await client.pinAccount(identity)).request, session, signal),
    });
    const open = (cache = engine.sharing) => createSharingOperation(api, cache, page, role === "guest", options);
    return { replica, engine, api, spaceApi: spaceAdminClient(client.forAccount(identity).request), identity, open, operation: open() };
  }
  const browser = async () => ok(await owner.get(path + "/shares"));
  return {
    accounts,
    device,
    page,
    workspace,
    teamGroup,
    path,
    groupId,
    inheritedGroup,
    targetId,
    owner,
    pinned,
    browser,
    control,
    admin,
    app: instance.app,
    db: instance.app.db.$client,
  };
}

it("uses the registered device's exact team for workspace owners and full page-only sharers", async () => {
  const f = await fixture({ team: true });
  const manager = await f.device("manager");
  const owner = await f.device("owner");
  const signal = new AbortController().signal;
  const team = { id: "research", grantsOnly: true };
  const permission = { role: "full", guest: false, online: true };
  expect((await manager.engine.readSpaceCatalog()).spaces.some(({ id }) => id === f.workspace)).toBe(false);
  const snapshot = await manager.operation.refresh(signal);
  expect(snapshot.list.team).toEqual(team);
  const picker = await manager.operation.picker(snapshot, signal);
  expect(picker.groups).toEqual([{ id: f.teamGroup, name: "Readers" }]);
  expect(picker.members.map(({ id }) => id).sort()).toEqual([manager.identity.userId, owner.identity.userId, f.targetId].sort());
  expect((await manager.engine.sharing.read(f.page)).list.team).toBeUndefined();
  expect(JSON.stringify(await manager.engine.sharing.read(f.page))).not.toContain(f.teamGroup);

  const change = { kind: "group", id: f.teamGroup, role: "commenter" };
  const attempt = await manager.operation.prepare(change, snapshot, picker.groups, permission, picker.members);
  f.control.dropReply = true;
  await expect(manager.operation.send(attempt, picker.groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
  f.control.dropShareReads = true;
  await expect(manager.operation.send(attempt, picker.groups, true, signal, true)).rejects.toMatchObject({ code: "timeout" });
  expect(await manager.operation.pendingAttempt()).toBe(attempt);
  expect(f.control.writes).toHaveLength(1);
  f.control.dropShareReads = false;
  await manager.operation.send(attempt, picker.groups, true, signal, true);
  expect(f.control.writes).toHaveLength(2);
  expect(f.control.writes[0]).toEqual(f.control.writes[1]);
  expect(JSON.parse(f.control.writes[0].body)).toEqual({ groupId: f.teamGroup, role: "commenter", expectedRole: null });
  const remote = await manager.operation.refresh(signal);
  expect(remote.list.groupShares).toContainEqual(expect.objectContaining({ groupId: f.teamGroup, role: "commenter" }));
  const remove = await manager.operation.prepare({ kind: "removeGroup", id: f.teamGroup }, remote, picker.groups, permission);
  await manager.operation.send(remove, picker.groups, true, signal);
  expect(JSON.parse(f.control.writes.at(-1).body)).toEqual({ expectedRole: "commenter" });
  expect((await manager.operation.refresh(signal)).list.groupShares).toEqual([]);

  const memberGrant = await manager.operation.prepare(
    { kind: "person", id: f.targetId, role: "editor" },
    await manager.operation.refresh(signal),
    picker.groups,
    permission,
    picker.members,
  );
  await manager.operation.send(memberGrant, picker.groups, true, signal);
  expect(JSON.parse(f.control.writes.at(-1).body)).toEqual({ userId: f.targetId, role: "editor", expectedRole: null });
  expect((await manager.operation.refresh(signal)).list.shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "editor" }));

  const membership = await owner.spaceApi.read(f.workspace, signal);
  expect(membership.team).toEqual(team);
  const scope = { ...(await owner.engine.readSpaceCatalog()), space: f.workspace, role: "owner" };
  expect(await owner.engine.spaceAdmin.save(scope, { ...membership, readAt: Date.now() }, signal)).toBe(true);
  expect((await owner.engine.spaceAdmin.read(scope)).team).toBeUndefined();
  const assign = { kind: "group", space: f.workspace, grant: { id: f.teamGroup, role: "viewer", expectedRole: null }, pickerTeam: membership.team };
  const services = { engine: owner.engine, client: owner.spaceApi, accountId: owner.identity.userId, guard: () => {} };
  f.control.dropWorkspaceReply = true;
  await expect(writeSpace(services, assign, signal)).rejects.toMatchObject({ code: "timeout" });
  const waiting = await owner.engine.spaceAdmin.pending();
  expect(waiting.change.pickerTeam).toBeUndefined();
  await writeSpace(services, undefined, signal, waiting.key);
  expect(f.control.workspaceWrites[0]).toEqual(f.control.workspaceWrites[1]);
  expect((await owner.spaceApi.read(f.workspace, signal)).groups).toContainEqual(expect.objectContaining({ groupId: f.teamGroup, role: "viewer" }));
  expect(JSON.parse(f.control.workspaceWrites[0].body)).toEqual({ groupId: f.teamGroup, role: "viewer", expectedRole: null });
  await expect(writeSpace(services, { ...assign, grant: { ...assign.grant, id: "fixture-other-readers" } }, signal)).rejects.toMatchObject({
    details: { serverCode: "share_team_changed" },
  });
  expect(f.control.workspaceWrites).toHaveLength(2);
  await writeSpace(
    services,
    { kind: "member", space: f.workspace, grant: { id: f.targetId, role: "commenter", expectedRole: null }, pickerTeam: team },
    signal,
  );
  expect((await owner.spaceApi.read(f.workspace, signal)).members).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "commenter" }));

  const invite = await manager.operation.prepare(
    { kind: "invite", email: "fixture-guest@example.test", role: "viewer" },
    await manager.operation.refresh(signal),
    picker.groups,
    permission,
  );
  expect((await manager.operation.send(invite, picker.groups, true, signal)).result).toMatchObject({ shared: false, emailed: false });
  expect(f.control.lookups).toEqual([]);
  expect(f.control.reads).not.toContain("/api/groups");

  f.db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").run(team.id, manager.identity.userId);
  await expect(manager.operation.picker(snapshot, signal)).rejects.toMatchObject({ details: { status: 404 } });
  await expect(manager.operation.refresh(signal)).rejects.toMatchObject({ details: { status: 404 } });
  expect(await manager.engine.sharing.read(f.page)).toBeUndefined();
  expect(f.control.reads).not.toContain("/api/groups");
  expect((await manager.api.directory({ id: "other", grantsOnly: true }, signal)).groups).toEqual([{ id: "fixture-other-readers", name: "Readers" }]);
});

it("P4 keeps device writes, browser grants and offline lists in step across the five roles", async () => {
  const f = await fixture();
  expect(f.pinned.descriptor.operations.sharing?.grants).toBe(true);
  const owner = await f.device("owner");
  const browserShares = async (browser = f.owner) => ok(await browser.get(f.path + "/shares"));
  const signal = new AbortController().signal;
  const permission = { role: "full", guest: false, online: true };
  const { generation } = await owner.engine.sharing.context(f.page);
  const groups = await owner.api.groups();
  async function send(change) {
    const snapshot = await owner.operation.refresh();
    const prepared = await owner.operation.prepare(change, snapshot, groups, permission);
    const response = await owner.operation.send(prepared, groups, true, signal);
    expect((await owner.operation.refresh()).list).toEqual(await browserShares());
    return response.result;
  }

  // The exact email lookup resolves a verified account without a member directory.
  expect(await send({ kind: "invite", email: "target@example.com", role: "editor" })).toEqual({ shared: true });
  expect((await browserShares()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "editor" }));
  await send({ kind: "person", id: f.targetId, role: "viewer" });
  expect((await browserShares()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "viewer" }));
  await send({ kind: "removePerson", id: f.targetId });
  expect((await browserShares()).shares.some(({ userId }) => userId === f.targetId)).toBe(false);

  await send({ kind: "group", id: f.groupId, role: "editor" });
  expect((await browserShares()).groupShares).toContainEqual(expect.objectContaining({ groupId: f.groupId, role: "editor" }));
  await send({ kind: "group", id: f.groupId, role: "viewer" });
  expect((await browserShares()).groupShares).toContainEqual(expect.objectContaining({ groupId: f.groupId, role: "viewer" }));
  await send({ kind: "removeGroup", id: f.groupId });
  expect((await browserShares()).groupShares.some(({ groupId }) => groupId === f.groupId)).toBe(false);
  const invitation = await send({ kind: "invite", email: "prospective@example.test", role: "commenter" });
  expect(invitation).toMatchObject({ shared: false, emailed: false, invitation: { role: "commenter" } });
  expect((await browserShares()).pendingGuests.map(({ id }) => id)).toEqual([invitation.invitation.id]);

  let viewer;
  for (const { fixture: role, role: pageRole, guest } of fixtureRoles) {
    const current = role === "owner" ? owner : await f.device(role);
    const observed = await current.operation.refresh();
    expect((await current.engine.sharing.context(f.page)).role).toBe(pageRole);
    expect(observed.list).toEqual(await browserShares(f.accounts[role]));
    const offline = sharingModel((await current.engine.sharing.read(f.page)).list, [], { role: pageRole, guest, online: false });
    expect(offline.writable).toBe(false);
    // The group is on the page above, which only the owner can open.
    expect(offline.groups).toHaveLength(role === "owner" ? 1 : 0);
    expect(offline.pending).toHaveLength(role === "owner" ? 1 : 0);
    if (role !== "owner") {
      const changes = [
        { kind: "person", id: f.targetId, role: "viewer" },
        { kind: "removePerson", id: f.targetId },
        { kind: "group", id: f.groupId, role: "viewer" },
        { kind: "removeGroup", id: f.groupId },
        { kind: "invite", email: "refused@example.test", role: "viewer" },
        { kind: "withdraw", id: invitation.invitation.id },
      ];
      for (const change of changes) {
        expect(allowsChange(change, observed.list, groups, { role: pageRole, guest, online: true })).toBe(false);
        await expect(current.api.change(f.page, change, { generation, key: newKey() })).rejects.toMatchObject({ details: { status: guest ? 403 : 404 } });
      }
    }
    if (role === "viewer") viewer = current;
  }

  await expect(viewer.api.change(f.page, { kind: "group", id: f.groupId, role: "viewer" }, { generation, key: newKey() }, signal)).rejects.toMatchObject({
    details: { status: 404, serverCode: "not_found" },
  });
  await send({ kind: "withdraw", id: invitation.invitation.id });
  expect((await browserShares()).pendingGuests).toEqual([]);

  const viewerId = await f.accounts.viewer.id();
  await send({ kind: "removePerson", id: viewerId });
  await expect(viewer.operation.refresh()).rejects.toMatchObject({ details: { status: 404, serverCode: "not_found" } });
  expect(await viewer.engine.sharing.read(f.page)).toBeUndefined();
  expect((await viewer.engine.sync()).phase).toBe("idle");
  expect(await viewer.engine.sharing.context(f.page)).toBeUndefined();
  expect(await viewer.replica.read("SELECT * FROM sharing_snapshots")).toEqual([]);
}, 120_000);

// These scenarios reproduce the independent review probes on the actual device and browser routes.
const signal = new AbortController().signal;
const full = { role: "full", guest: false, online: true };
const observed = async (device, change, groups) => device.operation.prepare(change, await device.operation.refresh(), groups, full);

const auditCount = (f, action) => f.db.prepare("SELECT count(*) FROM audit_events WHERE action = ? AND target_id = ?").pluck().get(action, f.page);
const receiptCount = (f) => f.db.prepare("SELECT count(*) FROM mobile_command_receipts WHERE command_id GLOB 'sharing:*'").pluck().get();

it("keeps the previous write and uncertainty behavior when discovery omits the three flags", async () => {
  const f = await fixture({ legacy: true });
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const invite = { kind: "invite", email: "target@example.com", role: "viewer" };
  const attempt = await observed(owner, invite, groups);
  f.control.dropReply = true;
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
  expect(attempt.failure).toMatchObject({ message: "mobileSharing.writeUncertain", retry: "read" });
  expect(await owner.open().pendingAttempt()).toBeUndefined();
  await expect(owner.operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
  expect(f.control.lookups).toEqual([]);
  expect(f.control.writes).toEqual([
    {
      path: f.path + "/guests",
      method: "POST",
      body: JSON.stringify({ email: invite.email, role: "viewer" }),
      key: undefined,
      generation: undefined,
    },
  ]);
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "viewer" }));
  expect(receiptCount(f)).toBe(0);
});

it("shows a server role conflict when the browser removes access before a send", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const id = await f.accounts.editor.id();
  const attempt = await observed(owner, { kind: "person", id, role: "viewer" }, groups);
  ok(await f.owner.delete(`${f.path}/shares/${id}`));
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({
    details: { serverCode: "sharing_role_conflict", currentSharingRole: null },
  });
  expect(attempt.failure).toEqual({ message: "mobileSharing.changedMeanwhile", retry: false, currentRole: null });
  expect(JSON.parse(f.control.writes[0].body)).toEqual({ userId: id, role: "viewer", expectedRole: "editor" });
  expect((await f.browser()).shares.some(({ userId }) => userId === id)).toBe(false);
});

it("replays lost replies for grants, widening, removal and invitation with one audit each and one mail", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  vi.spyOn(f.app.mailer, "enabled").mockReturnValue(true);
  const mail = vi.spyOn(f.app.mailer, "send").mockResolvedValue(undefined);
  const groups = await owner.api.groups();
  const cases = [
    {
      change: { kind: "invite", email: " TARGET@Example.com ", role: "viewer" },
      route: "/shares",
      body: { userId: f.targetId, role: "viewer", expectedRole: null },
      action: "page.shared",
      check: (list) => expect(list.shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "viewer" })),
    },
    {
      change: { kind: "person", id: f.targetId, role: "editor" },
      route: "/shares",
      body: { userId: f.targetId, role: "editor", expectedRole: "viewer" },
      action: "page.shared",
      check: (list) => expect(list.shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "editor" })),
    },
    {
      change: { kind: "removePerson", id: f.targetId },
      route: "/shares/" + f.targetId,
      body: { expectedRole: "editor" },
      action: "page.unshared",
      check: (list) => expect(list.shares.some(({ userId }) => userId === f.targetId)).toBe(false),
    },
    {
      change: { kind: "group", id: f.groupId, role: "editor" },
      route: "/group-shares",
      body: { groupId: f.groupId, role: "editor", expectedRole: null },
      action: "page.shared",
      check: (list) => expect(list.groupShares).toContainEqual(expect.objectContaining({ groupId: f.groupId, role: "editor" })),
    },
    {
      change: { kind: "invite", email: "lost@example.test", role: "viewer" },
      route: "/guests",
      body: { email: "lost@example.test", role: "viewer", expectedRole: null },
      action: "page.guest_invited",
      check: (list) => expect(list.pendingGuests).toEqual([expect.objectContaining({ email: "lost@example.test", role: "viewer" })]),
    },
  ];
  const { generation } = await owner.engine.sharing.context(f.page);
  const keys = new Set();
  for (const { change, route, body, action, check } of cases) {
    const before = auditCount(f, action);
    const attempt = await observed(owner, change, groups);
    f.control.dropReply = true;
    await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(attempt.failure).toMatchObject({ message: "mobileSharing.writeUncertain", retry: "write" });
    expect(auditCount(f, action)).toBe(before + 1);
    const list = await f.browser();
    check(list);
    const first = f.control.writes.at(-1);
    expect(first).toMatchObject({
      path: f.path + route,
      generation,
      key: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    });
    expect(JSON.parse(first.body)).toEqual(body);

    const reopened = owner.open();
    await reopened.refresh();
    const saved = await reopened.pendingAttempt();
    expect(saved).toBe(attempt);
    const { result } = await reopened.send(saved, [], true, signal, true);
    expect(f.control.writes.at(-1)).toEqual(first);
    expect(auditCount(f, action)).toBe(before + 1);
    expect(await f.browser()).toEqual(list);
    expect(await reopened.pendingAttempt()).toBeUndefined();
    if (route === "/guests") {
      expect(result).toMatchObject({ shared: false, emailed: true, invitation: { id: list.pendingGuests[0].id }, url: expect.stringContaining("/invite/") });
    } else if (change.kind === "invite") {
      expect(result).toEqual({ shared: true });
    }
    keys.add(first.key);
  }
  expect(f.control.lookups).toEqual(["/api/users/lookup?email=target%40example.com", "/api/users/lookup?email=lost%40example.test"]);
  expect(keys.size).toBe(cases.length);
  expect(receiptCount(f)).toBe(cases.length);
  expect(mail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: "lost@example.test" }));
});

it("P5 an email invite cannot overwrite a direct grant, including when the casing differs", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const invite = { kind: "invite", email: "TARGET@Example.com", role: "editor" };
  expect((await owner.operation.send(await observed(owner, invite, groups), groups, true, signal)).result).toEqual({ shared: true });
  const attempt = await observed(owner, { ...invite, role: "viewer" }, groups);
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({
    details: { serverCode: "already_shared" },
    person: { userId: f.targetId },
  });
  const manager = await f.accounts.manager.id();
  const current = await observed(owner, { ...invite, email: "manager@example.com", role: "viewer" }, groups);
  await expect(owner.operation.send(current, groups, true, signal)).rejects.toMatchObject({
    details: { serverCode: "already_shared" },
    person: { userId: manager },
  });
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "editor" }));
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: manager, role: "full" }));
  expect(f.control.writes).toHaveLength(1);
}, 120_000);

it("P6 inherited group grants can be overridden and demoted managers keep their read access", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const change = { kind: "group", id: f.inheritedGroup, role: "commenter" };
  await owner.operation.send(await observed(owner, change, groups), groups, true, signal);
  expect((await f.browser()).groupShares).toContainEqual(expect.objectContaining({ groupId: f.inheritedGroup, role: "commenter", inheritedFrom: null }));
  const manager = await f.device("manager");
  const managerId = await f.accounts.manager.id();
  const attempt = await observed(manager, { kind: "person", id: await f.accounts.editor.id(), role: "full" }, groups);
  ok(await f.owner.put(`${f.path}/shares`, { userId: managerId, role: "viewer" }));
  await expect(manager.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ details: { status: 404, serverCode: "not_found" } });
  expect(attempt.failure).toEqual({ message: "mobileSharing.manageDenied", retry: "read" });
  expect(await manager.engine.sharing.read(f.page)).toBeDefined();
  const readonly = await manager.operation.refresh(signal, true);
  expect(readonly.list).toEqual(ok(await f.accounts.manager.get(f.path + "/shares")));
}, 120_000);

it("maps the actual sharing receipt quota to an online retry and honors Retry-After", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const { session, generation } = await owner.engine.sharing.context(f.page);
  const id = await f.owner.id();
  const issuedAt = Date.now() - MOBILE_COMMAND_RETENTION_MS + 60_000;
  const insert = f.db.prepare("INSERT INTO mobile_command_receipts VALUES (?, ?, ?, ?, ?, ?, ?)");
  f.db.transaction(() => {
    for (let i = 0; i < MAX_SHARING_RECEIPTS_PER_SESSION; i++) {
      insert.run(id, session, generation, "sharing:" + newKey(issuedAt), "fixture", issuedAt, '"fixture"');
    }
  })();
  const change = { kind: "group", id: f.groupId, role: "editor" };
  const attempt = await observed(owner, change, groups);
  const before = auditCount(f, "page.shared");
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({
    code: "throttled",
    details: { status: 429, serverCode: "too_many_requests", retryAfterMs: expect.any(Number) },
  });
  expect(attempt.failure).toMatchObject({ message: "mobileSharing.rateLimited", retry: "write" });
  expect(attempt.failure.retryAfter).toBeGreaterThan(Date.now());
  expect(auditCount(f, "page.shared")).toBe(before);
  await expect(owner.operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
  expect(f.control.writes).toHaveLength(1);
  vi.spyOn(Date, "now").mockReturnValue(attempt.failure.retryAfter + 1);
  await owner.operation.send(attempt, groups, true, signal, true);
  expect(f.control.writes[1]).toEqual(f.control.writes[0]);
  expect(auditCount(f, "page.shared")).toBe(before + 1);
});

it("uses the role shown on the sheet when a second device changes it before dispatch", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const manager = await f.device("manager");
  const groups = await owner.api.groups();
  const id = await f.accounts.editor.id();
  const a = await observed(owner, { kind: "person", id, role: "viewer" }, groups);
  const b = await observed(manager, { kind: "person", id, role: "full" }, groups);
  await owner.operation.send(a, groups, true, signal);
  // Change the list again after the server replies. Show the role the refusal carried.
  f.control.afterWrite = async () => {
    ok(await f.owner.put(f.path + "/shares", { userId: id, role: "commenter" }));
  };
  await expect(manager.operation.send(b, groups, true, signal)).rejects.toMatchObject({
    details: { serverCode: "sharing_role_conflict", currentSharingRole: "viewer" },
  });
  expect(b.failure).toEqual({ message: "mobileSharing.changedMeanwhile", retry: false, currentRole: "viewer" });
  expect(f.control.writes).toHaveLength(2);
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: id, role: "commenter" }));
});

it("requires a fresh catalog and a new confirmed attempt after a server generation change", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const change = { kind: "group", id: f.groupId, role: "editor" };
  const attempt = await observed(owner, change, groups);
  const next = randomBytes(16).toString("hex");
  f.db.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run(next);
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({
    details: { status: 409, serverCode: "mobile_generation_changed" },
  });
  expect(attempt.failure).toEqual({ message: "mobileSharing.generationChanged", retry: "sync", hide: true });
  expect(await owner.engine.sharing.read(f.page)).toBeUndefined();
  expect(await owner.open().pendingAttempt()).toBeUndefined();
  expect(receiptCount(f)).toBe(0);
  expect((await owner.engine.sync()).phase).toBe("idle");
  const fresh = await observed(owner, change, groups);
  await owner.operation.send(fresh, groups, true, signal);
  expect(fresh.receipt.key).not.toBe(attempt.receipt.key);
  expect(f.control.writes[1]).toMatchObject({ generation: next, key: fresh.receipt.key });
});

it("retires a receipt the server marks expired and only offers to read the list", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const attempt = await observed(owner, { kind: "group", id: f.groupId, role: "editor" }, groups);
  f.control.dropReply = true;
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
  f.db.prepare("UPDATE mobile_command_receipts SET outcome = ? WHERE command_id = ?").run('"damaged"', "sharing:" + attempt.receipt.key);
  await expect(owner.operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ details: { status: 409, serverCode: "expired" } });
  expect(attempt.failure).toEqual({ message: "mobileSharing.writeUncertain", retry: "read" });
  expect(await owner.open().pendingAttempt()).toBeUndefined();
  await expect(owner.operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
  expect(f.control.writes).toHaveLength(2);
  expect((await owner.operation.refresh()).list.groupShares).toContainEqual(expect.objectContaining({ groupId: f.groupId, role: "editor" }));
});

it("reports reuse with different content as a refusal and never retries it", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const change = { kind: "group", id: f.groupId, role: "editor" };
  const attempt = await observed(owner, change, groups);
  await owner.api.change(f.page, { ...change, role: "viewer" }, { ...attempt.receipt, expectedRole: null });
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "idempotency_key_reused" } });
  expect(attempt.failure).toEqual({ message: "mobileSharing.refused", retry: false });
  expect(await owner.open().pendingAttempt()).toBeUndefined();
  expect((await f.browser()).groupShares).toContainEqual(expect.objectContaining({ groupId: f.groupId, role: "viewer" }));
  expect(receiptCount(f)).toBe(1);
});

it("uses scoped lookup to share with a verified account when guest invitations are off", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  ok(await f.admin.put("/api/admin/settings", { allowGuests: false }));
  const change = { kind: "invite", email: "target@example.com", role: "viewer" };
  const attempt = await observed(owner, change, groups);
  expect(await owner.operation.send(attempt, groups, true, signal)).toEqual({ result: { shared: true } });
  expect(f.control.writes[0]).toMatchObject({ path: f.path + "/shares", method: "PUT" });
  const missing = await observed(owner, { ...change, email: "missing@example.test" }, groups);
  await expect(owner.operation.send(missing, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "guests_off" } });
  expect(f.control.writes).toHaveLength(1);
  expect((await f.browser()).pendingGuests).toEqual([]);
});

it("requires confirmation to replace a pending invitation after a lost reply and relaunch", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  vi.spyOn(f.app.mailer, "enabled").mockReturnValue(true);
  const mail = vi.spyOn(f.app.mailer, "send").mockResolvedValue(undefined);
  const groups = await owner.api.groups();
  const change = { kind: "invite", email: "lost@example.test", role: "viewer" };
  const attempt = await observed(owner, change, groups);
  let link;
  f.control.afterWrite = (response) => {
    link = JSON.parse(response.body).url;
  };
  f.control.dropReply = true;
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
  f.control.afterWrite = undefined;
  const reopened = owner.open(new SharingCache(owner.replica));
  expect(await reopened.pendingAttempt()).toBeUndefined();
  const list = await reopened.refresh();
  const [first] = list.list.pendingGuests;
  expect(first).toMatchObject({ email: change.email });
  await expect(reopened.prepare(change, list, groups, full)).rejects.toMatchObject({ details: { serverCode: "shares_changed" } });
  // Declining the confirmation leaves the previous invitation and delivery untouched.
  expect(f.control.writes).toHaveLength(1);
  expect(mail).toHaveBeenCalledOnce();
  expect((await f.browser()).pendingGuests).toEqual([first]);
  expect(ok(await f.owner.get("/api/invitations/" + link.split("/invite/")[1]))).toMatchObject({ guest: true });

  const replacement = await reopened.prepare({ ...change, replaceInvitationId: first.id }, list, groups, full);
  const { result } = await reopened.send(replacement, groups, true, signal);
  expect(result).toMatchObject({ shared: false, emailed: true });
  expect(result.invitation.id).not.toBe(first.id);
  expect(mail).toHaveBeenCalledTimes(2);
});

it("blocks an invitation sent elsewhere after the sheet was opened", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const change = { kind: "invite", email: "another-device@example.test", role: "viewer" };
  const attempt = await observed(owner, change, groups);
  const first = ok(await f.owner.post(f.path + "/guests", { email: change.email, role: change.role }));
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "shares_changed" } });
  expect(f.control.writes).toEqual([]);
  expect((await f.browser()).pendingGuests).toEqual([first.invitation]);
});

it("keeps a manager's own Full access when sharing by their email", async () => {
  const f = await fixture();
  const manager = await f.device("manager");
  const groups = await manager.api.groups();
  const id = await f.accounts.manager.id();
  const { email } = (await f.browser()).shares.find(({ userId }) => userId === id);
  const attempt = await observed(manager, { kind: "invite", email, role: "viewer" }, groups);
  await expect(manager.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "already_shared" } });
  expect(f.control.writes).toEqual([]);
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: id, role: "full" }));
});

it("replays a removal without removing access another device added after the lost reply", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const id = await f.accounts.editor.id();
  const attempt = await observed(owner, { kind: "removePerson", id }, groups);
  f.control.dropReply = true;
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
  ok(await f.owner.put(f.path + "/shares", { userId: id, role: "commenter" }));
  await owner.operation.send(attempt, groups, true, signal, true);
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: id, role: "commenter" }));
});

it("shares with a looked-up member as Full and explains Full for an unknown address", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const change = { kind: "invite", email: "target@example.com", role: "full" };
  const member = await observed(owner, change, groups);
  expect(await owner.operation.send(member, groups, true, signal)).toEqual({ result: { shared: true } });
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "full" }));
  const guest = await observed(owner, { ...change, email: "missing@example.test" }, groups);
  await expect(owner.operation.send(guest, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "guest_role" } });
  expect(guest.failure).toMatchObject({ message: "error.guestRole" });
  expect(f.control.writes).toHaveLength(1);
  expect((await f.browser()).pendingGuests).toEqual([]);
});
