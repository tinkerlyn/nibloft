import path from "node:path";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import {
  accountMailboxes,
  auditEvents,
  emailChanges,
  machineAudit,
  teamDraftRecoveryScopes,
  teamInvitations,
  teamMembers,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const root = "/api/machine/v1/teams";
const browser = "/api/auth/team-invitations";
const mobile = "/api/mobile/v1/account/team-invitations";
const member = `${root}/team/members/recipient`;
const invites = `${root}/team/invitations`;
const roster = `${root}/team/members?view=reconciliation`;
const header = (etag: string) => ({ "if-match": etag });
const etagOf = (response: LightMyRequestResponse) => String(response.headers.etag);
const acceptBody = (invitationId: string) => ({ invitationId, consent: true });

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let recipient: Client;
let dbPath: string;
let tempDir: string;

beforeEach(async () => {
  tempDir = makeTestTempDir("nibloft-team-invitations-");
  dbPath = path.join(tempDir, "team.sqlite");
  const config = loadConfig({
    APP_SECRET: "fixture-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: tempDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  app = await buildApp({ db: openDb(dbPath), config });
  admin = await setupAdmin(app);
  anon = new Client(app);
  app.db
    .insert(users)
    .values(
      ["recipient", "other", "guest"].map((id): typeof users.$inferInsert => ({
        id,
        name: id,
        email: `${id}@example.test`,
        passwordHash: "fixture",
        emailVerified: true,
        role: id === "guest" ? "guest" : "member",
      })),
    )
    .run();
  app.db
    .insert(teams)
    .values([
      { id: "team", name: "Team" },
      { id: "independent", name: "Independent" },
    ])
    .run();
  recipient = signedIn("recipient");
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(tempDir);
});

function signedIn(userId: string) {
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return client;
}

async function machine(teamId?: string) {
  const issued = await admin.post("/api/admin/machine-keys", {
    name: "Team fixture",
    scope: teamId ? { kind: "team", id: teamId } : { kind: "instance" },
    actions: ["members:read", "members:write"],
  });
  expect(issued.statusCode, issued.body).toBe(200);
  const authorization = bearer(issued.json().secret);
  return (method: string, url: string, body?: unknown, headers?: Record<string, string>) => anon.request(method, url, body, { ...authorization, ...headers });
}

function expectStatus(response: LightMyRequestResponse, status: number, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  if (error) expect(response.json()).toEqual({ error, message: expect.any(String) });
  return status === 204 ? undefined : response.json();
}

async function verifyRecipient(email = "recipient@example.test") {
  const token = "mailbox-confirmation-fixture-0123456789";
  app.db
    .insert(emailChanges)
    .values({ userId: "recipient", email, expiresAt: new Date(Date.now() + 60_000), tokenHash: hashToken(token) })
    .run();
  expectStatus(await recipient.post("/api/auth/confirm-email", { token }), 200);
}

it("shares a scoped team tag across reads and guards each write while preserving replays and legacy calls", async () => {
  const a = await machine("team");
  const b = await machine();
  const initial = etagOf(await a("GET", roster));
  expect(initial).toMatch(/^"team-[a-f0-9]{32}"$/);
  expect(etagOf(await a("GET", invites))).toBe(initial);
  expect(etagOf(await a("GET", `${root}/team/members`))).toBe(initial);
  const inviteBody = { email: "recipient@example.test", role: "member" };
  const first = await a("POST", invites, inviteBody, { ...header(initial), "idempotency-key": "initial" });
  const offer = expectStatus(first, 201);
  const current = etagOf(first);
  expect(current).not.toBe(initial);
  const revoke = `${invites}/${offer.id}`;

  for (const [method, url, body] of [
    ["PUT", member, { role: "member" }],
    ["POST", invites, inviteBody],
    ["DELETE", member],
    ["DELETE", revoke],
  ] as const) {
    expectStatus(await b(method, url, body, header(initial)), 412, "team_revision_conflict");
    expectStatus(await b(method, url, body, header(`W/${current}`)), 400, "invalid_if_match");
  }
  const add = await b("PUT", member, { role: "member" }, header(current));
  expectStatus(add, 201);
  const promote = await a("PUT", member, { role: "admin" }, header(etagOf(add)));
  expectStatus(promote, 200);
  expect(etagOf(promote)).not.toBe(etagOf(add));
  expectStatus(await b("PUT", member, { role: "member" }, header(etagOf(add))), 412, "team_revision_conflict");

  const replay = await a("POST", invites, inviteBody, { ...header(initial), "idempotency-key": "initial" });
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(etagOf(replay)).toBe(current);
  expect(replay.body).toBe(first.body);
  const revoked = await b("DELETE", revoke, undefined, header(etagOf(promote)));
  expectStatus(revoked, 204);
  expect(etagOf(revoked)).not.toBe(etagOf(promote));
  expect(etagOf(await a("GET", invites))).toBe(etagOf(revoked));
  const removeHeaders = { ...header(etagOf(revoked)), "idempotency-key": "remove-episode" };
  const removed = await b("DELETE", member, undefined, removeHeaders);
  expectStatus(removed, 204);
  expect(etagOf(removed)).not.toBe(etagOf(revoked));

  const foreign = etagOf(await b("GET", `${root}/independent/invitations`));
  expectStatus(await b("POST", invites, inviteBody, header(foreign)), 412, "team_revision_conflict");
  const missing = await a("POST", `${root}/missing/invitations`, inviteBody, header("*"));
  expectStatus(missing, 404, "not_found");
  expect((await a("POST", `${root}/independent/invitations`, inviteBody, header("*"))).body).toBe(missing.body);
  const newInvite = expectStatus(await b("POST", `${root}/independent/invitations`, inviteBody), 201);
  const wrong = await a("DELETE", `${invites}/${newInvite.id}`, undefined, header(etagOf(removed)));
  expectStatus(wrong, 404, "not_found");
  expect((await a("DELETE", `${invites}/missing`, undefined, header(etagOf(removed)))).body).toBe(wrong.body);
  const rejoined = await a("PUT", member, { role: "member" });
  expectStatus(rejoined, 201);
  const removeReplay = await b("DELETE", member, undefined, removeHeaders);
  expectStatus(removeReplay, 204);
  expect(removeReplay.headers["idempotent-replayed"]).toBe("true");
  expect(etagOf(removeReplay)).toBe(etagOf(removed));
  expect(etagOf(await a("GET", roster))).toBe(etagOf(rejoined));
});

it("records distinct episodes at identical join times and detects independent account and roster writes", async () => {
  const request = await machine();
  const external = new Database(dbPath);
  external.pragma("foreign_keys = ON");
  try {
    const sql = "INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team', 'recipient', 'member', 1000)";
    external.exec(sql);
    const first = await request("GET", roster);
    const joined = first.json().members[0];
    expect(joined).toEqual({ accountId: "recipient", episodeId: expect.any(String), status: "active", role: "member", joinedAt: "1970-01-01T00:00:01.000Z" });
    const legacy = await request("GET", `${root}/team/members`);
    expect(legacy.json().members[0]).toEqual({
      accountId: "recipient",
      name: "recipient",
      email: "recipient@example.test",
      disabled: false,
      role: "member",
      joinedAt: joined.joinedAt,
    });

    external.exec("UPDATE users SET disabled = 1 WHERE id = 'recipient'");
    const disabled = await request("GET", roster);
    expect(disabled.json().members[0]).toEqual({ ...joined, status: "disabled" });
    expectStatus(await request("DELETE", member, undefined, header(etagOf(first))), 412, "team_revision_conflict");
    external.exec("UPDATE users SET disabled = 0, role = 'guest' WHERE id = 'recipient'");
    const guest = await request("GET", roster);
    expect(guest.json().members[0]).toEqual({ ...joined, status: "guest" });
    expect(etagOf(guest)).not.toBe(etagOf(disabled));
    external.exec("UPDATE users SET role = 'member' WHERE id = 'recipient'");
    const activeAgain = await request("GET", roster);
    expect(etagOf(activeAgain)).not.toBe(etagOf(first));
    external.exec("DELETE FROM team_members WHERE team_id = 'team' AND user_id = 'recipient'");
    external.exec(sql);
    const rejoined = await request("GET", roster);
    expect(rejoined.json()).toEqual({
      members: [{ ...joined, episodeId: expect.not.stringMatching(joined.episodeId) }],
      removals: [{ accountId: "recipient", episodeId: joined.episodeId, joinedAt: joined.joinedAt, removedAt: expect.any(String) }],
    });
    expectStatus(await request("DELETE", member, undefined, header(etagOf(activeAgain))), 412, "team_revision_conflict");
  } finally {
    external.close();
  }
});

it("requires independent current mailbox proof and consent, then consumes exactly once across browser and device", async () => {
  const request = await machine("team");
  const initial = await request("POST", invites, { email: "recipient@example.test" });
  const { id } = expectStatus(initial, 201);
  expectStatus(await anon.get(browser), 401, "unauthorized");
  expectStatus(await signedIn("guest").get(browser), 404, "not_found");
  expectStatus(await recipient.get(browser), 200);
  expect((await recipient.get(browser)).json()).toEqual({ mailboxVerified: false, invitations: [] });
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id)), 404, "not_found");
  await verifyRecipient();
  const list = await recipient.get(browser);
  expect(list.headers["cache-control"]).toBe("private, no-store");
  expect(list.json()).toEqual({
    mailboxVerified: true,
    invitations: [{ id, teamId: "team", teamName: "Team", role: "member", expiresAt: expect.any(String), etag: expect.any(String) }],
  });
  const tag = list.json().invitations[0].etag;
  expectStatus(await recipient.post(`${browser}/accept`, { invitationId: id, consent: false }, header(tag)), 400, "invalid_input");
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id)), 428, "precondition_required");
  const wrong = await signedIn("other").post(`${browser}/accept`, acceptBody(id), header(tag));
  expectStatus(wrong, 404, "not_found");
  expect((await recipient.post(`${browser}/accept`, acceptBody("missing"), header(tag))).body).toBe(wrong.body);
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id), { ...header(tag), origin: "https://wrong.example.test" }), 403, "bad_origin");

  const roleChange = await request("POST", invites, { email: "recipient@example.test", role: "admin" }, header(etagOf(initial)));
  expectStatus(roleChange, 200);
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id), header(tag)), 412, "invitation_revision_conflict");
  const roleBack = await request("POST", invites, { email: "recipient@example.test", role: "member" }, header(etagOf(roleChange)));
  expectStatus(roleBack, 200);
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id), header(tag)), 412, "invitation_revision_conflict");
  const device = bearer((await signInDevice(anon, recipient)).access_token);
  expectStatus(await recipient.get(mobile), 401, "unauthorized");
  expectStatus(await anon.request("GET", browser, undefined, device), 403, "mobile_route_not_allowed");
  const deviceInbox = await anon.request("GET", mobile, undefined, device);
  const current = deviceInbox.json().invitations[0].etag;
  expect(current).not.toBe(tag);
  expect(deviceInbox.json()).toEqual((await recipient.get(browser)).json());

  app.db.insert(workspaces).values({ id: "space", name: "Team workspace", kind: "shared" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: "team" }).run();
  app.db
    .insert(teamDraftRecoveryScopes)
    .values({
      id: "old-scope",
      teamId: "team",
      workspaceId: "space",
      userId: "recipient",
      instanceId: "fixture",
      incarnation: "fixture",
      revocationGeneration: "old",
    })
    .run();
  const attempts = await Promise.all([
    recipient.post(`${browser}/accept`, acceptBody(id), header(current)),
    anon.post(`${mobile}/accept`, acceptBody(id), { ...device, ...header(current) }),
  ]);
  expect(attempts.map(({ statusCode }) => statusCode).sort()).toEqual([201, 404]);
  const won = attempts.find(({ statusCode }) => statusCode === 201)!;
  const membership = won.json().membership;
  expect(membership).toEqual({ teamId: "team", episodeId: expect.any(String), role: "member", joinedAt: expect.any(String) });
  expect(attempts.find(({ statusCode }) => statusCode === 404)!.body).toBe(wrong.body);
  expect((await recipient.get(browser)).json().invitations).toEqual([]);
  expect((await request("GET", roster)).json().members[0]).toEqual({
    accountId: "recipient",
    role: membership.role,
    episodeId: membership.episodeId,
    joinedAt: membership.joinedAt,
    status: "active",
  });
  expect(etagOf(await request("GET", invites))).not.toBe(etagOf(roleBack));
  expect(
    app.db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, "space"), eq(workspaceMembers.userId, "recipient")))
      .get(),
  ).toBeUndefined();
  expect(app.db.select().from(teamDraftRecoveryScopes).get()).toBeUndefined();
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "team_invitation.accepted")).all()).toHaveLength(1);
});

