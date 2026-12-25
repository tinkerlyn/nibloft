import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import {
  auditEvents,
  groupMembers,
  groups,
  pagePermissions,
  pages,
  teamAccessRevocations,
  teamDraftRecoveryRequests,
  teamDraftRecoveryScopes,
  teamMembers,
  teams,
  users,
  workspaceGroupMembers,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const browser = "/api/auth/draft-recovery";
const mobile = "/api/mobile/v1/account/draft-recovery";
const teamId = "team";
const workspaceId = "team-workspace";
const membership = "/api/machine/v1/teams/team/members/member";
const pageId = "team-page";
type Scope = { instanceId: string; teamId: string; workspaceId: string; scopeId: string };

let app: FastifyInstance;
let admin: Client;
let member: Client;
let owner: Client;
let anon: Client;

function signedIn(userId: string) {
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return client;
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  const adminId = await admin.id();
  app.db
    .insert(users)
    .values(
      ["member", "owner", "manager", "other", "guest"].map((id) => ({
        id,
        name: id,
        email: `${id}@example.test`,
        passwordHash: "unused",
        role: id === "guest" ? ("guest" as const) : ("member" as const),
      })),
    )
    .run();
  app.db
    .insert(teams)
    .values([
      { id: teamId, name: "Team" },
      { id: "other-team", name: "Other team" },
    ])
    .run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId, userId: "owner", role: "owner" },
      { teamId, userId: "manager", role: "admin" },
      { teamId, userId: "member", role: "member" },
      { teamId: "other-team", userId: "other", role: "owner" },
    ])
    .run();
  app.db
    .insert(workspaces)
    .values([
      { id: workspaceId, name: "Team workspace", kind: "shared" },
      { id: "team-otherspace", name: "Other workspace", kind: "shared" },
      { id: "personal", name: "Personal", kind: "shared" },
    ])
    .run();
  app.db
    .insert(workspaceOwnership)
    .values([
      { workspaceId, teamId },
      { workspaceId: "team-otherspace", teamId },
      { workspaceId: "personal", accountId: "member" },
    ])
    .run();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId, userId: adminId, role: "owner" },
      { workspaceId, userId: "member", role: "editor" },
      { workspaceId: "team-otherspace", userId: "member", role: "viewer" },
      { workspaceId: "personal", userId: "member", role: "owner" },
    ])
    .run();
  app.db
    .insert(pages)
    .values([
      { id: pageId, workspaceId, title: "Hidden team original" },
      { id: "personal-page", workspaceId: "personal", title: "Personal" },
    ])
    .run();
  member = signedIn("member");
  owner = signedIn("owner");
  anon = new Client(app);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

function expectStatus(response: LightMyRequestResponse, status: number, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  if (error) expect(response.json()).toEqual({ error, message: expect.any(String) });
  return response.json();
}

async function currentScope() {
  const value = expectStatus(await member.post(`${browser}/scope`, { workspaceId }), 200) as Scope;
  expect(value).toEqual({ instanceId: expect.any(String), teamId, workspaceId, scopeId: expect.any(String) });
  return value;
}

async function machineHeaders() {
  const response = await admin.post("/api/admin/machine-keys", { name: "Membership fixture", scope: { kind: "team", id: teamId }, actions: ["members:write"] });
  expect(response.statusCode, response.body).toBe(200);
  return bearer(response.json().secret);
}

async function remove(headers?: Record<string, string>) {
  const response = await anon.request("DELETE", membership, undefined, headers ?? (await machineHeaders()));
  expect(response.statusCode, response.body).toBe(204);
  return response;
}

const generation = () => app.db.select({ value: teamAccessRevocations.recoveryGeneration }).from(teamAccessRevocations).get()?.value;
const review = (body: object = { teamId }) => owner.post(`${browser}/review`, body);
const decide = (requestId: string, decision: "approved" | "denied") => owner.post(`${browser}/decide`, { teamId, requestId, decision });

