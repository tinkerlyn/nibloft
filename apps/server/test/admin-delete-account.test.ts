import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { AccountDeletionInfo } from "@nibloft/shared";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import {
  aiProviderRequests,
  apiTokens,
  auditEvents,
  invitations,
  machineBackupJobs,
  pagePermissions,
  pages,
  sessions,
  ssoIdentities,
  teamInvitations,
  teamMemberApprovals,
  teamMemberRequests,
  teamMembers,
  teamMembershipEpisodes,
  teams,
  users,
  workspaceMembers,
  workspaces,
} from "../src/db/schema.js";
import { avatarsDir, insertUser } from "../src/users.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const M = "/api/machine/v1";
const HOUR = 3_600_000;

let app: FastifyInstance;
let admin: Client;
let adminId: string;
let anon: Client;
let machineKey: Record<string, string>;

type Person = { id: string; name: string; email: string; browser: Client };

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  adminId = await admin.id();
  anon = new Client(app);
  const key = await admin.post("/api/admin/machine-keys", {
    name: "Fixture",
    scope: { kind: "instance" },
    actions: ["teams:write", "members:write", "members:read", "accounts:write"],
  });
  machineKey = bearer(checked(key).secret);
});

afterEach(async () => {
  // Whatever a test did: no reference points nowhere, and a team with an active member has an active owner.
  expect(app.db.$client.pragma("foreign_key_check")).toEqual([]);
  expect(ownerless()).toEqual([]);
  await app.close();
  app.db.$client.close();
});

function checked(response: LightMyRequestResponse, status = 200, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  if (error) expect(response.json()).toMatchObject({ error });
  return response.json();
}