it("reconciles expiry, revocation and address changes without reactivating a previous invitation", async () => {
  const request = await machine("team");
  await verifyRecipient();
  const body = { email: "recipient@example.test" };
  const issued = await request("POST", invites, body);
  const { id, expiresAt } = expectStatus(issued, 201);
  const offer = (await recipient.get(browser)).json().invitations[0];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(expiresAt));
  try {
    expectStatus(await request("POST", invites, body, header(etagOf(issued))), 412, "team_revision_conflict");
    expectStatus(await recipient.post(`${browser}/accept`, acceptBody(id), header(offer.etag)), 404, "not_found");
    const pending = await request("GET", invites);
    expect(pending.json()).toEqual({ invitations: [] });
    expect(etagOf(pending)).toBe(etagOf(await request("GET", roster)));
    expectStatus(await request("DELETE", `${invites}/${id}`, undefined, header(etagOf(pending))), 404, "not_found");
  } finally {
    vi.useRealTimers();
  }
  expect(app.db.select().from(teamInvitations).where(eq(teamInvitations.id, id)).get()?.status).toBe("expired");
  const next = await request("POST", invites, body);
  const reissued = expectStatus(next, 201);
  expect(reissued.id).not.toBe(id);
  const current = (await recipient.get(browser)).json().invitations[0].etag;

  expectStatus(await admin.patch("/api/admin/users/recipient", { email: "new@example.test" }), 200);
  expectStatus(await admin.patch("/api/admin/users/recipient", { email: body.email }), 200);
  expect((await recipient.get(browser)).json()).toEqual({ mailboxVerified: false, invitations: [] });
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(reissued.id), header(current)), 404, "not_found");
  await verifyRecipient();
  expectStatus(await request("DELETE", `${invites}/${reissued.id}`, undefined, header(etagOf(next))), 204);
  expectStatus(await recipient.post(`${browser}/accept`, acceptBody(reissued.id), header(current)), 404, "not_found");
  expect(app.db.select().from(teamMembers).get()).toBeUndefined();
});