it("binds browser and device requests to the same draft and authorizes only a fresh local recovery check", async () => {
  const device = bearer((await signInDevice(anon, member)).access_token);
  const draft = { ...(await currentScope()), draftRef: randomUUID() };
  expect(expectStatus(await anon.post(`${mobile}/scope`, { workspaceId }, device), 200)).toEqual({
    instanceId: draft.instanceId,
    teamId,
    workspaceId,
    scopeId: draft.scopeId,
  });
  const unrelated = expectStatus(await member.post(`${browser}/scope`, { workspaceId: "personal" }), 404, "not_found");
  expectStatus(await member.post(`${browser}/scope`, { workspaceId: "team-otherspace" }), 404, "not_found");
  expectStatus(await member.post(`${browser}/request`, draft), 404, "not_found");
  await remove();
  expect(generation()).toMatch(/^[a-f0-9-]{36}$/);
  expect(expectStatus(await member.post(`${browser}/scope`, { workspaceId }), 404, "not_found")).toEqual(unrelated);
  expectStatus(await anon.post(`${mobile}/check`, draft, device), 404, "not_found");

  const responses = await Promise.all([member.post(`${browser}/request`, draft), anon.post(`${mobile}/request`, draft, device)]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 201]);
  const { requestId } = expectStatus(responses[0]!, responses[0]!.statusCode);
  expect(expectStatus(responses[1]!, responses[1]!.statusCode)).toEqual({ requestId });
  expect(expectStatus(await member.post(`${browser}/check`, draft), 200)).toEqual({ state: "pending" });
  expect(expectStatus(await review(), 200)).toEqual({
    requests: [{ requestId, accountId: "member", accountName: "member", workspaceId, workspaceName: "Team workspace", createdAt: expect.any(String) }],
    next: null,
  });

  const decisions = await Promise.all([decide(requestId, "approved"), decide(requestId, "denied")]);
  const approved = decisions[0]!.statusCode === 200;
  const winner = approved ? "approved" : "denied";
  expectStatus(decisions[approved ? 1 : 0]!, 409, "recovery_already_decided");
  expect(expectStatus(await decide(requestId, winner), 200)).toEqual({ state: winner });
  expect(expectStatus(await anon.post(`${mobile}/check`, draft, device), 200)).toEqual({ state: winner });
  app.db
    .update(deviceSessions)
    .set({ accessExpiresAt: Date.now() })
    .where(eq(deviceSessions.accessHash, hashToken(device.authorization.slice(7))))
    .run();
  expectStatus(await anon.post(`${mobile}/check`, draft, device), 401, "access_token_expired");
  expect(expectStatus(await member.post(`${browser}/check`, draft), 200)).toEqual({ state: winner });
  expect(expectStatus(await review(), 200)).toEqual({ requests: [], next: null });
  expectStatus(await member.post(`${browser}/check`, { ...draft, draftRef: randomUUID() }), 404, "not_found");
  expect((await member.get(`/api/pages/${pageId}`)).statusCode).toBe(404);
  expect((await member.put(`/api/pages/${pageId}/content`, { markdown: "Pending update" })).statusCode).toBe(404);
  expect((await member.get(`/api/auth/workspaces/${workspaceId}/policy`)).statusCode).toBe(404);
  expect((await member.get("/api/pages/personal-page")).statusCode).toBe(200);
  expect((await member.put("/api/pages/personal-page/content", { markdown: "Independent work" })).statusCode).toBe(200);

  const recoveryAudit = app.db
    .select()
    .from(auditEvents)
    .where(sql`${auditEvents.action} LIKE 'team_draft_recovery.%'`)
    .all();
  expect(recoveryAudit.map(({ action }) => action)).toEqual(["team_draft_recovery.requested", `team_draft_recovery.${winner}`]);
  expect(recoveryAudit.map(({ actorId, details }) => ({ actorId, details }))).toEqual([
    { actorId: "member", details: { teamId, accountId: "member", requestId } },
    { actorId: "owner", details: { teamId, accountId: "member", requestId } },
  ]);
  expect(JSON.stringify(recoveryAudit)).not.toContain(draft.draftRef);
  expect(JSON.stringify(recoveryAudit)).not.toContain(draft.scopeId);
});

