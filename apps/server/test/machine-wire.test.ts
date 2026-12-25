import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSession } from "../src/auth/sessions.js";
import {
  apiTokens,
  attachments,
  groupMembers,
  groups,
  invitations,
  oauthClients,
  oauthCodes,
  pageGroupPermissions,
  pagePermissions,
  pages,
  teamInvitations,
  teamMembers,
  teams,
  users,
  workspaceGroupMembers,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { pull, snapshot, snapshotPath } from "./fixtures/mobile-changes.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const RATE_LIMIT = vi.hoisted(() => {
  // Machine routes read their budget at module load. Override it only in this test file's worker.
  vi.stubEnv("MACHINE_API_RATE_LIMIT", "20");
  return 20;
});

const machine = "/api/machine/v1";
const adminKeys = "/api/admin/machine-keys";
const sourceCodeUrl = "https://source.example.test/server";
const isoDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
let app: FastifyInstance;
let admin: Client;

beforeEach(async () => {
  app = await makeApp(undefined, { SOURCE_CODE_URL: sourceCodeUrl });
  admin = await setupAdmin(app);
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});
afterAll(() => vi.unstubAllEnvs());

type Scope = { kind: "instance" } | { kind: "team" | "account"; id: string };

async function issue(actions: string[], scope: Scope = { kind: "instance" }) {
  const response = await admin.post(adminKeys, { name: "Example integration", scope, actions });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function call(secret: string, method: "GET" | "PATCH" | "PUT" | "DELETE", path: string, payload?: object, headers?: Record<string, string>) {
  return app.inject({ method, url: `${machine}${path}`, payload, headers: { authorization: `Bearer ${secret}`, ...headers } });
}

function expectError(response: LightMyRequestResponse, status: number, error: string, extra: object = {}) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toEqual({ error, message: expect.any(String), ...extra });
  expect(response.headers["cache-control"]).toContain("no-store");
}

it("returns the complete key and instance descriptors and shares identity with mobile discovery", async () => {
  app.db.insert(teams).values({ id: "team_a", name: "Example team" }).run();
  const issued = await issue(["members:read"], { kind: "team", id: "team_a" });
  expect(issued).toEqual({
    secret: expect.stringMatching(/^nmk_/),
    key: {
      id: expect.any(String),
      name: "Example integration",
      prefix: issued.secret.slice(0, 10),
      scope: { kind: "team", id: "team_a" },
      actions: ["members:read"],
      status: "active",
      createdBy: await admin.id(),
      createdAt: expect.stringMatching(isoDate),
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
      rotatedFrom: null,
    },
  });
  const health = await app.inject("/api/health");
  expect(health.statusCode).toBe(200);
  expect(health.json()).toEqual({ ok: true, version: expect.any(String), sourceCodeUrl });
  const discovery = await app.inject("/api/mobile/discovery");
  expect(discovery.statusCode).toBe(200);
  const instance = await call(issued.secret, "GET", "/instance");
  expect(instance.statusCode).toBe(200);
  expect(instance.headers["cache-control"]).toBe("no-store");
  expect(instance.json()).toEqual({
    api: { version: 1 },
    instanceId: discovery.json().instanceId,
    version: health.json().version,
    sourceCodeUrl,
    key: issued.key,
  });
  expect(instance.json().instanceId).toMatch(/^[a-f0-9]{32}$/);
});