describe("the open invitation of someone who joins another way", () => {
  const offers = () => app.db.select().from(teamInvitations).orderBy(teamInvitations.teamId, teamInvitations.createdAt).all();
  const closed = () => app.db.select().from(auditEvents).where(eq(auditEvents.action, "team_invitation.closed")).all();
  const otherInvites = `${root}/independent/invitations`;

  it("ends when they are added, in that team only, and gives them nothing it offered", async () => {
    const request = await machine();
    await verifyRecipient();
    // An older client may have kept the address the way it was typed.
    const offer = expectStatus(await request("POST", invites, { email: "Recipient@Example.TEST", role: "admin" }), 201);
    app.db.update(teamInvitations).set({ email: "Recipient@Example.TEST" }).run();
    const elsewhere = expectStatus(await request("POST", otherInvites, { email: "recipient@example.test" }), 201);
    const colleague = expectStatus(await request("POST", invites, { email: "other@example.test" }), 201);
    const before = etagOf(await request("GET", invites));
    const mine = (await recipient.get(browser)).json().invitations;
    expect(mine).toHaveLength(2);

    const added = await request("PUT", member, { role: "member" });
    expectStatus(added, 201);
    const pending = await request("GET", invites);
    expect(pending.json().invitations.map(({ id }: { id: string }) => id)).toEqual([colleague.id]);
    const members = await request("GET", roster);
    // The role they were added with, not the one offered.
    expect(members.json().members).toEqual([expect.objectContaining({ accountId: "recipient", role: "member", status: "active" })]);
    expect(etagOf(added)).not.toBe(before);
    for (const read of [pending, members]) expect(etagOf(read)).toBe(etagOf(added));
    expect((await recipient.get(browser)).json().invitations.map(({ id }: { id: string }) => id)).toEqual([elsewhere.id]);
    const { etag } = mine.find(({ id }: { id: string }) => id === offer.id);
    expectStatus(await recipient.post(`${browser}/accept`, acceptBody(offer.id), header(etag)), 404, "not_found");
    expectStatus(await request("DELETE", `${invites}/${offer.id}`), 404, "not_found");

    expect(offers().map(({ id, status }) => [id, status])).toEqual(
      expect.arrayContaining([
        [offer.id, "revoked"],
        [elsewhere.id, "pending"],
        [colleague.id, "pending"],
      ]),
    );
    expect(closed()).toEqual([
      expect.objectContaining({
        targetId: offer.id,
        details: expect.objectContaining({ teamId: "team", role: "admin", reason: "joined", userId: "recipient", memberRole: "member" }),
      }),
    ]);
    const record = app.db.select().from(machineAudit).where(eq(machineAudit.event, "member.added")).get();
    expect(record?.details).toMatchObject({ role: "member", closedInvitationId: offer.id, offeredRole: "admin" });
  });

  it("can't be used after they left, unlike a new one", async () => {
    const request = await machine("team");
    await verifyRecipient();
    const body = { email: "recipient@example.test" };
    const old = expectStatus(await request("POST", invites, body), 201);
    expectStatus(await request("PUT", member, { role: "member" }), 201);
    // Whoever removes the row without the API doesn't leave a way back either.
    app.db.delete(teamMembers).where(eq(teamMembers.userId, "recipient")).run();
    expect((await recipient.get(browser)).json().invitations).toEqual([]);

    const next = expectStatus(await request("POST", invites, body), 201);
    expect(next.id).not.toBe(old.id);
    const [offer] = (await recipient.get(browser)).json().invitations;
    expect(offer.id).toBe(next.id);
    expectStatus(await recipient.post(`${browser}/accept`, acceptBody(next.id), header(offer.etag)), 201);
    // Accepting isn't joining another way.
    expect(offers().map(({ id, status }) => [id, status])).toEqual([
      [old.id, "revoked"],
      [next.id, "accepted"],
    ]);
    expect(closed()).toHaveLength(1);
  });

  it("stays open while nothing proves that the address is theirs, and ends when they prove it", async () => {
    const request = await machine();
    // The public flag says verified, as an administrator or a directory can set it.
    const offer = expectStatus(await request("POST", invites, { email: "recipient@example.test", role: "admin" }), 201);
    expectStatus(await request("PUT", member, { role: "member" }), 201);
    const open = await request("GET", invites);
    expect(open.json().invitations).toEqual([expect.objectContaining({ id: offer.id })]);
    expect(closed()).toEqual([]);
    expectStatus(await request("POST", invites, { email: "recipient@example.test", role: "admin" }), 200);

    await verifyRecipient();
    const pending = await request("GET", invites);
    expect(pending.json().invitations).toEqual([]);
    expect(etagOf(pending)).not.toBe(etagOf(open));
    expect(etagOf(await request("GET", roster))).toBe(etagOf(pending));
    expect(closed().map(({ targetId, details }) => [targetId, details])).toEqual([
      [offer.id, expect.objectContaining({ role: "admin", userId: "recipient", memberRole: "member" })],
    ]);
  });

  it("belongs to the address: a member who moves to it ends it, and one who had it before doesn't", async () => {
    const request = await machine("team");
    await verifyRecipient();
    expectStatus(await request("PUT", member, { role: "member" }), 201);
    const offer = expectStatus(await request("POST", invites, { email: "new@example.test" }), 201);
    // An administrator can change the address, which proves nothing about the mailbox.
    expectStatus(await admin.patch("/api/admin/users/recipient", { email: "new@example.test" }), 200);
    expect((await request("GET", invites)).json().invitations).toHaveLength(1);
    await verifyRecipient("new@example.test");
    expect((await request("GET", invites)).json().invitations).toEqual([]);
    expect(offers().find(({ id }) => id === offer.id)?.status).toBe("revoked");

    // Their old address is somebody else's now, for all the team knows.
    const old = expectStatus(await request("POST", invites, { email: "recipient@example.test" }), 201);
    expectStatus(await request("PUT", member, { role: "admin" }), 200);
    expect((await request("GET", invites)).json().invitations).toEqual([expect.objectContaining({ id: old.id })]);
  });

  it("isn't made for a member who is known to have the address, also while their account is disabled", async () => {
    const request = await machine();
    await verifyRecipient();
    expectStatus(await request("PUT", member, { role: "member" }), 201);
    const before = etagOf(await request("GET", invites));
    const body = { email: "RECIPIENT@example.test", role: "admin" };
    expectStatus(await request("POST", invites, body), 409, "already_member");
    app.db.update(users).set({ disabled: true }).where(eq(users.id, "recipient")).run();
    expectStatus(await request("POST", invites, body), 409, "already_member");
    app.db.update(users).set({ disabled: false }).where(eq(users.id, "recipient")).run();
    expect(offers()).toEqual([]);
    expectStatus(await request("POST", otherInvites, body), 201);
    expect(before).toMatch(/^"team-/);
  });

  it("ends for writes that don't go through a route", async () => {
    const request = await machine();
    await verifyRecipient();
    for (const url of [invites, otherInvites]) expectStatus(await request("POST", url, { email: "recipient@example.test" }), 201);
    app.db.insert(teamMembers).values({ teamId: "team", userId: "recipient", role: "member" }).run();
    expect(offers().map(({ teamId, status }) => [teamId, status])).toEqual([
      ["independent", "pending"],
      ["team", "revoked"],
    ]);
    // Someone else's proof says nothing about this address.
    expectStatus(await request("POST", invites, { email: "other@example.test" }), 201);
    app.db.insert(teamMembers).values({ teamId: "team", userId: "other", role: "member" }).run();
    app.db.insert(accountMailboxes).values({ userId: "other", email: "somebody-else@example.test" }).run();
    expect((await request("GET", invites)).json().invitations).toHaveLength(1);
    app.db.update(accountMailboxes).set({ email: "other@example.test" }).where(eq(accountMailboxes.userId, "other")).run();
    expect((await request("GET", invites)).json().invitations).toEqual([]);
  });
});