it("requires a real owner, the authenticated claimant and matching scopes, and refuses content and cross-origin requests", async () => {
  const draft = { ...(await currentScope()), draftRef: randomUUID() };
  const machine = await machineHeaders();
  await remove(machine);
  const { requestId } = expectStatus(await member.post(`${browser}/request`, draft), 201);
  const decision = { teamId, requestId, decision: "approved" };
  for (const client of [admin, member, signedIn("manager"), signedIn("other")]) {
    expectStatus(await client.post(`${browser}/decide`, decision), 404, "not_found");
    expectStatus(await client.post(`${browser}/review`, { teamId }), 404, "not_found");
  }
  expectStatus(await signedIn("other").post(`${browser}/decide`, { ...decision, teamId: "other-team" }), 404, "not_found");
  expectStatus(await anon.post(`${browser}/decide`, decision, machine), 401, "bad_token");
  expectStatus(await owner.post(`${browser}/decide`, decision, machine), 401, "bad_token");
  expectStatus(await owner.post(`${browser}/decide`, { ...decision, isOwner: true }), 400, "invalid_input");
  expectStatus(await owner.post(`${browser}/decide`, decision, { origin: "https://different.example.test" }), 403, "bad_origin");
  expectStatus(await member.post(`${browser}/request`, { ...draft, content: "Prohibited" }), 400, "invalid_input");
  expectStatus(await member.post(`${browser}/request`, { ...draft, accountId: "other" }), 400, "invalid_input");
  expectStatus(await anon.post(`${browser}/check`, draft), 401, "unauthorized");
  expectStatus(await signedIn("guest").post(`${browser}/check`, draft), 404, "not_found");
  expectStatus(await member.post(`${mobile}/check`, draft), 401, "unauthorized");
  const ownerDevice = bearer((await signInDevice(anon, owner)).access_token);
  expectStatus(await owner.post(`${browser}/decide`, decision, ownerDevice), 403, "mobile_route_not_allowed");
  expectStatus(await member.post(`${mobile}/check`, draft, ownerDevice), 404, "not_found");
  expectStatus(await member.post(`${mobile}/check`, draft, { ...ownerDevice, origin: "https://different.example.test" }), 403, "bad_origin");

  for (const invalid of [
    { ...draft, instanceId: "other-instance" },
    { ...draft, teamId: "other-team" },
    { ...draft, workspaceId: "team-otherspace" },
    { ...draft, scopeId: randomUUID() },
  ]) {
    expectStatus(await member.post(`${browser}/request`, invalid), 404, "not_found");
    expectStatus(await member.post(`${browser}/check`, invalid), 404, "not_found");
  }
  const apiToken = createApiToken(app.db, "member", { name: "Personal fixture", workspaceIds: ["personal"], readOnly: false, expiresInDays: null });
  const api = await member.post(`${browser}/check`, draft, bearer(apiToken.token));
  expect(api.statusCode, api.body).toBeGreaterThanOrEqual(400);
  expect(api.headers["cache-control"]).toBe("private, no-store");
  expectStatus(await decide(requestId, "denied"), 200);
  expect(expectStatus(await member.post(`${browser}/check`, draft), 200)).toEqual({ state: "denied" });
  expectStatus(await decide(requestId, "approved"), 409, "recovery_already_decided");
});