it("distinguishes stored and effective policy, validates patch bounds, and preserves the replay receipt", async () => {
  app.db.insert(teams).values({ id: "team_a", name: "Example team" }).run();
  const { secret } = await issue(["policy:read", "policy:write"]);
  const team = "/teams/team_a/policy";
  const patch = (path: string, payload: object, version: number, idempotencyKey?: string) =>
    call(secret, "PATCH", path, payload, {
      "if-match": `"${version}"`,
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    });

  const ceiling = await patch("/instance/policy", { limits: { storageBytes: 32 }, features: { publicLinks: false } }, 0);
  expect(ceiling.statusCode).toBe(200);
  for (const invalid of [
    { limits: { storageBytes: -1 } },
    { limits: { storageBytes: Number.MAX_SAFE_INTEGER + 1 } },
    { limits: { historyDays: 0.5 } },
    { limits: null },
    { features: { publicLinks: 1 } },
    { features: { unknown: true } },
  ]) {
    expectError(await patch(team, invalid, 0), 400, "invalid_input");
  }
  expectError(await call(secret, "PATCH", team, {}), 428, "precondition_required");
  expectError(await call(secret, "PATCH", team, {}, { "if-match": "*" }), 400, "invalid_if_match");

  const settings = { limits: { storageBytes: Number.MAX_SAFE_INTEGER, historyDays: 0 }, features: { publicLinks: true } };
  const saved = await patch(team, settings, 0, "team-policy");
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toEqual({ revision: 1, ...settings });
  const stored = await call(secret, "GET", team);
  expect(stored.headers.etag).toBe('"1"');
  expect(stored.json()).toEqual(saved.json());
  const effective = await call(secret, "GET", `${team}/effective`);
  expect(effective.statusCode).toBe(200);
  expect(effective.headers.etag).toBeUndefined();
  expect(effective.json()).toEqual({ revision: 1, limits: { storageBytes: 32, historyDays: 0 }, features: { publicLinks: false } });

  expectError(await patch(team, {}, 0), 412, "policy_revision_conflict", { revision: 1 });
  const noSettings = await patch(team, { reason: "Check current policy" }, 1);
  expect(noSettings.headers.etag).toBe('"1"');
  const removed = await patch(team, { limits: { historyDays: null }, features: { publicLinks: null } }, 1);
  expect(removed.json()).toEqual({ revision: 2, limits: { storageBytes: Number.MAX_SAFE_INTEGER }, features: {} });
  const replay = await patch(team, settings, 2, "team-policy");
  expect(replay.statusCode).toBe(200);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(replay.headers.etag).toBe('"1"');
  expect(replay.body).toBe(saved.body);
  expect((await call(secret, "GET", team)).json()).toEqual(removed.json());
});

it("pages complete audit entries by scope and exposes the client address only to administrator sessions", async () => {
  app.db.insert(teams).values({ id: "team_a", name: "Example team" }).run();
  const { key, secret } = await issue(["policy:read", "audit:read"], { kind: "team", id: "team_a" });
  const policyPath = "/teams/team_a/policy";
  expect((await call(secret, "GET", policyPath)).statusCode).toBe(200);
  const outOfScope = await call(secret, "GET", "/instance/policy");
  const missing = await call(secret, "GET", "/teams/missing/policy");
  expectError(outOfScope, 404, "not_found");
  expect(missing.body).toBe(outOfScope.body);

  const first = await call(secret, "GET", "/teams/team_a/audit?limit=1");
  expect(first.statusCode).toBe(200);
  const refusal = {
    id: expect.any(String),
    createdAt: expect.stringMatching(isoDate),
    key: { id: key.id, name: key.name },
    resource: { kind: "team", id: "team_a" },
    action: null,
    event: "request.refused",
    method: "GET",
    route: `${machine}/teams/:teamId/policy`,
    status: 404,
    target: null,
    details: null,
    idempotencyKey: null,
  };
  expect(first.json()).toEqual({ entries: [refusal], next: expect.any(String) });
  const cursor = encodeURIComponent(first.json().next);
  const rest = await call(secret, "GET", `/teams/team_a/audit?before=${cursor}`);
  expect(rest.statusCode).toBe(200);
  expect(rest.json()).toEqual({
    entries: [
      { ...refusal, route: `${machine}/instance/policy` },
      { ...refusal, action: "policy:read", event: "policy.read", status: 200 },
    ],
    next: null,
  });
  const adminPage = await admin.get(`${adminKeys}/audit?keyId=${key.id}&before=${cursor}`);
  expect(adminPage.statusCode).toBe(200);
  expect(adminPage.json()).toEqual({ entries: rest.json().entries.map((entry: object) => ({ ...entry, ip: expect.any(String) })), next: null });
});