function person(name: string, role: "admin" | "member" | "guest" = "member"): Person {
  const email = `${name.toLowerCase()}@example.test`;
  const { id } = app.db.transaction((tx) => insertUser(tx, { name, email, emailVerified: true, role, locale: "en", passwordHash: "fixture" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  return { id, name, email, browser };
}

const machine = (method: string, url: string, body?: unknown, headers?: Record<string, string>) =>
  anon.request(method, M + url, body, { ...machineKey, ...headers });

async function team(name: string, owner: Person, ...members: Person[]): Promise<string> {
  const { id } = checked(await machine("POST", "/teams", { name, ownerId: owner.id }), 201).team;
  for (const member of members) checked(await machine("PUT", `/teams/${id}/members/${member.id}`, { role: "member" }), 201);
  return id;
}

const teamSpace = async (actor: Person, teamId: string, name: string): Promise<string> =>
  checked(await actor.browser.post(`/api/teams/${teamId}/workspaces`, { name })).workspace.id;

const remove = ({ id, email }: Pick<Person, "id" | "email">, decisions: object[] = [], actor = admin) =>
  actor.request("DELETE", `/api/admin/users/${id}`, { email, teams: decisions });

const describeDeletion = async ({ id }: Person): Promise<AccountDeletionInfo> => checked(await admin.get(`/api/admin/users/${id}/deletion`)).deletion;

const user = (id: string) => app.db.select().from(users).where(eq(users.id, id)).get();
const roleIn = (teamId: string, userId: string) =>
  app.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .get()?.role;
const spaceRole = (workspaceId: string, userId: string) =>
  app.db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .get()?.role;
const hasTeam = (id: string) => !!app.db.select().from(teams).where(eq(teams.id, id)).get();
const hasSpace = (id: string) => !!app.db.select().from(workspaces).where(eq(workspaces.id, id)).get();
const deletionLines = () => app.db.select().from(auditEvents).where(eq(auditEvents.action, "account.deleted")).all();

/** Teams without an active owner. */
function ownerless() {
  const owned = new Set(
    app.db
      .select({ id: teamMembers.teamId })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(and(eq(teamMembers.role, "owner"), eq(users.disabled, false), ne(users.role, "guest"), isNull(teamMembers.waitingId)))
      .all()
      .map(({ id }) => id),
  );
  return app.db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .all()
    .filter(({ id }) => !owned.has(id));
}

/** Every row of every table, to show that a refusal changed nothing. Sessions note when they were last used. */
function everything() {
  const tables = app.db.$client
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions'")
    .pluck()
    .all() as string[];
  return Object.fromEntries(tables.filter((name) => !name.includes("_fts")).map((name) => [name, app.db.$client.prepare(`SELECT * FROM "${name}"`).all()]));
}

async function refused(target: Person, decisions: object[], error: string, text?: string) {
  const before = everything();
  const body = checked(await remove(target, decisions), 409, error);
  if (text) expect(body.message).toContain(text);
  expect(everything()).toEqual(before);
  expect(user(target.id)).toBeDefined();
  return body;
}

describe("who can delete whom", () => {
  it("is for administrators signed in with a browser", async () => {
    const target = person("Target");
    const member = person("Member");
    const guest = person("Guest", "guest");
    const url = `/api/admin/users/${target.id}`;
    for (const [client, status] of [
      [new Client(app), 401],
      [member.browser, 403],
      [guest.browser, 403],
      [target.browser, 403],
    ] as const) {
      expect((await client.get(`${url}/deletion`)).statusCode).toBe(status);
      expect((await remove(target, [], client)).statusCode).toBe(status);
    }
    const device = bearer((await signInDevice(anon, admin)).access_token);
    checked(await anon.request("GET", `${url}/deletion`, undefined, device), 403, "mobile_route_not_allowed");
    checked(await anon.request("DELETE", url, { email: target.email }, device), 403, "mobile_route_not_allowed");
    const { token } = checked(
      await admin.post("/api/tokens", { name: "Token", workspaceIds: [await admin.personalWorkspace()], readOnly: false, expiresInDays: null }),
    );
    checked(await anon.request("DELETE", url, { email: target.email }, bearer(token)), 403, "token_not_allowed");
    expect((await anon.request("DELETE", url, { email: target.email }, machineKey)).statusCode).toBe(401);
    expect(user(target.id)).toBeDefined();
    expect(deletionLines()).toEqual([]);
  });

  it("asks for the account's email address and refuses anything it doesn't know", async () => {
    const target = person("Target");
    const url = `/api/admin/users/${target.id}`;
    checked(await admin.request("DELETE", url, { email: "someone@example.test" }), 400, "confirmation_mismatch");
    for (const body of [
      undefined,
      {},
      { email: target.email, force: true },
      { email: target.email, teams: [{ teamId: "x" }] },
      { email: target.email, teams: [{ teamId: "x", deleteTeam: false }] },
    ]) {
      expect((await admin.request("DELETE", url, body)).statusCode).toBe(400);
    }
    checked(await admin.request("DELETE", "/api/admin/users/unknown", { email: target.email }), 404, "not_found");
    checked(await admin.get("/api/admin/users/unknown/deletion"), 404, "not_found");
    expect(user(target.id)).toBeDefined();
    checked(await admin.request("DELETE", url, { email: ` ${target.email.toUpperCase()} ` }));
    expect(user(target.id)).toBeUndefined();
  });

  it("allows ten attempts a minute", async () => {
    const target = person("Target");
    const wrong = () => admin.request("DELETE", `/api/admin/users/${target.id}`, { email: "someone@example.test" });
    for (let i = 0; i < 10; i++) expect((await wrong()).statusCode).toBe(400);
    expect((await wrong()).statusCode).toBe(429);
  });

  it("refuses one's own account, with or without another administrator", async () => {
    const self = { id: adminId, email: ADMIN.email };
    checked(await remove(self), 409, "self_delete");
    person("Second", "admin");
    checked(await remove(self), 409, "self_delete");
    expect(user(adminId)).toBeDefined();
  });

  it("leaves an active administrator when two delete each other at once", async () => {
    const second = person("Second", "admin");
    const results = await Promise.all([remove(second), remove({ id: adminId, email: ADMIN.email }, [], second.browser)]);
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 401]);
    const left = app.db
      .select()
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.disabled, false)))
      .all();
    expect(left).toHaveLength(1);
  });

  it("deletes another administrator, active or disabled", async () => {
    const active = person("Active", "admin");
    const disabled = person("Disabled", "admin");
    checked(await admin.patch(`/api/admin/users/${disabled.id}`, { disabled: true }));
    checked(await remove(active));
    checked(await remove(disabled));
    expect([user(active.id), user(disabled.id)]).toEqual([undefined, undefined]);
  });
});