it("permanently invalidates approvals when their owner loses authority and closes each removal on rejoin", async () => {
  const draft = { ...(await currentScope()), draftRef: randomUUID() };
  const headers = await machineHeaders();
  const receipt = { ...headers, "idempotency-key": "original-removal" };
  await remove(receipt);
  const firstGeneration = generation();
  const { requestId } = expectStatus(await member.post(`${browser}/request`, draft), 201);
  expectStatus(await decide(requestId, "approved"), 200);
  expect(expectStatus(await member.post(`${browser}/check`, draft), 200)).toEqual({ state: "approved" });

  const ownerMembership = and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, "owner"));
  app.db.update(teamMembers).set({ role: "admin" }).where(ownerMembership).run();
  expectStatus(await member.post(`${browser}/check`, draft), 404, "not_found");
  expectStatus(await decide(requestId, "approved"), 404, "not_found");
  app.db.update(teamMembers).set({ role: "owner" }).where(ownerMembership).run();
  expectStatus(await member.post(`${browser}/check`, draft), 404, "not_found");
  expectStatus(await decide(requestId, "approved"), 404, "not_found");

  expect((await anon.request("PUT", membership, { role: "member" }, headers)).statusCode).toBe(201);
  expectStatus(await member.post(`${browser}/check`, draft), 404, "not_found");
  expect(app.db.select().from(teamDraftRecoveryRequests).all()).toEqual([]);
  app.db.insert(workspaceMembers).values({ workspaceId, userId: "member", role: "editor" }).run();
  const replay = await remove(receipt);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(generation()).toBe(firstGeneration);
  const second = { ...(await currentScope()), draftRef: randomUUID() };
  expect(second.scopeId).not.toBe(draft.scopeId);
  await remove(headers);
  expect(generation()).not.toBe(firstGeneration);
  expectStatus(await member.post(`${browser}/request`, draft), 404, "not_found");
  expectStatus(await decide(requestId, "approved"), 404, "not_found");
  const fresh = expectStatus(await member.post(`${browser}/request`, second), 201).requestId;
  expectStatus(await decide(fresh, "approved"), 200);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, "owner")).run();
  app.db.update(users).set({ disabled: false }).where(eq(users.id, "owner")).run();
  expectStatus(await member.post(`${browser}/check`, second), 404, "not_found");
});

it("requires an edit grant at removal, supports group editors and rejects approvals after a transfer or restore", async () => {
  const old = { ...(await currentScope()), draftRef: randomUUID() };
  app.db
    .update(workspaceMembers)
    .set({ role: "viewer" })
    .where(and(eq(workspaceMembers.userId, "member"), eq(workspaceMembers.workspaceId, workspaceId)))
    .run();
  // A page grant alone cannot establish workspace-wide draft provenance.
  app.db.insert(pagePermissions).values({ pageId, userId: "member", role: "editor" }).run();
  app.db.insert(groups).values({ id: "editors", name: "Editors" }).run();
  app.db.insert(groupMembers).values({ groupId: "editors", userId: "member" }).run();
  app.db.insert(workspaceGroupMembers).values({ workspaceId: "team-otherspace", role: "editor", groupId: "editors" }).run();
  const other = { ...(expectStatus(await member.post(`${browser}/scope`, { workspaceId: "team-otherspace" }), 200) as Scope), draftRef: randomUUID() };
  await remove();
  expectStatus(await member.post(`${browser}/request`, old), 404, "not_found");
  const first = expectStatus(await member.post(`${browser}/request`, other), 201).requestId;
  const second = expectStatus(await member.post(`${browser}/request`, { ...other, draftRef: randomUUID() }), 201).requestId;
  const reviewFirst = expectStatus(await review({ teamId, limit: 1 }), 200);
  expect(reviewFirst.requests[0].requestId).toBe(reviewFirst.next);
  const reviewNext = expectStatus(await review({ teamId, limit: 1, after: reviewFirst.next }), 200);
  expect([reviewFirst.next, reviewNext.requests[0].requestId].sort()).toEqual([first, second].sort());
  expect(reviewNext.next).toBeNull();
  expectStatus(await decide(first, "approved"), 200);

  app.db.run(sql`UPDATE sync_instance SET incarnation = lower(hex(randomblob(16))) WHERE id = 1`);
  expectStatus(await member.post(`${browser}/check`, other), 404, "not_found");
  expectStatus(await decide(second, "approved"), 404, "not_found");
  expect(expectStatus(await review(), 200)).toEqual({ requests: [], next: null });

  for (const teamId of ["other-team", "team"]) {
    app.db.update(workspaceOwnership).set({ teamId }).where(eq(workspaceOwnership.workspaceId, "team-otherspace")).run();
  }
  expect(app.db.select().from(teamDraftRecoveryScopes).all()).toEqual([]);
  expect(app.db.select().from(teamDraftRecoveryRequests).all()).toEqual([]);
});