it("throttles attempts per key, counts refused calls and reopens the sliding window", async () => {
  const first = await issue(["policy:read"]);
  const second = await issue(["usage:read"]);
  const now = new Date("2026-01-05T12:00:00Z");
  vi.setSystemTime(now);
  for (let i = 0; i < RATE_LIMIT; i++) {
    // All these requests pass authentication, then fail the action check.
    expect((await call(first.secret, "GET", "/instance/usage")).statusCode).toBe(403);
  }
  const limited = await call(first.secret, "GET", "/instance/policy");
  expectError(limited, 429, "too_many_requests");
  expect(limited.headers["retry-after"]).toBe("60");

  const usage = await call(second.secret, "GET", "/instance/usage?period=2026-01");
  expect(usage.statusCode).toBe(200);
  expect(usage.json().api).toEqual({ calls: 0, machineCalls: RATE_LIMIT + 1 });
  vi.setSystemTime(now.getTime() + 60_000);
  expect((await call(first.secret, "GET", "/instance/policy")).statusCode).toBe(200);
});

it("revokes team workspace, page, inherited and group access while preserving independent access", async () => {
  const member = await inviteUser(app, admin, { name: "Example member", email: "member@example.test", password: "example-password" });
  const accountId = await member.id();
  const adminId = await admin.id();
  const personalSpace = await member.personalWorkspace();
  const personalPage = await member.createPage(personalSpace, "Personal page");
  const anon = new Client(app);
  const native = bearer((await signInDevice(anon, member)).access_token);
  app.db
    .insert(teams)
    .values([
      { id: "team_a", name: "Example team" },
      { id: "team_b", name: "Other team" },
    ])
    .run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId: "team_a", userId: accountId, role: "member" },
      { teamId: "team_b", userId: accountId, role: "admin" },
    ])
    .run();
  app.db
    .insert(workspaces)
    .values([
      { id: "shared_space", name: "Shared space", kind: "shared" },
      { id: "page_space", name: "Shared page space", kind: "shared" },
      { id: "group_space", name: "Group space", kind: "shared" },
      { id: "other_space", name: "Other space", kind: "shared" },
      { id: "independent_space", name: "Independent space", kind: "shared" },
    ])
    .run();
  app.db
    .insert(workspaceOwnership)
    .values([
      { workspaceId: "shared_space", teamId: "team_a" },
      { workspaceId: "page_space", teamId: "team_a" },
      { workspaceId: "group_space", teamId: "team_a" },
      { workspaceId: "other_space", teamId: "team_b" },
    ])
    .run();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: "shared_space", userId: adminId, role: "owner" },
      { workspaceId: "shared_space", userId: accountId, role: "editor" },
      { workspaceId: "page_space", userId: adminId, role: "owner" },
      { workspaceId: "other_space", userId: accountId, role: "editor" },
    ])
    .run();
  const directPage = await admin.createPage("shared_space", "Workspace grant");
  const sharedPage = await admin.createPage("page_space", "Direct page grant");
  const child = await admin.createPage("page_space", "Inherited page grant", sharedPage);
  const groupPage = await admin.createPage("page_space", "Group page grant");
  const otherPage = await member.createPage("other_space", "Other team's page");
  app.db
    .insert(pages)
    .values([
      { id: "group_workspace_page", workspaceId: "group_space", title: "Group workspace grant" },
      { id: "independent_page", workspaceId: "independent_space", parentId: groupPage, title: "Independent page" },
      { id: "foreign_child", workspaceId: "page_space", parentId: "independent_page", title: "Team page with a foreign ancestor" },
    ])
    .run();
  app.db
    .insert(pagePermissions)
    .values([
      { pageId: sharedPage, userId: accountId, role: "editor" },
      { pageId: "independent_page", userId: accountId, role: "editor" },
    ])
    .run();
  app.db.insert(groups).values({ id: "readers", name: "Instance readers" }).run();
  app.db.insert(groupMembers).values({ groupId: "readers", userId: accountId }).run();
  app.db
    .insert(workspaceGroupMembers)
    .values([
      { groupId: "readers", workspaceId: "group_space", role: "viewer" },
      { groupId: "readers", workspaceId: "independent_space", role: "viewer" },
    ])
    .run();
  app.db.insert(pageGroupPermissions).values({ groupId: "readers", pageId: groupPage, role: "editor" }).run();
  app.db.insert(users).values({ id: "guest", name: "Guest", email: "guest@example.test", passwordHash: "unused", role: "guest" }).run();
  app.db.insert(pagePermissions).values({ pageId: sharedPage, userId: "guest", role: "viewer" }).run();
  const guest = new Client(app);
  guest.cookie = `nibloft_session=${createSession(app.db, "guest").token}`;

  const sample = Buffer.from("disposable attachment");
  const fileId = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(fileId, sample);
  app.db.insert(attachments).values({ id: fileId, pageId: child, filename: "sample.txt", mimeType: "text/plain", size: sample.length }).run();
  const policy = (id: string) => `/api/auth/workspaces/${id}/policy`;
  const deviceGet = (url: string) => anon.request("GET", url, undefined, native);
  const devicePolicy = (id: string) => `/api/mobile/v1/workspaces/${id}/policy`;
  const deviceDocument = (id: string) => `/api/mobile/v1/documents/snapshot?id=${id}`;
  const download = (id: string) => `/api/mobile/v1/assets/download?id=${id}&incarnation=${mobileGeneration(app.db)}`;
  const teamPages = [directPage, sharedPage, child, groupPage, "group_workspace_page", "foreign_child"];
  const independentPages = [personalPage, otherPage, "independent_page"];
  for (const id of [...teamPages, ...independentPages]) expect((await member.get(`/api/pages/${id}`)).statusCode, id).toBe(200);
  const before = await member.get(policy("shared_space"));
  expect(before.statusCode).toBe(200);
  expect(before.json().storage).toEqual({ usedBytes: sample.length, reservedBytes: 0 });
  expect((await deviceGet(devicePolicy("group_space"))).statusCode).toBe(200);
  expect((await deviceGet(deviceDocument(child))).statusCode).toBe(200);
  expect((await deviceGet(download(fileId))).rawPayload).toEqual(sample);
  expect((await guest.get(`/api/pages/${child}`)).statusCode).toBe(200);
  const replica = await snapshot(anon, native);
  const frozen = (await deviceGet(`${snapshotPath}?limit=1`)).json();
  expect(frozen.nextCursor).toBeTruthy();
  const pageIds = (entries: typeof replica.entries) => entries.flatMap((entry) => (entry.type === "page" ? [entry.id] : []));
  expect(pageIds(replica.entries)).toEqual(expect.arrayContaining([...teamPages, ...independentPages]));

  const makeToken = async (workspaceIds: string[]) => {
    const response = await member.post("/api/tokens", { name: "Example token", workspaceIds, readOnly: true, expiresInDays: null });
    expect(response.statusCode).toBe(200);
    return bearer(response.json().token);
  };
  const teamToken = await makeToken(["shared_space"]);
  const mixedToken = await makeToken(["shared_space", "other_space"]);
  expect((await anon.request("GET", `/api/pages/${directPage}`, undefined, teamToken)).statusCode).toBe(200);
  app.db.insert(oauthClients).values({ id: "integration", name: "Example integration", redirectUris: [] }).run();
  app.db
    .insert(oauthCodes)
    .values(
      [
        { codeHash: "team-code", workspaceIds: ["shared_space"] },
        { codeHash: "mixed-code", workspaceIds: ["shared_space", "other_space"] },
      ].map((row) => ({
        ...row,
        userId: accountId,
        clientId: "integration",
        redirectUri: "https://example.test/",
        codeChallenge: "unused",
        readOnly: true,
        expiresAt: new Date(Date.now() + 60_000),
      })),
    )
    .run();
  app.db
    .insert(teamInvitations)
    .values([
      { id: "pending_a", teamId: "team_a", email: "MEMBER@example.test", role: "member" },
      { id: "pending_b", teamId: "team_b", email: "member@example.test", role: "member" },
      { id: "someone_else", teamId: "team_a", email: "new@example.test", role: "member", status: "accepted" },
    ])
    .run();
  app.db
    .insert(invitations)
    .values(
      [
        { id: "issued", pageId: directPage, createdBy: accountId, email: "invitee@example.test" },
        { id: "received", pageId: child, createdBy: adminId, email: "MEMBER@example.test" },
        { id: "other_invite", pageId: otherPage, createdBy: accountId, email: "invitee@example.test" },
      ].map((row) => ({ ...row, tokenHash: row.id, role: "guest" as const, pageRole: "viewer" as const, expiresAt: new Date(Date.now() + 60_000) })),
    )
    .run();

  const { secret } = await issue(["members:write", "usage:read"]);
  const membership = `/teams/team_a/members/${accountId}`;
  const receipt = { "idempotency-key": "offboard-example" };
  const remove = await call(secret, "DELETE", membership, undefined, receipt);
  expect(remove.statusCode).toBe(204);
  expect(remove.body).toBe("");

  const report = {
    period: "2000-01",
    storage: { usedBytes: 0, reservedBytes: 0 },
    api: { calls: 0, machineCalls: 0 },
    mcp: { calls: 0 },
    ai: { requests: 0, inputTokens: 0, outputTokens: 0 },
  };
  const teamUsage = await call(secret, "GET", `/teams/team_a/usage?period=2000-01`);
  expect(teamUsage.json()).toEqual({
    ...report,
    storage: { usedBytes: sample.length, reservedBytes: 0 },
    members: { total: 0, owners: 0, admins: 0, members: 0, pendingInvitations: 0 },
  });
  const accountUsage = await call(secret, "GET", `/accounts/${accountId}/usage?period=2000-01`);
  expect(accountUsage.json()).toEqual({ ...report, teams: { total: 1 } });

  const missing = await call(secret, "DELETE", "/teams/team_a/members/missing");
  expectError(missing, 404, "not_found");
  expect((await call(secret, "DELETE", membership)).body).toBe(missing.body);
  for (const id of teamPages) {
    const response = await member.get(`/api/pages/${id}`);
    expect(response.statusCode, id).toBe(404);
    expect(response.body).toBe((await member.get("/api/pages/missing")).body);
  }
  for (const [path, missingPath] of [
    [policy("shared_space"), policy("missing")],
    [`/api/attachments/${fileId}`, "/api/attachments/missing"],
  ] as const) {
    const response = await member.get(path);
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe((await member.get(missingPath)).body);
  }
  for (const path of ["/api/pages/shared", "/api/pages/all"]) {
    const response = await member.get(path);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("foreign_child");
  }
  const independentShares = await member.get("/api/pages/independent_page/shares");
  expect(independentShares.statusCode).toBe(200);
  expect(independentShares.json().groupShares).toEqual([]);
  for (const [path, missingPath] of [
    [devicePolicy("group_space"), devicePolicy("missing")],
    [deviceDocument(child), deviceDocument("missing")],
    [download(fileId), download("missing")],
  ] as const) {
    const response = await deviceGet(path);
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe((await deviceGet(missingPath)).body);
  }
  expect((await deviceGet(`${snapshotPath}?cursor=${frozen.nextCursor}`)).json()).toMatchObject({ reason: "grants_changed" });
  const delta = await pull(anon, native, replica, () => 500);
  expect(delta.changes.some((change) => change.type === "remove")).toBe(true);
  expect(pageIds(delta.entries)).toEqual(expect.arrayContaining(independentPages));
  for (const id of teamPages) expect(pageIds(delta.entries)).not.toContain(id);
  for (const id of independentPages) expect((await member.get(`/api/pages/${id}`)).statusCode, id).toBe(200);
  expect((await deviceGet("/api/mobile/v1/account/policy")).statusCode).toBe(200);
  expect((await deviceGet(deviceDocument(otherPage))).statusCode).toBe(200);
  expect((await guest.get(`/api/pages/${child}`)).statusCode).toBe(200);
  expect((await admin.get(`/api/attachments/${fileId}`)).rawPayload).toEqual(sample);
  expect((await anon.request("GET", `/api/pages/${directPage}`, undefined, teamToken)).statusCode).toBe(401);
  expect((await anon.request("GET", `/api/pages/${otherPage}`, undefined, mixedToken)).statusCode).toBe(200);
  expect(app.db.select({ workspaceIds: apiTokens.workspaceIds }).from(apiTokens).all()).toEqual([{ workspaceIds: ["other_space"] }]);
  expect(app.db.select({ id: oauthCodes.codeHash, workspaceIds: oauthCodes.workspaceIds }).from(oauthCodes).all()).toEqual([
    { id: "mixed-code", workspaceIds: ["other_space"] },
  ]);
  expect(app.db.select({ status: teamInvitations.status }).from(teamInvitations).where(eq(teamInvitations.id, "pending_a")).get()?.status).toBe("revoked");
  expect(app.db.select({ status: teamInvitations.status }).from(teamInvitations).where(eq(teamInvitations.id, "pending_b")).get()?.status).toBe("pending");
  expect(app.db.select({ id: invitations.id }).from(invitations).where(eq(invitations.role, "guest")).all()).toEqual([{ id: "other_invite" }]);
  expect(
    app.db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, "team_b"), eq(teamMembers.userId, accountId)))
      .get()?.role,
  ).toBe("admin");

  expect((await call(secret, "PUT", membership, { role: "member" })).statusCode).toBe(201);
  for (const id of teamPages) expect((await member.get(`/api/pages/${id}`)).statusCode, id).toBe(404);
  expect((await member.put(`/api/pages/${child}/content`, { markdown: "Queued offline edit" })).statusCode).toBe(404);
  expect((await admin.put(`/api/pages/${child}/shares`, { userId: accountId, role: "editor" })).statusCode).toBe(200);
  const replay = await call(secret, "DELETE", membership, undefined, receipt);
  expect(replay.statusCode).toBe(204);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect((await member.put(`/api/pages/${child}/content`, { markdown: "Authorized edit" })).statusCode).toBe(200);
  expect((await admin.put("/api/workspaces/shared_space/members", { userId: accountId, role: "viewer" })).statusCode).toBe(200);
  expect((await member.get(`/api/pages/${directPage}`)).statusCode).toBe(200);
  expect((await anon.request("GET", `/api/pages/${directPage}`, undefined, mixedToken)).statusCode).toBe(404);
});