describe("what goes and what stays", () => {
  it("ends every way in, and removes own spaces, files and the picture", async () => {
    const credentials = { name: "Alice", email: "alice@example.com", password: "alice-password" };
    const browser = await inviteUser(app, admin, credentials);
    const alice: Person = { id: await browser.id(), name: "Alice", email: credentials.email, browser };
    const own = await browser.personalWorkspace();
    const boundary = "----nibloft";
    const upload = (url: string, type: string, data: Buffer) =>
      browser.request(
        "POST",
        url,
        Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: ${type}\r\n\r\n`),
          data,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
        { "content-type": `multipart/form-data; boundary=${boundary}` },
      );
    checked(await upload("/api/auth/me/avatar", "image/png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")));
    const picture = path.join(avatarsDir(app.config.dataDir), user(alice.id)!.avatar!);
    expect(fs.existsSync(picture)).toBe(true);
    const ownPage = await browser.createPage(own, "Diary");
    const token = checked(await browser.post("/api/tokens", { name: "Token", workspaceIds: [own], readOnly: true, expiresInDays: null })).token;
    const device = await signInDevice(anon, browser);
    const shared = checked(await admin.post("/api/workspaces", { name: "Family" })).workspace.id;
    checked(await admin.put(`/api/workspaces/${shared}/members`, { userId: alice.id, role: "editor" }));
    const sharedPage = await browser.createPage(shared, "Recipes");
    checked(await admin.post("/api/admin/invitations", { role: "member" }));

    expect(await describeDeletion(alice)).toEqual({ spaceCount: 1, blockingSpaces: [], teams: [] });
    checked(await remove(alice));

    expect(user(alice.id)).toBeUndefined();
    expect(fs.existsSync(picture)).toBe(false);
    expect([hasSpace(own), hasSpace(shared)]).toEqual([false, true]);
    expect(app.db.select().from(pages).where(eq(pages.id, ownPage)).get()).toBeUndefined();
    expect(app.db.select().from(pages).where(eq(pages.id, sharedPage)).get()).toMatchObject({ title: "Recipes", createdBy: null });
    expect(app.db.select().from(sessions).where(eq(sessions.userId, alice.id)).all()).toEqual([]);
    expect(app.db.select().from(apiTokens).where(eq(apiTokens.userId, alice.id)).all()).toEqual([]);
    expect((await browser.get("/api/auth/me")).statusCode).toBe(401);
    expect((await anon.post("/api/auth/login", credentials)).statusCode).toBe(401);
    expect((await anon.request("GET", "/api/workspaces", undefined, bearer(token))).statusCode).toBe(401);
    // The iPad app erases its copy when it reads this reason.
    expect(checked(await anon.request("GET", "/api/auth/me", undefined, bearer(device.access_token)), 401)).toMatchObject({
      error: "session_revoked",
      reason: "account_deleted",
    });
    expect(app.db.select().from(invitations).all()).toHaveLength(2);

    const [line] = deletionLines();
    expect(line).toMatchObject({
      actorId: adminId,
      actorName: ADMIN.name,
      targetType: "user",
      targetId: alice.id,
      targetLabel: "Alice <alice@example.com>",
      details: { spacesDeleted: 2 },
    });
    // What the person did before keeps their name.
    expect(app.db.select().from(auditEvents).where(eq(auditEvents.actorEmail, credentials.email)).all()).not.toEqual([]);
  });

  it("closes live editing and open event streams", { timeout: 15_000 }, async () => {
    const alice = person("Alice");
    const shared = checked(await admin.post("/api/workspaces", { name: "Family" })).workspace.id;
    checked(await admin.put(`/api/workspaces/${shared}/members`, { userId: alice.id, role: "editor" }));
    const pageId = await admin.createPage(shared, "Together");
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const cookie = alice.browser.cookie;
    class CookieWebSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { cookie } });
        this.on("error", () => {});
      }
    }
    const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${port}/collab`, WebSocketPolyfill: CookieWebSocket });
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider, name: pageId, document, token: "session" });
    const events = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie } });
    expect(events.status).toBe(200);
    // Resolves once the server has ended the stream.
    const ended = events.text();
    try {
      provider.attach();
      await new Promise<void>((resolve) => provider.on("synced", () => resolve()));
      const closed = new Promise<number>((resolve) => websocketProvider.on("disconnect", ({ event }: { event: { code: number } }) => resolve(event.code)));
      checked(await remove(alice));
      expect(await closed).toBe(4000);
      await ended;
      // Trying again with the same session doesn't get back in.
      const again = new CookieWebSocket(`ws://127.0.0.1:${port}/collab`);
      expect(await new Promise<number>((resolve) => again.on("close", resolve))).toBe(4401);
    } finally {
      provider.destroy();
      websocketProvider.destroy();
    }
  });

  it("works for disabled, staged, single sign-on and guest accounts", async () => {
    const disabled = person("Disabled");
    checked(await admin.patch(`/api/admin/users/${disabled.id}`, { disabled: true }));
    checked(
      await admin.put("/api/admin/mail", {
        provider: "smtp",
        from: "nibloft@example.test",
        smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" },
      }),
    );
    const staging = { name: "Staged", email: "staged@example.test" };
    const { account } = checked(await machine("POST", "/accounts/staged", staging, { "idempotency-key": "staged" }), 201);
    expect(user(account.id)).toMatchObject({ disabled: true, provisioningState: "staged" });
    const sso = person("Sso");
    const identity = { userId: sso.id, issuer: "https://idp.example.test", subject: "sso-subject" };
    app.db.insert(ssoIdentities).values(identity).run();
    const guest = person("Guest", "guest");
    const pageId = await admin.createPage(await admin.personalWorkspace(), "Shared");
    app.db.insert(pagePermissions).values({ pageId, userId: guest.id, role: "viewer", grantedBy: adminId }).run();

    for (const target of [disabled, { ...staging, id: account.id }, sso, guest]) {
      checked(await remove(target));
      expect(user(target.id)).toBeUndefined();
    }
    expect(app.db.select().from(pagePermissions).all()).toEqual([]);
    // The address and the single sign-on identity are free again.
    const again = checked(await machine("POST", "/accounts/staged", staging, { "idempotency-key": "staged-again" }), 201);
    expect(again.account.id).not.toBe(account.id);
    app.db
      .insert(ssoIdentities)
      .values({ ...identity, userId: adminId })
      .run();
  });

  it("leaves nothing broken behind in invitations, waiting requests, backup jobs, keys and the AI ledger", async () => {
    const owner = person("Owner");
    const alice = person("Alice");
    const joined = await team("Joined", owner, alice);
    const waitingFor = await team("Waiting", owner);
    const gone = await team("Gone", alice);
    const now = new Date();
    const later = new Date(now.getTime() + HOUR);
    const waiting = { waitingId: "waiting", waitingSince: now, waitingAccountId: alice.id };
    const invitation = { teamId: waitingFor, email: alice.email, role: "member" as const, expiresAt: later };
    app.db
      .insert(teamInvitations)
      .values([
        { ...invitation, id: "kept", ...waiting },
        { ...invitation, id: "gone", teamId: gone, email: "new@example.test" },
      ])
      .run();
    app.db
      .insert(teamMemberRequests)
      .values({ id: "request", teamId: waitingFor, accountId: alice.id, role: "member", createdAt: now, expiresAt: later })
      .run();
    const approval = { kind: "addition" as const, role: "member" as const, incarnation: "fixture", approvedAt: now, expiresAt: later, accountId: alice.id };
    app.db
      .insert(teamMemberApprovals)
      .values({ ...approval, id: "approval", teamId: gone, waitingId: "request" })
      .run();
    const keys: Record<string, string>[] = [];
    for (const scope of [
      { kind: "account", id: alice.id },
      { kind: "team", id: gone },
    ]) {
      keys.push(bearer(checked(await admin.post("/api/admin/machine-keys", { name: "Scoped", scope, actions: ["policy:read"] })).secret));
    }
    const job = {
      incarnation: "x",
      keyId: "key",
      requestHash: "x",
      destination: "main",
      generation: "x",
      operation: "capture" as const,
      state: "queued" as const,
    };
    for (const [scopeKind, scopeId] of [
      ["account", alice.id],
      ["team", gone],
    ] as const) {
      app.db
        .insert(machineBackupJobs)
        .values({ ...job, id: randomUUID(), scopeKind, scopeId, referenceHash: scopeId, createdAt: now, updatedAt: now })
        .run();
    }
    const request = {
      origin: "https://ai.example.test",
      resourceId: "page",
      callerId: alice.id,
      grantRevision: "x",
      expiresAt: later.getTime(),
      inputTokens: 1,
      outputTokens: 1,
    };
    app.db
      .insert(aiProviderRequests)
      .values({ ...request, quoteId: "quote", ownerId: gone, ownerKind: "team", status: "settled" })
      .run();
    expect((await anon.request("GET", `${M}/accounts/${alice.id}/policy`, undefined, keys[0])).statusCode).toBe(200);
    expect((await anon.request("GET", `${M}/teams/${gone}/policy`, undefined, keys[1])).statusCode).toBe(200);

    checked(await remove(alice, [{ teamId: gone, deleteTeam: true }]));

    expect(roleIn(joined, alice.id)).toBeUndefined();
    const episodes = app.db.select().from(teamMembershipEpisodes).where(eq(teamMembershipEpisodes.accountId, alice.id)).all();
    // The joined team keeps the ended membership. The deleted team's went with it.
    expect(episodes).toEqual([expect.objectContaining({ teamId: joined, removedAt: expect.any(Date) })]);
    expect(app.db.select().from(teamInvitations).all()).toEqual([
      expect.objectContaining({ id: "kept", status: "pending", waitingId: null, waitingSince: null }),
    ]);
    expect(app.db.select().from(teamMemberRequests).all()).toEqual([]);
    expect(app.db.select().from(teamMemberApprovals).all()).toEqual([]);
    // Scoped keys are dead, and the ledgers keep their lines.
    expect((await anon.request("GET", `${M}/accounts/${alice.id}/policy`, undefined, keys[0])).statusCode).toBe(401);
    expect((await anon.request("GET", `${M}/teams/${gone}/policy`, undefined, keys[1])).statusCode).toBe(401);
    expect(app.db.select().from(machineBackupJobs).all()).toHaveLength(2);
    expect(app.db.select().from(aiProviderRequests).all()).toHaveLength(1);
  });

  it("refuses while a shared space outside teams would lose its only owner, and names it", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const { id } = checked(await alice.browser.post("/api/workspaces", { name: "Book club" })).workspace;
    checked(await alice.browser.put(`/api/workspaces/${id}/members`, { userId: bob.id, role: "editor" }));
    const blockingSpaces = [{ id, name: "Book club" }];
    expect(await describeDeletion(alice)).toMatchObject({ blockingSpaces });
    expect(await refused(alice, [], "sole_owner", "Book club")).toMatchObject({ spaces: blockingSpaces });
    checked(await alice.browser.put(`/api/workspaces/${id}/members`, { userId: bob.id, role: "owner" }));
    checked(await remove(alice));
    expect(spaceRole(id, bob.id)).toBe("owner");
  });
});

