import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { ConnectionClient } from "../../src/connection/client";
import { sharingClient } from "../../src/sharing/client";
import { allowsChange, sharingModel } from "../../src/sharing/model";
import { createSharingOperation, sharingFailure } from "../../src/sharing/operation";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { fixtureRoles } from "./fixtures";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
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

  let catalog = { profiles: [], accounts: [] };
  const secrets = new Map();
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
    transport: local.transport,
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "sharing-integration" }),
  });
  const pinned = await client.connectServer(instance.issuer);
  const root = await mkdtemp(join(tmpdir(), "nibloft-real-sharing-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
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
    const request = client.forAccount(identity).request;
    const control = { writes: 0, dropReply: false };
    const api = sharingClient(async (path, options) => {
      if (options?.method) control.writes++;
      const result = await request(path, options);
      if (options?.method && control.dropReply) {
        control.dropReply = false;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      return result;
    });
    return { replica, engine, api, control, operation: createSharingOperation(api, engine.sharing, page, role === "guest") };
  }
  const browser = async () => ok(await owner.get(path + "/shares"));
  return { accounts, device, page, path, groupId, inheritedGroup, targetId, owner, pinned, browser, db: instance.app.db.$client };
}

it("P4 keeps device writes, browser grants and offline lists in step across the five roles", async () => {
  const f = await fixture();
  expect(f.pinned.descriptor.operations.sharing?.grants).toBe(true);
  const owner = await f.device("owner");
  const browserShares = async (browser = f.owner) => ok(await browser.get(f.path + "/shares"));
  const signal = new AbortController().signal;
  const permission = { role: "full", guest: false, online: true };
  const { generation } = await owner.engine.sharing.context(f.page);
  const rawWrite = (change) => owner.api.change(f.page, change, { generation, key: randomUUID() }, signal);
  const groups = await owner.api.groups();
  async function send(change) {
    const snapshot = await owner.operation.refresh();
    const prepared = await owner.operation.prepare(change, snapshot, groups, permission);
    const response = await owner.operation.send(prepared, groups, true, signal);
    expect((await owner.operation.refresh()).list).toEqual(await browserShares());
    return response.result;
  }

  // With the member directory unavailable to devices, the email route grants
  // a verified account access. The regular person PUT can then change it.
  expect(await send({ kind: "invite", email: "target@example.com", role: "editor" })).toEqual({ shared: true });
  expect((await browserShares()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "editor" }));
  await send({ kind: "person", id: f.targetId, role: "viewer" });
  expect((await browserShares()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "viewer" }));
  await send({ kind: "removePerson", id: f.targetId });
  expect((await browserShares()).shares.some(({ userId }) => userId === f.targetId)).toBe(false);
  await rawWrite({ kind: "person", id: f.targetId, role: "commenter" });
  expect((await browserShares()).shares).toContainEqual(expect.objectContaining({ userId: f.targetId, role: "commenter" }));
  await send({ kind: "removePerson", id: f.targetId });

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
    expect(offline.groups).toHaveLength(guest ? 0 : 1);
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
        await expect(current.api.change(f.page, change)).rejects.toMatchObject({ details: { status: guest ? 403 : 404 } });
      }
    }
    if (role === "viewer") viewer = current;
  }

  await expect(viewer.api.change(f.page, { kind: "group", id: f.groupId, role: "viewer" }, { generation, key: randomUUID() }, signal)).rejects.toMatchObject({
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

it("P1 the legacy sharing routes do not enforce generation or idempotency headers", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const count = () => f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action = 'page.shared'").get().n;
  const before = count();
  const headers = { generation: "f".repeat(32), key: randomUUID() };
  const change = { kind: "person", id: f.targetId, role: "viewer" };
  await owner.api.change(f.page, change, headers);
  await owner.api.change(f.page, change, headers);
  expect(count()).toBe(before + 2);
  const invite = { kind: "invite", email: "new@example.test", role: "viewer" };
  const first = await owner.api.change(f.page, invite, headers);
  const second = await owner.api.change(f.page, invite, headers);
  expect(second.invitation.id).not.toBe(first.invitation.id);
}, 120_000);

it("P2 an open sheet cannot re-grant access the browser removed", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const id = await f.accounts.editor.id();
  const attempt = await observed(owner, { kind: "person", id, role: "viewer" }, groups);
  ok(await f.owner.delete(`${f.path}/shares/${id}`));
  await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "shares_changed" } });
  expect(owner.control.writes).toBe(0);
  expect((await f.browser()).shares.some(({ userId }) => userId === id)).toBe(false);
}, 120_000);

it("P3 a lost reply never resends a group grant, widening, removal, or invitation", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const groups = await owner.api.groups();
  const editor = await f.accounts.editor.id();
  const commenter = await f.accounts.commenter.id();
  const cases = [
    [{ kind: "group", id: f.groupId, role: "editor" }, () => f.owner.delete(`${f.path}/group-shares/${f.groupId}`)],
    [{ kind: "person", id: editor, role: "full" }, () => f.owner.put(`${f.path}/shares`, { userId: editor, role: "editor" })],
    [{ kind: "removePerson", id: commenter }, () => f.owner.put(`${f.path}/shares`, { userId: commenter, role: "commenter" })],
    [{ kind: "invite", email: "lost@example.test", role: "viewer" }, async () => {}],
  ];
  for (const [change, restore] of cases) {
    const attempt = await observed(owner, change, groups);
    owner.control.dropReply = true;
    await expect(owner.operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(attempt.failure).toMatchObject({ message: "mobileSharing.writeUncertain", retry: "read" });
    await restore();
    const browser = await f.browser();
    expect((await owner.operation.refresh()).list).toEqual(browser);
    const writes = owner.control.writes;
    await expect(owner.operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    expect(owner.control.writes).toBe(writes);
    expect(await f.browser()).toEqual(browser);
  }
  expect(owner.control.writes).toBe(4);
}, 120_000);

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
  expect(owner.control.writes).toBe(1);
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

it("P7 the invitation rate limit maps to an online retry", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  let limited;
  for (let i = 0; i < 30 && !limited; i++) {
    try {
      await owner.api.change(f.page, { kind: "invite", email: `rate-${i}@example.test`, role: "viewer" });
    } catch (error) {
      limited = error;
    }
  }
  expect(limited).toMatchObject({ code: "throttled", details: { status: 429, serverCode: "too_many_requests" } });
  expect(sharingFailure(limited, true)).toMatchObject({ message: "mobileSharing.rateLimited", retry: "write" });
}, 120_000);

it("P8 a second device cannot widen a role the first device just downgraded", async () => {
  const f = await fixture();
  const owner = await f.device("owner");
  const manager = await f.device("manager");
  const groups = await owner.api.groups();
  const id = await f.accounts.editor.id();
  const a = await observed(owner, { kind: "person", id, role: "viewer" }, groups);
  const b = await observed(manager, { kind: "person", id, role: "full" }, groups);
  await owner.operation.send(a, groups, true, signal);
  await expect(manager.operation.send(b, groups, true, signal)).rejects.toMatchObject({ details: { serverCode: "shares_changed" } });
  expect(manager.control.writes).toBe(0);
  expect((await f.browser()).shares).toContainEqual(expect.objectContaining({ userId: id, role: "viewer" }));
}, 120_000);