it("keeps all grants on a sole-owner conflict and permits retry after another owner is named", async () => {
  const member = await inviteUser(app, admin, { name: "Space owner", email: "owner@example.test", password: "example-password" });
  const accountId = await member.id();
  const adminId = await admin.id();
  const workspaceId = (await member.post("/api/workspaces", { name: "Team space" })).json().workspace.id as string;
  const pageId = await member.createPage(workspaceId, "Team document");
  app.db.insert(teams).values({ id: "team_a", name: "Example team" }).run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId: "team_a", userId: adminId, role: "owner" },
      { teamId: "team_a", userId: accountId, role: "member" },
    ])
    .run();
  app.db.insert(workspaceOwnership).values({ workspaceId, teamId: "team_a" }).run();
  app.db.insert(pagePermissions).values({ pageId, userId: accountId, role: "editor" }).run();
  app.db.insert(teamInvitations).values({ id: "invite", teamId: "team_a", email: "owner@example.test", role: "member" }).run();
  const { secret } = await issue(["members:write"]);
  const remove = () => call(secret, "DELETE", `/teams/team_a/members/${accountId}`, undefined, { "idempotency-key": "retry-after-transfer" });
  expectError(await remove(), 409, "last_owner");
  expect((await member.get(`/api/auth/workspaces/${workspaceId}/policy`)).json().storage).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect((await member.get(`/api/pages/${pageId}`)).statusCode).toBe(200);
  expect(app.db.select().from(pagePermissions).all()).toHaveLength(1);
  expect(app.db.select().from(teamInvitations).get()?.status).toBe("pending");
  expect((await member.put(`/api/workspaces/${workspaceId}/members`, { userId: adminId, role: "owner" })).statusCode).toBe(200);
  expect((await remove()).statusCode).toBe(204);
  expect((await admin.get(`/api/pages/${pageId}`)).statusCode).toBe(200);
  expect((await member.get(`/api/pages/${pageId}`)).statusCode).toBe(404);
});
import { randomUUID } from "node:crypto";