describe("teams", () => {
  it("passes the role and the team's spaces to the next owner", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const carol = person("Carol");
    const id = await team("Research", alice, bob, carol);
    const solo = await teamSpace(alice, id, "Drafts");
    const co = await teamSpace(alice, id, "Library");
    checked(await alice.browser.put(`/api/workspaces/${co}/members`, { userId: carol.id, role: "owner" }));
    checked(await alice.browser.put(`/api/workspaces/${solo}/members`, { userId: bob.id, role: "viewer" }));
    const page = await alice.browser.createPage(solo, "Plan");
    const nextOwners = [bob, carol].map(({ id, name, email }) => ({ id, name, email }));
    expect((await describeDeletion(alice)).teams).toEqual([
      { id, name: "Research", needsOwner: true, spaces: [{ id: solo, name: "Drafts" }], nextOwners, keptBecause: null },
    ]);
    await refused(alice, [], "team_decision_required", "Research");
    const tag = (await machine("GET", `/teams/${id}/members`)).headers.etag;

    checked(await remove(alice, [{ teamId: id, nextOwnerId: bob.id }]));

    expect([roleIn(id, alice.id), roleIn(id, bob.id), roleIn(id, carol.id)]).toEqual([undefined, "owner", "member"]);
    expect([spaceRole(solo, bob.id), spaceRole(co, bob.id), spaceRole(co, carol.id)]).toEqual(["owner", undefined, "owner"]);
    expect((await bob.browser.get(`/api/pages/${page}`)).statusCode).toBe(200);
    expect((await machine("GET", `/teams/${id}/members`)).headers.etag).not.toBe(tag);
    expect(deletionLines()[0]!.details).toEqual({ spacesDeleted: 2, newOwners: ["Research: Bob <bob@example.test>"] });
    const passed = app.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "workspace.member_set"), eq(auditEvents.actorId, adminId)))
      .all();
    expect(passed).toEqual([expect.objectContaining({ targetId: solo, details: { member: "Bob <bob@example.test>", role: "owner" } })]);
  });

  it("takes only an active member of that team as next owner", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const disabled = person("Disabled");
    const waiting = person("Waiting");
    const outsider = person("Outsider");
    const id = await team("Research", alice, bob, disabled, waiting);
    checked(await admin.patch(`/api/admin/users/${disabled.id}`, { disabled: true }));
    app.db.update(teamMembers).set({ waitingId: "waiting", waitingSince: new Date() }).where(eq(teamMembers.userId, waiting.id)).run();
    expect((await describeDeletion(alice)).teams[0]!.nextOwners.map(({ id }) => id)).toEqual([bob.id]);
    for (const next of [disabled, waiting, outsider, alice, { id: adminId }, { id: "unknown" }]) {
      await refused(alice, [{ teamId: id, nextOwnerId: next.id }], "team_owner_unavailable", "Research");
    }
    checked(await remove(alice, [{ teamId: id, nextOwnerId: bob.id }]));
    expect(roleIn(id, bob.id)).toBe("owner");
  });

  it("deletes a team only when nobody else is in it and the request says so", async () => {
    const alice = person("Alice");
    const id = await team("Solo", alice);
    const space = await teamSpace(alice, id, "Notes");
    const page = await alice.browser.createPage(space, "Idea");
    expect((await describeDeletion(alice)).teams).toEqual([
      { id, name: "Solo", needsOwner: true, spaces: [{ id: space, name: "Notes" }], nextOwners: [], keptBecause: null },
    ]);
    await refused(alice, [], "team_decision_required", "Solo");
    await refused(alice, [{ teamId: id, nextOwnerId: alice.id }], "team_owner_unavailable", "Solo");
    checked(await remove(alice, [{ teamId: id, deleteTeam: true }]));
    expect([hasTeam(id), hasSpace(space)]).toEqual([false, false]);
    expect(app.db.select().from(pages).where(eq(pages.id, page)).get()).toBeUndefined();
    expect(deletionLines()[0]!.details).toEqual({ spacesDeleted: 3, teamsDeleted: ["Solo"] });
  });

  it("keeps a team that has other members, active or not", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const id = await team("Research", alice, bob);
    await refused(alice, [{ teamId: id, deleteTeam: true }], "team_not_deletable", "Research");
    checked(await admin.patch(`/api/admin/users/${bob.id}`, { disabled: true }));
    expect((await describeDeletion(alice)).teams).toMatchObject([{ nextOwners: [], keptBecause: "members" }]);
    await refused(alice, [{ teamId: id, deleteTeam: true }], "team_not_deletable", "Research");
    await refused(alice, [{ teamId: id, nextOwnerId: bob.id }], "team_not_deletable", "Research");
    checked(await admin.patch(`/api/admin/users/${bob.id}`, { disabled: false }));
    checked(await remove(alice, [{ teamId: id, nextOwnerId: bob.id }]));
  });

  it("keeps a team whose spaces someone outside it can open", async () => {
    const alice = person("Alice");
    const guest = person("Guest", "guest");
    const id = await team("Solo", alice);
    const space = await teamSpace(alice, id, "Notes");
    const pageId = await alice.browser.createPage(space, "Shown");
    app.db.insert(pagePermissions).values({ pageId, userId: guest.id, role: "viewer", grantedBy: alice.id }).run();
    expect((await describeDeletion(alice)).teams).toMatchObject([{ nextOwners: [], keptBecause: "shared" }]);
    await refused(alice, [{ teamId: id, deleteTeam: true }], "team_not_deletable", "Solo");
    app.db.delete(pagePermissions).run();
    checked(await remove(alice, [{ teamId: id, deleteTeam: true }]));
    expect(hasTeam(id)).toBe(false);
  });

  it("undoes the first team when a later one refuses", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const first = await team("A first", alice, bob);
    const firstSpace = await teamSpace(alice, first, "Drafts");
    const second = await team("B second", alice);
    const secondSpace = await teamSpace(alice, second, "Notes");
    const third = await team("C third", alice, bob);
    const decided = [
      { teamId: first, nextOwnerId: bob.id },
      { teamId: second, deleteTeam: true },
    ];
    // The first two are carried out before the third one refuses.
    await refused(alice, decided, "team_decision_required", "C third");
    await refused(alice, [...decided, { teamId: third, nextOwnerId: adminId }], "team_owner_unavailable", "C third");
    const all = [...decided, { teamId: third, nextOwnerId: bob.id }];
    await refused(alice, [...all, { teamId: "other", deleteTeam: true }], "deletion_changed");
    expect([roleIn(first, alice.id), roleIn(first, bob.id), spaceRole(firstSpace, alice.id)]).toEqual(["owner", "member", "owner"]);
    expect([hasTeam(second), hasSpace(secondSpace), user(alice.id)?.disabled]).toEqual([true, true, false]);
    expect((await alice.browser.get("/api/auth/me")).statusCode).toBe(200);
    expect(deletionLines()).toEqual([]);

    checked(await remove(alice, all));
    expect([roleIn(first, bob.id), hasTeam(second), roleIn(third, bob.id)]).toEqual(["owner", false, "owner"]);
  });

  it("asks nothing about a team with another active owner, unless a space of it would lose its only one", async () => {
    const alice = person("Alice");
    const bob = person("Bob");
    const id = await team("Research", bob, alice);
    app.db.update(teamMembers).set({ role: "admin" }).where(eq(teamMembers.userId, alice.id)).run();
    const space = await teamSpace(alice, id, "Drafts");
    expect((await describeDeletion(alice)).teams).toMatchObject([{ id, needsOwner: false, spaces: [{ id: space }], nextOwners: [{ id: bob.id }] }]);
    await refused(alice, [], "team_decision_required", "Research");
    checked(await remove(alice, [{ teamId: id, nextOwnerId: bob.id }]));
    expect([roleIn(id, bob.id), spaceRole(space, bob.id)]).toEqual(["owner", "owner"]);
    expect(deletionLines()[0]!.details).toEqual({ spacesDeleted: 2 });

    const carol = person("Carol");
    const plain = await team("Plain", bob, carol);
    expect((await describeDeletion(carol)).teams).toEqual([]);
    checked(await remove(carol));
    expect(roleIn(plain, bob.id)).toBe("owner");
  });

  it("refuses people who delete themselves while a team has no other active owner", async () => {
    const credentials = { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" };
    const browser = await inviteUser(app, admin, credentials);
    const alice: Person = { id: await browser.id(), name: "Alice", email: credentials.email, browser };
    const bob = person("Bob");
    const id = await team("Research", alice, bob);
    const inBrowser = () => browser.request("DELETE", "/api/auth/me", { password: credentials.password });
    const refusal = checked(await inBrowser(), 409, "sole_owner");
    expect(refusal.message).toMatch(/Research.*administrator/);
    // A disabled owner isn't one the team can rely on.
    app.db.update(teamMembers).set({ role: "owner" }).where(eq(teamMembers.userId, bob.id)).run();
    app.db.update(users).set({ disabled: true }).where(eq(users.id, bob.id)).run();
    checked(await inBrowser(), 409, "sole_owner");
    app.db.update(users).set({ disabled: false }).where(eq(users.id, bob.id)).run();
    checked(await inBrowser());
    expect([user(alice.id), roleIn(id, bob.id)]).toEqual([undefined, "owner"]);
  });

  it("never leaves a team without an owner, whatever is deleted in whatever order", async () => {
    const people = ["Ann", "Ben", "Cem", "Dan"].map((name) => person(name));
    const [ann, ben, cem, dan] = people as [Person, Person, Person, Person];
    await team("One", ann, ben, cem);
    await team("Two", ben, cem);
    await team("Three", cem);
    await team("Four", dan, ann);
    const orders = [ann, cem, ben, dan];
    for (const target of orders) {
      const info = await describeDeletion(target);
      if (info.teams.length) await refused(target, [], "team_decision_required");
      const decisions = info.teams.map(({ id, nextOwners: [next] }) => (next ? { teamId: id, nextOwnerId: next.id } : { teamId: id, deleteTeam: true }));
      checked(await remove(target, decisions));
      expect(ownerless()).toEqual([]);
    }
    expect(app.db.select().from(teams).all()).toEqual([]);
  });
});
