import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LOCALES, mobileCatalogSnapshotSchema, tIn } from "@nibloft/shared";
import { and, eq, like, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import {
  auditEvents,
  emailChanges,
  groupMembers,
  groups,
  machineAudit,
  machineIdempotency,
  machineKeys,
  pagePermissions,
  pages,
  teamApprovalReceipts,
  teamInvitations,
  teamMemberRequests,
  teamMembers,
  teams,
  users,
  workspaceGroupMembers,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { purgeMachineData } from "../src/machine/audit.js";
import { getPageRole, getWorkspaceRole } from "../src/permissions.js";
import { insertUser } from "../src/users.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const M = "/api/machine/v1";
const browserInbox = "/api/auth/team-invitations";
const deviceInbox = "/api/mobile/v1/account/team-invitations";
const DAY = 86_400_000;
const opaque = expect.stringMatching(/^[0-9a-f-]{32,36}$/);
const memberUrl = (id: string, teamId = "team") => `${M}/teams/${teamId}/members/${id}`;
const capacityUrl = (teamId = "team") => `${M}/teams/${teamId}/member-capacity`;
const policyUrl = (teamId = "team") => `${M}/teams/${teamId}/policy`;
const invitesUrl = (teamId = "team") => `${M}/teams/${teamId}/invitations`;
const approvalsUrl = `${M}/teams/team/member-approvals`;
const evidenceUrl = `${approvalsUrl}/evidence`;

type Entry = { kind: string; id: string; accountId?: string; invitationId?: string; role: string; since: string; expiresAt: string | null };
type Approval = Record<"id" | "waitingId" | "kind" | "role" | "approvedAt" | "expiresAt", string> & {
  accountId?: string;
  invitationId?: string;
  activatedAt: string | null;
  episodeId: string | null;
};
type Capacity = { limit: number | null; active: number; available: number | null; waiting: Entry[] };

let app: FastifyInstance;
let admin: Client;
let tempDir: string;
let auth: Record<string, string>;

async function openApp() {
  const config = loadConfig({
    APP_SECRET: "fixture-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: tempDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const db = openDb(path.join(tempDir, "team.sqlite"));
  // These tests make hundreds of small commits. Waiting for the disk after each only matters if the computer loses power.
  db.$client.pragma("synchronous = OFF");
  return buildApp({ db, config, mailSender: async () => {} });
}

async function closeApp() {
  await app.close();
  app.db.$client.close();
}

beforeEach(async () => {
  tempDir = makeTestTempDir("nibloft-member-limit-");
  app = await openApp();
  admin = await setupAdmin(app);
  auth = await key({ kind: "instance" });
  for (const id of ["team", "other"]) app.db.insert(teams).values({ id, name: id }).run();
});

afterEach(async () => {
  vi.useRealTimers();
  await closeApp();
  removeTestTempDirSync(tempDir);
});

async function key(
  scope: { kind: "instance" } | { kind: "team"; id: string },
  actions = ["members:read", "members:write", "policy:read", "policy:write", ...(scope.kind === "instance" ? ["accounts:write"] : [])],
) {
  const issued = await admin.post("/api/admin/machine-keys", { name: "Fixture", scope, actions });
  expect(issued.statusCode, issued.body).toBe(200);
  return bearer(issued.json().secret);
}

const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Client(app).request(method, url, body, { ...auth, ...headers });
const put = (id: string, role = "member", headers?: Record<string, string>, teamId?: string) => call("PUT", memberUrl(id, teamId), { role }, headers);
const keyed = (value: string) => ({ "idempotency-key": value });
const etagOf = (response: LightMyRequestResponse) => String(response.headers.etag);

function check(response: LightMyRequestResponse, status: number, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  if (error) expect(response.json()).toMatchObject({ error, message: expect.any(String) });
  return response.body ? response.json() : undefined;
}

async function capacity(teamId?: string): Promise<Capacity & { etag: string }> {
  const response = await call("GET", capacityUrl(teamId));
  return { ...check(response, 200), etag: etagOf(response) };
}

async function setPolicy(patch: object, teamId = "team") {
  const policy = await call("GET", policyUrl(teamId));
  check(policy, 200);
  check(await call("PATCH", policyUrl(teamId), patch, { "if-match": etagOf(policy) }), 200);
}
const setLimit = (activeMembers: number | null, teamId?: string) => setPolicy({ limits: { activeMembers } }, teamId);
const askForApproval = (memberApproval: boolean | null = true) => setPolicy({ features: { memberApproval } });

/** Approves a waiting request the way a console does: with the snapshot it has just read. */
async function activate(entry: Pick<Entry, "id"> & { accountId?: string }, extra: { etag?: string; key?: string; teamId?: string } = {}) {
  const etag = extra.etag ?? (await capacity(extra.teamId)).etag;
  const headers = { "if-match": etag, ...keyed(extra.key ?? `activate-${entry.id}`) };
  return call("POST", `${memberUrl(entry.accountId!, extra.teamId)}/activate`, { waitingId: entry.id }, headers);
}

async function openApprovals(): Promise<{ required: boolean; approvals: Approval[]; etag: string }> {
  const response = await call("GET", approvalsUrl);
  return { ...check(response, 200), etag: etagOf(response) };
}

/** Approves a waiting request with the team's own key, which can't add members. */
async function approve(entry: Entry, extra: object = {}, headers: Record<string, string> = {}) {
  const approver = await key({ kind: "team", id: "team" }, ["policy:write"]);
  const body = { ...approvalOf(entry), ...extra };
  return call("POST", approvalsUrl, body, { ...approver, "if-match": (await capacity()).etag, ...keyed(randomUUID()), ...headers });
}

const approvalOf = ({ id: waitingId, role, accountId, invitationId }: Entry) => ({ waitingId, role, ...(invitationId ? { invitationId } : { accountId }) });

const readApproval = async (id: string): Promise<Approval> => check(await call("GET", `${approvalsUrl}/${id}`), 200).approval;

function person(id: string, values: Partial<typeof users.$inferInsert> = {}) {
  const email = `${id}@example.test`;
  const { id: made } = app.db.transaction((tx) =>
    insertUser(tx, { name: `Name of ${id}`, email, emailVerified: true, role: values.role ?? "member", locale: "en", passwordHash: "fixture" }),
  );
  if (values.disabled) app.db.update(users).set({ disabled: true }).where(eq(users.id, made)).run();
  return made;
}

function signedIn(userId: string) {
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return client;
}

async function verifyMailbox(client: Client, id: string, name: string) {
  const token = `mailbox-confirmation-fixture-${name}-0123456789`;
  app.db
    .insert(emailChanges)
    .values({ userId: id, email: `${name}@example.test`, expiresAt: new Date(Date.now() + 60_000), tokenHash: hashToken(token) })
    .run();
  check(await client.post("/api/auth/confirm-email", { token }), 200);
}

const isMember = (id: string, teamId = "team") =>
  !!app.db
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, id)))
    .get();
const machineEvents = (event: string) => app.db.select().from(machineAudit).where(eq(machineAudit.event, event)).all();

/** Goes back to a copy of the database made before `meanwhile`, as a restore does: with another sync incarnation. */
async function restoreAfter(meanwhile: () => Promise<void>) {
  const file = path.join(tempDir, "team.sqlite");
  const copy = path.join(tempDir, "copy.sqlite");
  await app.db.$client.backup(copy);
  await meanwhile();
  await closeApp();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  fs.renameSync(copy, file);
  vi.stubEnv("NIBLOFT_ROTATE_SYNC_INCARNATION", "1");
  try {
    app = await openApp();
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("the limit", () => {
  it("is absent by default, belongs to the team's policy only, and removes nobody when lowered", async () => {
    const people = ["a", "b", "c"].map((name) => person(name));
    for (const id of people) check(await put(id), 201);
    expect(await capacity()).toEqual({
      limit: null,
      active: 3,
      available: null,
      waiting: [],
      etag: expect.stringMatching(/^"team-[a-f0-9]{32}"$/),
    });

    const before = await capacity();
    await setLimit(1);
    const lowered = await capacity();
    expect(lowered).toMatchObject({ limit: 1, active: 3, available: 0, waiting: [] });
    expect(lowered.etag).not.toBe(before.etag);
    // Existing members stay, and their roles can still change.
    check(await put(people[0]!, "admin"), 200);
    expect(check(await call("GET", `${M}/teams/team/members`), 200).members).toHaveLength(3);
    expect(check(await call("GET", `${M}/teams/team/policy/effective`), 200).limits).toEqual({ activeMembers: 1 });
    // A policy change that leaves the limit alone advances the policy's own revision and nothing in the capacity or its ETag.
    const unrelated = await capacity();
    expect(check(await call("PATCH", policyUrl(), { limits: { historyDays: 30 } }, { "if-match": '"1"' }), 200)).toMatchObject({ revision: 2 });
    expect(await capacity()).toEqual(unrelated);

    for (const resource of ["instance", `accounts/${people[0]}`]) {
      for (const activeMembers of [5, null]) {
        check(await call("PATCH", `${M}/${resource}/policy`, { limits: { activeMembers } }, { "if-match": '"0"' }), 400, "invalid_input");
      }
    }
    for (const activeMembers of [-1, 1.5, "3"]) {
      check(await call("PATCH", `${M}/teams/team/policy`, { limits: { activeMembers } }, { "if-match": '"2"' }), 400, "invalid_input");
    }
    await setLimit(null);
    expect(await capacity()).toMatchObject({ limit: null, available: null });
    check(await put(person("d")), 201);
  });

  it("counts enabled accounts only and is read with the team's own key", async () => {
    const [a, b] = [person("a"), person("b")];
    check(await put(a), 201);
    check(await put(b), 201);
    await setLimit(2);
    check(await call("POST", `${M}/accounts/${b}/disable`), 200);
    expect(await capacity()).toMatchObject({ active: 1, available: 1 });
    await setLimit(0);
    expect(await capacity()).toMatchObject({ limit: 0, active: 1, available: 0 });

    auth = await key({ kind: "team", id: "other" });
    check(await call("GET", capacityUrl()), 404, "not_found");
    check(await call("POST", `${memberUrl(a)}/activate`, { waitingId: "x" }), 404, "not_found");
    expect(await capacity("other")).toMatchObject({ limit: null, active: 0 });
  });

  it("is never shown to members in their client policy", async () => {
    const a = person("a");
    check(await put(a), 201);
    await setLimit(4);
    app.db.insert(workspaces).values({ id: "space", name: "Space", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: "team", teamGrantsOnly: true }).run();
    app.db.insert(workspaceMembers).values({ workspaceId: "space", userId: a, role: "owner" }).run();
    const response = await signedIn(a).get("/api/auth/workspaces/space/policy");
    expect(check(response, 200)).toMatchObject({ revision: 1, limits: {} });
    expect(response.body).not.toContain("activeMembers");
  });
});

describe("an addition to a full team", () => {
  let first: string;
  let late: string;
  beforeEach(async () => {
    first = person("first");
    late = person("late");
    check(await put(first), 201);
    await setLimit(1);
  });

  it("is refused but kept once, without details about anyone else", async () => {
    const before = await capacity();
    const response = await put(late, "member", { "if-match": before.etag, "accept-language": "de" });
    const refused = check(response, 409, "team_member_limit");
    expect(refused).toEqual({
      error: "team_member_limit",
      message: tIn("de", "policy.teamMemberLimit"),
      waiting: { kind: "addition", id: opaque, accountId: late, role: "member", since: expect.any(String), expiresAt: expect.any(String) },
    });
    const { waiting } = refused;
    expect(Date.parse(waiting.expiresAt) - Date.parse(waiting.since)).toBe(7 * DAY);
    const kept = await capacity();
    expect(kept).toMatchObject({ limit: 1, active: 1, available: 0, waiting: [waiting] });
    expect(etagOf(response)).toBe(kept.etag);
    expect(kept.etag).not.toBe(before.etag);
    expect(isMember(late)).toBe(false);
    expect(check(await call("GET", `${M}/teams/team/members`), 200).members).toHaveLength(1);
    expect(check(await signedIn(late).get("/api/auth/me/teams"), 200)).toEqual({ teams: [] });

    // The same again: same request, same end, same revision. A stale tag is still a conflict.
    const again = await put(late);
    expect(check(again, 409).waiting).toEqual(waiting);
    expect(etagOf(again)).toBe(kept.etag);
    check(await put(late, "member", { "if-match": before.etag }), 412, "team_revision_conflict");
    // Another role is another request, with the time that was left.
    const changed = check(await put(late, "admin"), 409).waiting;
    expect(changed).toEqual({ ...waiting, id: opaque, role: "admin" });
    expect(changed.id).not.toBe(waiting.id);
    expect((await capacity()).waiting).toEqual([changed]);
    expect(machineEvents("member.waiting").map(({ status, details }) => [status, details?.waitingId])).toEqual([
      [409, waiting.id],
      [409, changed.id],
    ]);

    expect(new Set(LOCALES.map((locale) => tIn(locale, "policy.teamRequestEnded"))).size).toBe(LOCALES.length);
  });

  it("never becomes a membership by itself, and is added when asked again after a place is free", async () => {
    check(await put(late, "member", keyed("add-late")), 409);
    check(await call("DELETE", memberUrl(first)), 204);
    expect(await capacity()).toMatchObject({ active: 0, available: 1, waiting: [{ accountId: late }] });
    expect(isMember(late)).toBe(false);
    await setLimit(5);
    await setLimit(null);
    expect(isMember(late)).toBe(false);
    await setLimit(1);

    const added = await put(late, "member", keyed("add-late"));
    check(added, 201);
    expect(added.headers["idempotent-replayed"]).toBeUndefined();
    expect(await capacity()).toMatchObject({ active: 1, waiting: [] });
    const replay = await put(late, "member", keyed("add-late"));
    expect([replay.statusCode, replay.headers["idempotent-replayed"], replay.body]).toEqual([201, "true", added.body]);
    check(await put(late, "admin", keyed("add-late")), 422, "idempotency_key_reused");
  });

  it("doesn't turn a late retry into a grant once the request was withdrawn, replaced, granted or ran out", async () => {
    const ended = async (reference: string) => check(await put(late, "member", keyed(reference)), 409, "team_request_ended");
    check(await put(late, "member", keyed("withdrawn")), 409);
    const { waiting } = await capacity();
    const withdrawal = await call("DELETE", memberUrl(late), undefined, { "if-match": (await capacity()).etag });
    check(withdrawal, 204);
    expect(machineEvents("member.request_withdrawn")).toHaveLength(1);
    check(await call("DELETE", memberUrl(late)), 404, "not_found");
    await setLimit(3);
    await ended("withdrawn");
    check(await activate(waiting[0]!), 404, "not_found");
    expect(isMember(late)).toBe(false);

    await setLimit(1);
    check(await put(late, "member", keyed("replaced")), 409);
    check(await put(late, "admin"), 409);
    check(await put(late, "member", keyed("asked-again")), 409);
    await setLimit(3);
    await ended("replaced");

    check(await activate((await capacity()).waiting[0]!), 200);
    await ended("asked-again");
    check(await call("DELETE", memberUrl(late)), 204);
    await ended("asked-again");

    await setLimit(1);
    check(await put(late, "member", keyed("expired")), 409);
    const { etag } = await capacity();
    await setLimit(3);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * DAY });
    purgeMachineData(app.db);
    await ended("expired");
    const later = await capacity();
    expect(later.waiting).toEqual([]);
    expect(later.etag).not.toBe(etag);
    // Without the old key it is a new request, judged on its own.
    check(await put(late), 201);
    vi.setSystemTime(Date.now() + 31 * DAY);
    purgeMachineData(app.db);
    expect(app.db.select().from(machineIdempotency).all()).toEqual([]);
  });

  it("survives a restart together with its receipt", async () => {
    check(await put(late, "member", keyed("restart")), 409);
    const before = await capacity();
    await closeApp();
    app = await openApp();
    expect(await capacity()).toEqual(before);
    check(await call("DELETE", memberUrl(late)), 204);
    await setLimit(2);
    check(await put(late, "member", keyed("restart")), 409, "team_request_ended");
    check(await put(late), 201);
  });

  it("ends when the account is disabled, and doesn't touch other teams", async () => {
    check(await put(late, "member", {}, "other"), 201);
    check(await put(late), 409);
    const other = await capacity("other");
    const { etag } = await capacity();
    expect(other).toMatchObject({ limit: null, active: 1, waiting: [] });
    check(await call("POST", `${M}/accounts/${late}/disable`), 200);
    const now = await capacity();
    expect(now.waiting).toEqual([]);
    expect(now.etag).not.toBe(etag);
    check(await put(late), 409, "account_disabled");
    check(await call("POST", `${M}/accounts/${late}/restore`), 200);
    expect(await capacity("other")).toMatchObject({ active: 1, waiting: [] });
    expect((await capacity()).waiting).toEqual([]);
  });

  it("gives one free place to one person when several ask at once", async () => {
    const rivals = [late, person("rival"), person("third")];
    await setLimit(2);
    const results = await Promise.all(rivals.map((id) => put(id)));
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409, 409]);
    expect(await capacity()).toMatchObject({ limit: 2, active: 2, available: 0 });
    const { waiting, etag } = await capacity();
    expect(waiting).toHaveLength(2);
    await setLimit(3);
    // Two approvals from the same snapshot: the second one has to look again.
    check(await activate(waiting[0]!, { etag }), 412, "team_revision_conflict");
    const fresh = (await capacity()).etag;
    const approvals = await Promise.all(waiting.map((entry) => activate(entry, { etag: fresh })));
    expect(approvals.map(({ statusCode }) => statusCode).sort()).toEqual([200, 412]);
    const [left] = (await capacity()).waiting;
    check(await activate(left!), 409, "team_member_limit");
    expect(await capacity()).toMatchObject({ active: 3, waiting: [left] });
  });
});

describe("activation", () => {
  it("needs the current revision, a key and the exact request", async () => {
    const [a, b] = [person("a"), person("b")];
    await setLimit(0);
    check(await put(a, "admin"), 409);
    check(await put(b), 409);
    const snapshot = await capacity();
    const entry = snapshot.waiting.find(({ accountId }) => accountId === a)!;
    const url = `${memberUrl(a)}/activate`;
    const body = { waitingId: entry.id };
    const ifMatch = { "if-match": snapshot.etag };
    check(await call("POST", url, body, keyed("k")), 428, "precondition_required");
    check(await call("POST", url, body, ifMatch), 428, "idempotency_key_required");
    check(await call("POST", url, body, { ...keyed("k"), "if-match": `W/${snapshot.etag}` }), 400, "invalid_if_match");
    check(await call("POST", url, {}, { ...keyed("k"), ...ifMatch }), 400, "invalid_input");
    check(await call("POST", url, body, { ...keyed("k"), ...ifMatch }), 409, "team_member_limit");
    // Another person's request can't be used, not even with a place free.
    await setLimit(1);
    check(await activate({ ...entry, accountId: b }), 404, "not_found");

    const granted = await activate(entry, { key: "grant" });
    expect(check(granted, 200)).toEqual({ member: { accountId: a, name: "Name of a", email: "a@example.test", role: "admin" } });
    expect(etagOf(granted)).toBe((await capacity()).etag);
    const replay = await activate(entry, { key: "grant" });
    expect([replay.statusCode, replay.headers["idempotent-replayed"], replay.body]).toEqual([200, "true", granted.body]);
    check(await activate(entry, { key: "another" }), 404, "not_found");
    expect(machineEvents("member.activated").map(({ targetId, details }) => [targetId, details])).toEqual([
      [a, { role: "admin", kind: "addition", waitingId: entry.id }],
    ]);
  });
});

describe("accepting an invitation to a full team", () => {
  let guest: Client;
  let id: string;
  let offer: { id: string; etag: string };
  const accept = (client: Client, etag = offer.etag) => client.post(`${browserInbox}/accept`, { invitationId: offer.id, consent: true }, { "if-match": etag });
  const readOffer = async () => (await guest.get(browserInbox)).json().invitations[0];
  const invite = (role: string) => call("POST", invitesUrl(), { email: "invited@example.test", role });

  beforeEach(async () => {
    check(await put(person("first")), 201);
    await setLimit(1);
    id = person("invited");
    guest = signedIn(id);
    await verifyMailbox(guest, id, "invited");
    // Inviting stays possible: a pending invitation takes no place.
    check(await invite("admin"), 201);
    offer = await readOffer();
  });

  it("keeps the offer open, records the wait once, and needs the person to accept again", async () => {
    const before = await capacity();
    expect(before.waiting).toEqual([]);
    const refused = await accept(guest);
    // Nothing about the team's size or limit.
    expect(check(refused, 409)).toEqual({ error: "team_member_limit", message: tIn("en", "policy.teamMemberLimit") });
    const kept = await capacity();
    expect(kept.etag).not.toBe(before.etag);
    expect(kept.waiting).toEqual([
      { kind: "invitation", id: opaque, invitationId: offer.id, role: "admin", since: expect.any(String), expiresAt: expect.any(String) },
    ]);
    expect(await readOffer()).toEqual(offer);

    const device = bearer((await signInDevice(new Client(app), guest)).access_token);
    const body = { invitationId: offer.id, consent: true };
    const onDevice = await new Client(app).request("POST", `${deviceInbox}/accept`, body, { ...device, "if-match": offer.etag });
    expect(check(onDevice, 409)).toEqual(refused.json());
    expect(await capacity()).toEqual(kept);
    const lines = () => app.db.select().from(auditEvents).where(like(auditEvents.action, "team_invitation.%")).all();
    expect(lines().map(({ action, actorId }) => [action, actorId])).toEqual([["team_invitation.waiting", id]]);

    await setLimit(2);
    expect(isMember(id)).toBe(false);
    // A machine key can't accept for them.
    check(await activate({ ...kept.waiting[0]!, accountId: id }), 404, "not_found");
    expect((await capacity()).waiting).toEqual(kept.waiting);
    check(await accept(signedIn(person("stranger"))), 404, "not_found");
    check(await accept(guest), 201);
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
    expect(lines().map(({ action }) => action)).toEqual(["team_invitation.waiting", "team_invitation.accepted"]);
  });

  it("stops waiting when the offer changes, is revoked or runs out, or the address moves", async () => {
    const wait = async () => {
      offer = await readOffer();
      check(await accept(guest), 409, "team_member_limit");
      return (await capacity()).waiting[0]!;
    };
    const original = await wait();
    // The same offer again changes nothing.
    check(await invite("admin"), 200);
    expect((await capacity()).waiting).toEqual([original]);
    check(await invite("member"), 200);
    expect((await capacity()).waiting).toEqual([]);
    check(await accept(guest), 412, "invitation_revision_conflict");
    const next = await wait();
    expect(next.id).not.toBe(original.id);

    app.db.update(teams).set({ name: "Renamed" }).where(eq(teams.id, "team")).run();
    expect((await capacity()).waiting).toEqual([]);
    await wait();
    check(await admin.patch(`/api/admin/users/${id}`, { email: "moved@example.test" }), 200);
    expect((await capacity()).waiting).toEqual([]);
    check(await admin.patch(`/api/admin/users/${id}`, { email: "invited@example.test" }), 200);
    await verifyMailbox(guest, id, "invited");
    await wait();
    check(await call("DELETE", `${invitesUrl()}/${offer.id}`), 204);
    expect((await capacity()).waiting).toEqual([]);
    await setLimit(5);
    check(await accept(guest), 404, "not_found");

    await setLimit(1);
    check(await invite("member"), 201);
    await wait();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * DAY });
    expect((await capacity()).waiting).toEqual([]);
  });

  it("joins with their own acceptance once approved, and never by the approval alone", async () => {
    await setLimit(null);
    await askForApproval();
    const refused = check(await accept(guest), 409);
    expect(refused).toEqual({ error: "team_member_limit", message: tIn("en", "policy.teamMemberApproval") });
    const [entry] = (await capacity()).waiting;
    expect(entry).toMatchObject({ kind: "invitation", invitationId: offer.id, role: "admin" });
    check(await accept(guest), 409);
    expect((await capacity()).waiting).toEqual([entry]);

    check(await approve(entry!, { role: "member" }), 404, "not_found");
    check(await approve({ ...entry!, invitationId: "another" }), 404, "not_found");
    check(await approve({ ...entry!, invitationId: undefined, accountId: id }), 404, "not_found");
    const { approval } = check(await approve(entry!), 201);
    expect(approval).toMatchObject({ kind: "invitation", invitationId: offer.id, waitingId: entry!.id, activatedAt: null, episodeId: null });
    expect(approval).not.toHaveProperty("accountId");
    expect(isMember(id)).toBe(false);
    expect(await readOffer()).toEqual(offer);

    // It is for their acceptance only: not for a direct addition, another person, or an address no longer confirmed.
    expect(check(await put(id, "admin"), 409)).toMatchObject({ reason: "approval_required", waiting: { kind: "addition" } });
    check(await accept(signedIn(person("stranger"))), 404, "not_found");
    check(await guest.post(`${browserInbox}/accept`, { invitationId: offer.id, consent: false }, { "if-match": offer.etag }), 400);
    const { membership } = check(await accept(guest), 201);
    expect(await readApproval(approval.id)).toEqual({
      ...approval,
      accountId: id,
      activatedAt: membership.joinedAt,
      episodeId: membership.episodeId,
    });
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
    check(await accept(guest), 404, "not_found");
  });

  it("tells the approver what became of the approval without naming the person, and never lets one that ran out through", async () => {
    await setLimit(null);
    await askForApproval();
    check(await accept(guest), 409);
    const [entry] = (await capacity()).waiting;
    const writer = await key({ kind: "team", id: "team" }, ["policy:write"]);
    const ask = async (reference: string) => {
      const response = await call("POST", evidenceUrl, { reference, ...approvalOf(entry!) }, writer);
      expect(response.body).not.toContain(id);
      return check(response, 200).evidence;
    };
    const short = check(await approve(entry!, {}, { ...writer, ...keyed("ran-out") }), 201).approval as Approval;
    expect(await ask("ran-out")).toMatchObject({ outcome: "open", approvalId: short.id });

    // The person's own route doesn't tidy up after the approval, but refuses it all the same.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(short.expiresAt) });
    check(await accept(guest), 409, "team_member_limit");
    expect(isMember(id)).toBe(false);
    expect(await ask("ran-out")).toMatchObject({ outcome: "unused", reason: "expired", approvalId: short.id });

    const { approval } = check(await approve(entry!, {}, { ...writer, ...keyed("joined") }), 201);
    const { membership } = check(await accept(guest), 201);
    expect(await ask("joined")).toEqual({
      outcome: "used",
      approvalId: approval.id,
      approvedAt: approval.approvedAt,
      activatedAt: membership.joinedAt,
      episodeId: membership.episodeId,
    });
    expect(await ask("ran-out")).toMatchObject({ outcome: "unused", reason: "expired" });
  });

  it("agrees with whichever came first when the approval is taken back while they accept", async () => {
    await setLimit(null);
    await askForApproval();
    check(await accept(guest), 409);
    const [entry] = (await capacity()).waiting;
    const writer = await key({ kind: "team", id: "team" }, ["policy:write"]);
    const { approval } = check(await approve(entry!, {}, { ...writer, ...keyed("race") }), 201);
    const headers = { ...writer, "if-match": (await openApprovals()).etag };
    const [revocation, acceptance] = await Promise.all([call("DELETE", `${approvalsUrl}/${approval.id}`, undefined, headers), accept(guest)]);
    const { evidence } = check(await call("POST", evidenceUrl, { reference: "race", ...approvalOf(entry!) }, writer), 200);
    expect([
      [204, 409, "unused"],
      [412, 201, "used"],
    ]).toContainEqual([revocation.statusCode, acceptance.statusCode, evidence.outcome]);
    expect(isMember(id)).toBe(evidence.outcome === "used");
  });

  it("holds one place for someone approved twice, and ends the other approval when they join", async () => {
    await askForApproval();
    await setLimit(2);
    const other = person("other");
    check(await accept(guest), 409);
    for (const account of [id, other]) check(await put(account), 409);
    const { waiting } = await capacity();
    const invitation = waiting.find(({ kind }) => kind === "invitation")!;
    const addition = waiting.find(({ accountId }) => accountId === id)!;
    const writer = await key({ kind: "team", id: "team" }, ["policy:write"]);
    check(await approve(invitation, {}, { ...writer, ...keyed("invitation") }), 201);
    check(await approve(addition, {}, { ...writer, ...keyed("addition") }), 201);
    const stranger = waiting.find(({ accountId }) => accountId === other)!;
    check(await approve(stranger), 409, "team_member_limit");

    check(await accept(guest), 201);
    const ask = async (reference: string, entry: Entry) => check(await call("POST", evidenceUrl, { reference, ...approvalOf(entry) }, writer), 200).evidence;
    expect(await ask("invitation", invitation)).toMatchObject({ outcome: "used" });
    expect(await ask("addition", addition)).toMatchObject({ outcome: "unused", reason: "ended" });
    expect((await openApprovals()).approvals).toEqual([]);
    check(await approve(stranger), 409, "team_member_limit");
    expect(await capacity()).toMatchObject({ active: 2, waiting: [stranger] });
    expect(isMember(other)).toBe(false);
  });

  it("needs a new approval when the offer changes or the address moves", async () => {
    await askForApproval();
    await setLimit(5);
    check(await accept(guest), 409);
    const first = (await capacity()).waiting[0]!;
    const { approval } = check(await approve(first), 201);
    check(await invite("member"), 200);
    check(await accept(guest), 412, "invitation_revision_conflict");
    offer = await readOffer();
    check(await accept(guest), 409, "team_member_limit");
    check(await call("GET", `${approvalsUrl}/${approval.id}`), 404, "not_found");
    check(await approve(first), 404, "not_found");

    check(await approve((await capacity()).waiting[0]!), 201);
    check(await admin.patch(`/api/admin/users/${id}`, { email: "moved@example.test" }), 200);
    check(await accept(guest), 404, "not_found");
    check(await admin.patch(`/api/admin/users/${id}`, { email: "invited@example.test" }), 200);
    check(await accept(guest), 404, "not_found");
    await verifyMailbox(guest, id, "invited");
    check(await accept(guest), 409, "team_member_limit");
    expect(isMember(id)).toBe(false);
  });

  it("ends the wait when the person is added directly", async () => {
    check(await accept(guest), 409);
    check(await put(id), 409);
    expect((await capacity()).waiting.map(({ kind }) => kind).sort()).toEqual(["addition", "invitation"]);
    await setLimit(2);
    check(await put(id), 201);
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
  });

  it("ends the invitation once they are in, by an addition that was activated, and not while they wait or are staged", async () => {
    const open = async () => check(await call("GET", invitesUrl()), 200).invitations.length;
    check(await accept(guest), 409);
    check(await put(id), 409);
    expect(await open()).toBe(1);
    const addition = (await capacity()).waiting.find(({ kind }) => kind === "addition")!;
    await setLimit(2);
    const { etag } = await capacity();
    const activated = await activate(addition, { etag });
    check(activated, 200);
    expect(await open()).toBe(0);
    // One person, one place, and one revision for all of it.
    const after = await capacity();
    expect(after).toMatchObject({ active: 2, available: 0, waiting: [], etag: etagOf(activated) });
    expect(after.etag).not.toBe(etag);
    check(await accept(guest), 404, "not_found");
    const [record] = machineEvents("member.activated");
    expect(record?.details).toMatchObject({ kind: "addition", closedInvitationId: offer.id, offeredRole: "admin" });

    // A member who is disabled, or waits to return, is still a member: nothing opens again, and a place stays one place.
    app.db.update(users).set({ disabled: true }).where(eq(users.id, id)).run();
    check(await put(person("filler")), 201);
    app.db.update(users).set({ disabled: false }).where(eq(users.id, id)).run();
    expect(await capacity()).toMatchObject({ active: 2, waiting: [{ kind: "membership", accountId: id }] });
    expect(await open()).toBe(0);
    check(await invite("member"), 409, "already_member");
  });
});

describe("a member whose account returns to a full team", () => {
  let member: string;
  let filler: string;
  beforeEach(async () => {
    member = person("member");
    filler = person("filler");
  });

  /** The member leaves their place by being disabled, and someone else takes it. */
  async function fillWhileAway(role: "owner" | "admin" = "admin") {
    app.db.insert(teamMembers).values({ teamId: "team", userId: member, role }).run();
    check(await put(member, "member", {}, "other"), 201);
    await setLimit(1);
    app.db.update(users).set({ disabled: true }).where(eq(users.id, member)).run();
    check(await put(filler), 201);
  }

  const scimToken = async () => {
    const sso = { label: "Fixture", issuer: "https://idp.example.test", clientId: "fixture-client", clientSecret: "fixture-only", passwordLogin: true };
    check(await admin.put("/api/admin/sso", sso), 200);
    return bearer(check(await admin.post("/api/admin/sso/scim-token", {}), 200).token);
  };
  const returns: [name: string, run: () => Promise<LightMyRequestResponse>, record: (teamIds: string[]) => void][] = [
    [
      "the machine API",
      () => call("POST", `${M}/accounts/${member}/restore`),
      (ids) => expect(machineEvents("account.restored").at(-1)?.details).toMatchObject({ waitingTeamIds: ids }),
    ],
    [
      "the administration",
      () => admin.patch(`/api/admin/users/${member}`, { disabled: false }),
      (ids) => expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.enabled")).get()?.details).toMatchObject({ waitingTeamIds: ids }),
    ],
    [
      "SCIM",
      async () => new Client(app).request("PUT", `/api/scim/v2/Users/${member}`, { userName: "member@example.test", active: true }, await scimToken()),
      (ids) => expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.enabled")).get()?.details).toMatchObject({ waitingTeamIds: ids }),
    ],
  ];

  it.each(returns)("waits after %s enables it, keeping the account and other teams", async (_name, run, record) => {
    await fillWhileAway();
    const before = await capacity();
    expect(before.waiting).toEqual([]);
    check(await run(), 200);
    record(["team"]);
    const now = await capacity();
    expect(now.etag).not.toBe(before.etag);
    expect(now).toMatchObject({ active: 1, available: 0 });
    expect(now.waiting).toEqual([{ kind: "membership", id: opaque, accountId: member, role: "admin", since: expect.any(String), expiresAt: null }]);
    const roster = check(await call("GET", `${M}/teams/team/members?view=reconciliation`), 200).members;
    expect(roster.map(({ accountId, status }: { accountId: string; status: string }) => [accountId, status])).toEqual([
      [member, "waiting"],
      [filler, "active"],
    ]);
    const plain = check(await call("GET", `${M}/teams/team/members`), 200).members;
    expect(plain.map((row: { waiting?: boolean }) => row.waiting)).toEqual([true, undefined]);

    const browser = signedIn(member);
    expect(check(await browser.get("/api/auth/me/teams"), 200).teams.map((row: { id: string }) => row.id)).toEqual(["other"]);
    check(await browser.get("/api/teams/team/directory"), 404);
    check(await browser.get("/api/teams/other/directory"), 200);

    check(await activate(now.waiting[0]!), 409, "team_member_limit");
    check(await call("DELETE", memberUrl(filler)), 204);
    expect((await capacity()).waiting).toEqual(now.waiting);
    check(await browser.get("/api/teams/team/directory"), 404);
    expect(check(await activate(now.waiting[0]!, { key: "second" }), 200).member.role).toBe("admin");
    check(await browser.get("/api/teams/team/directory"), 200);
  });

  it.each(returns)("waits for an approval after %s enables it, without any limit", async (_name, run, record) => {
    app.db.insert(teamMembers).values({ teamId: "team", userId: member, role: "admin" }).run();
    check(await put(filler), 201);
    await askForApproval();
    app.db.update(users).set({ disabled: true }).where(eq(users.id, member)).run();
    check(await run(), 200);
    record(["team"]);
    const [entry] = (await capacity()).waiting;
    expect(entry).toMatchObject({ kind: "membership", accountId: member, role: "admin", expiresAt: null });
    const browser = signedIn(member);
    check(await browser.get("/api/teams/team/directory"), 404);
    check(await browser.get("/api/workspaces"), 200);

    expect(check(await activate(entry!, { key: "early" }), 409, "team_member_limit").reason).toBe("approval_required");
    const { approval } = check(await approve(entry!), 201);
    check(await browser.get("/api/teams/team/directory"), 404);
    check(await activate(entry!, { key: "approved" }), 200);
    check(await browser.get("/api/teams/team/directory"), 200);

    // The membership is the one they had. When it became active again is in the approval.
    const roster = check(await call("GET", `${M}/teams/team/members?view=reconciliation`), 200).members;
    const { episodeId, joinedAt } = roster.find((row: { accountId: string }) => row.accountId === member);
    const used = await readApproval(approval.id);
    expect(used).toMatchObject({ kind: "membership", accountId: member, episodeId });
    expect(Date.parse(used.activatedAt!)).toBeGreaterThanOrEqual(Date.parse(used.approvedAt));
    expect(Date.parse(used.activatedAt!)).toBeGreaterThan(Date.parse(joinedAt));
  });

  it("waits when a guest is promoted, and returns at once when there is a place", async () => {
    app.db.update(users).set({ role: "guest" }).where(eq(users.id, member)).run();
    app.db.insert(teamMembers).values({ teamId: "team", userId: member, role: "member" }).run();
    await setLimit(1);
    check(await put(filler), 201);
    const promoted = await admin.patch(`/api/admin/users/${member}`, { role: "member" });
    expect(check(promoted, 200).user.role).toBe("member");
    expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.role_changed")).get()?.details).toMatchObject({ waitingTeamIds: ["team"] });
    const [entry] = (await capacity()).waiting;
    expect(entry).toMatchObject({ kind: "membership", accountId: member });
    // Personal space as usual.
    expect(check(await signedIn(member).get("/api/workspaces"), 200).workspaces.length).toBeGreaterThan(0);

    await setLimit(2);
    app.db.update(users).set({ disabled: true }).where(eq(users.id, member)).run();
    expect((await capacity()).waiting).toEqual([]);
    const restored = check(await call("POST", `${M}/accounts/${member}/restore`), 200);
    expect(restored).not.toHaveProperty("waitingTeamIds");
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
    check(await activate(entry!), 404, "not_found");
  });

  it("uses a new request for every return and role, and keeps owners protected", async () => {
    await fillWhileAway("owner");
    const restore = async () => check(await call("POST", `${M}/accounts/${member}/restore`), 200).waitingTeamIds;
    expect(await restore()).toEqual(["team"]);
    const [first] = (await capacity()).waiting;
    check(await call("POST", `${M}/accounts/${member}/disable`), 200);
    expect(await restore()).toEqual(["team"]);
    const [second] = (await capacity()).waiting;
    expect(second!.id).not.toBe(first!.id);
    check(await put(member, "member"), 409, "team_owner_protected");
    check(await call("DELETE", memberUrl(member)), 409, "team_owner_protected");
    await setLimit(2);
    check(await activate(first!), 404, "not_found");
    expect(check(await activate(second!), 200).member.role).toBe("owner");

    // Someone else's changed role is another request too, also through the ordinary member route.
    await setLimit(1);
    app.db.update(users).set({ disabled: true }).where(eq(users.id, filler)).run();
    app.db.update(users).set({ disabled: false }).where(eq(users.id, filler)).run();
    const [waiting] = (await capacity()).waiting;
    expect(check(await put(filler, "member", keyed("same")), 409).waiting).toEqual(waiting);
    const changed = check(await put(filler, "admin"), 409, "team_member_limit").waiting;
    expect(changed).toEqual({ ...waiting, id: opaque, role: "admin" });
    expect(changed.id).not.toBe(waiting!.id);
    await setLimit(2);
    check(await put(filler, "member", keyed("same")), 409, "team_request_ended");
    check(await put(filler, "admin"), 200);
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
    expect(machineEvents("member.activated")).toHaveLength(2);
  });

  it("opens nothing of the team while waiting: grants, groups, older spaces, shares or sync", async () => {
    app.db.insert(teamMembers).values({ teamId: "team", userId: member, role: "member" }).run();
    app.db
      .insert(workspaces)
      .values(["restricted", "older", "grouped", "elsewhere"].map((id) => ({ id, name: id, kind: "shared" as const })))
      .run();
    app.db
      .insert(workspaceOwnership)
      .values([
        { workspaceId: "restricted", teamId: "team", teamGrantsOnly: true },
        { workspaceId: "older", teamId: "team" },
        { workspaceId: "grouped", teamId: "team" },
      ])
      .run();
    for (const workspaceId of ["restricted", "older", "elsewhere"])
      app.db.insert(workspaceMembers).values({ workspaceId, userId: member, role: "editor" }).run();
    app.db
      .insert(groups)
      .values([
        { id: "team-group", name: "Team group", teamId: "team" },
        { id: "company", name: "Company" },
      ])
      .run();
    for (const groupId of ["team-group", "company"]) app.db.insert(groupMembers).values({ groupId, userId: member }).run();
    app.db
      .insert(workspaceGroupMembers)
      .values([
        { workspaceId: "grouped", groupId: "team-group", role: "editor" },
        { workspaceId: "older", groupId: "company", role: "viewer" },
      ])
      .run();
    app.db
      .insert(pages)
      .values([
        { id: "shared-page", workspaceId: "restricted", title: "Shared" },
        { id: "parent", workspaceId: "elsewhere", title: "Parent" },
        { id: "child", workspaceId: "older", parentId: "parent", title: "Child" },
      ])
      .run();
    app.db
      .insert(pagePermissions)
      .values([
        { pageId: "shared-page", userId: member, role: "full" },
        { pageId: "parent", userId: member, role: "editor" },
      ])
      .run();
    const spaces = ["restricted", "older", "grouped"];
    const spaceRoles = () => spaces.map((id) => getWorkspaceRole(app.db, member, id));
    const pageRoles = () => ["shared-page", "child", "parent"].map((id) => getPageRole(app.db, member, id));
    const open = { spaces: spaceRoles(), pages: pageRoles() };
    expect(open.spaces).toEqual(["editor", "editor", "editor"]);

    await setLimit(1);
    check(await call("POST", `${M}/accounts/${member}/disable`), 200);
    check(await put(filler), 201);
    check(await call("POST", `${M}/accounts/${member}/restore`), 200);
    expect(spaceRoles()).toEqual([null, null, null]);
    expect(pageRoles()).toEqual([null, null, "full"]);
    const browser = signedIn(member);
    const device = bearer((await signInDevice(new Client(app), browser)).access_token);
    const catalog = async () => {
      const response = await new Client(app).request("GET", "/api/mobile/v1/catalog/snapshot", undefined, device);
      const entries = JSON.stringify(mobileCatalogSnapshotSchema.parse(check(response, 200)).entries);
      expect(entries).toContain('"elsewhere"');
      return spaces.filter((id) => entries.includes(`"${id}"`));
    };
    expect(await catalog()).toEqual([]);
    for (const id of spaces) check(await browser.get(`/api/workspaces/${id}`), 404);
    check(await browser.get("/api/auth/workspaces/older/policy"), 404);
    const deviceTeams = await new Client(app).request("GET", "/api/mobile/v1/account/teams", undefined, device);
    expect(check(deviceTeams, 200)).toEqual({ teams: [] });
    expect(() => app.db.insert(groupMembers).values({ groupId: "team-group", userId: member }).onConflictDoNothing().run()).toThrow(
      /inactive team group member/,
    );

    await setLimit(2);
    expect(spaceRoles()).toEqual([null, null, null]);
    const journal = () =>
      app.db.$client.prepare("SELECT count(*) FROM mobile_catalog_changes WHERE entity = 'user_grants' AND entity_id = ?").pluck().get(member);
    const entries = Number(journal());
    check(await activate((await capacity()).waiting[0]!), 200);
    // The grants stayed, so they work again, and devices are told to look.
    expect({ spaces: spaceRoles(), pages: pageRoles() }).toEqual(open);
    expect(journal()).toBe(entries + 1);
    expect(await catalog()).toEqual(spaces);
  });

  it("holds against writes that don't go through a route", async () => {
    await fillWhileAway();
    const insert = () =>
      app.db
        .insert(teamMembers)
        .values({ teamId: "team", userId: person("direct"), role: "member" })
        .run();
    expect(insert).toThrow(/team member limit reached/);
    app.db.update(users).set({ disabled: false }).where(eq(users.id, member)).run();
    const release = () => app.db.update(teamMembers).set({ waitingId: null, waitingSince: null }).where(eq(teamMembers.userId, member)).run();
    expect(release).toThrow(/team member limit reached/);
    expect(await capacity()).toMatchObject({ active: 1, waiting: [{ accountId: member }] });
    app.db.delete(users).where(eq(users.id, member)).run();
    expect((await capacity()).waiting).toEqual([]);
    expect(app.db.select().from(teamMemberRequests).all()).toEqual([]);
  });
});

describe("a team that approves new members", () => {
  let first: string;
  let late: string;
  const entryOf = async (id: string) => (await capacity()).waiting.find(({ accountId }) => accountId === id)!;
  const unapproved = async (response: Promise<LightMyRequestResponse>) =>
    expect(check(await response, 409, "team_member_limit")).toMatchObject({ reason: "approval_required" });
  beforeEach(async () => {
    first = person("first");
    late = person("late");
    check(await put(first), 201);
  });

  it("is set in the team's policy only, keeps its members, and changes nobody when switched", async () => {
    for (const resource of ["instance", `accounts/${first}`]) {
      check(await call("PATCH", `${M}/${resource}/policy`, { features: { memberApproval: true } }, { "if-match": '"0"' }), 400, "invalid_input");
    }
    const before = await capacity();
    expect(await openApprovals()).toEqual({ required: false, approvals: [], etag: before.etag });
    await askForApproval();
    const now = await capacity();
    expect(now).toEqual({ limit: null, active: 1, available: null, waiting: [], etag: expect.any(String) });
    expect(now.etag).not.toBe(before.etag);
    expect(check(await call("GET", `${policyUrl()}/effective`), 200).features).toEqual({ memberApproval: true });
    expect(await openApprovals()).toEqual({ required: true, approvals: [], etag: now.etag });
    check(await put(first, "admin"), 200);
    app.db.insert(workspaces).values({ id: "space", name: "Space", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: "team", teamGrantsOnly: true }).run();
    app.db.insert(workspaceMembers).values({ workspaceId: "space", userId: first, role: "owner" }).run();
    expect(check(await signedIn(first).get("/api/auth/workspaces/space/policy"), 200).features).toEqual({});

    const refused = check(await put(late, "member", { "accept-language": "de" }), 409);
    expect(refused).toEqual({
      error: "team_member_limit",
      message: tIn("de", "policy.teamMemberApproval"),
      reason: "approval_required",
      waiting: await entryOf(late),
    });
    expect(new Set(LOCALES.map((locale) => tIn(locale, "policy.teamMemberApproval"))).size).toBe(LOCALES.length);
    expect(check(await signedIn(late).get("/api/auth/me/teams"), 200)).toEqual({ teams: [] });

    check(await approve(await entryOf(late)), 201);
    const approved = await openApprovals();
    await askForApproval(null);
    expect(isMember(late)).toBe(false);
    expect(await openApprovals()).toEqual({ required: false, approvals: [], etag: expect.not.stringMatching(approved.etag) });
    check(await approve(await entryOf(late)), 409, "team_approval_off");
    // The approval from before doesn't come back, and without the switch asking again is enough.
    await askForApproval();
    await unapproved(put(late));
    await askForApproval(false);
    check(await put(late), 201);
  });

  it("needs the approval of someone else than whoever adds members", async () => {
    await askForApproval();
    await unapproved(put(late, "member", keyed("add")));
    await unapproved(put(late, "member", keyed("add")));
    await unapproved(put(late));
    const entry = await entryOf(late);
    await unapproved(activate(entry));
    const adder = await key({ kind: "team", id: "team" }, ["members:read", "members:write"]);
    check(await approve(entry, {}, adder), 403, "machine_action_not_allowed");
    check(await approve(entry, {}, auth), 404, "not_found");
    check(await approve(entry, {}, await key({ kind: "team", id: "other" })), 404, "not_found");

    const approver = await key({ kind: "team", id: "team" }, ["policy:write"]);
    const { etag } = await capacity();
    const body = { waitingId: entry.id, accountId: late, role: "member" };
    check(await call("POST", approvalsUrl, body, { ...approver, ...keyed("k") }), 428, "precondition_required");
    check(await call("POST", approvalsUrl, body, { ...approver, "if-match": etag }), 428, "idempotency_key_required");
    for (const wrong of [{ validMinutes: 0 }, { validMinutes: 1441 }, { invitationId: "both" }, { role: "guest" }]) {
      check(await approve(entry, wrong), 400, "invalid_input");
    }
    for (const wrong of [{ accountId: first }, { role: "admin" }, { waitingId: "another" }]) check(await approve(entry, wrong), 404, "not_found");
    check(await put(person("third")), 409);
    check(await approve(entry, {}, { "if-match": etag }), 412, "team_revision_conflict");
    expect((await openApprovals()).approvals).toEqual([]);
    expect(machineEvents("member.approved")).toEqual([]);
  });

  it("lets exactly the approved request through once, and keeps the evidence after the member left", async () => {
    await askForApproval();
    await unapproved(put(late, "member", keyed("add")));
    const entry = await entryOf(late);
    const given = await approve(entry, {}, keyed("approve"));
    const { approval }: { approval: Approval } = check(given, 201);
    expect(approval).toEqual({
      id: opaque,
      waitingId: entry.id,
      kind: "addition",
      role: "member",
      accountId: late,
      approvedAt: expect.any(String),
      expiresAt: expect.any(String),
      activatedAt: null,
      episodeId: null,
    });
    expect(Date.parse(approval.expiresAt) - Date.parse(approval.approvedAt)).toBe(3_600_000);
    expect(await openApprovals()).toEqual({ required: true, approvals: [approval], etag: etagOf(given) });
    expect(await capacity()).toMatchObject({ active: 1, waiting: [entry] });
    expect(isMember(late)).toBe(false);

    check(await put(late, "member", keyed("add")), 201);
    const roster = `${M}/teams/team/members?view=reconciliation`;
    const { episodeId, joinedAt } = check(await call("GET", roster), 200).members.find((row: { accountId: string }) => row.accountId === late);
    const used = { ...approval, activatedAt: joinedAt, episodeId };
    expect(await readApproval(approval.id)).toEqual(used);
    expect((await openApprovals()).approvals).toEqual([]);
    expect(machineEvents("member.approved").map(({ targetId, status, details }) => [targetId, status, details?.approvalId])).toEqual([
      [late, 201, approval.id],
    ]);
    expect(machineEvents("member.added").at(-1)?.details).toMatchObject({ waitingId: entry.id, approvalId: approval.id });

    check(await call("DELETE", memberUrl(late)), 204);
    expect(await readApproval(approval.id)).toEqual(used);
    expect(check(await call("GET", roster), 200).removals).toMatchObject([{ episodeId }]);
    // Neither the approval, its replay nor the old request adds them again.
    await unapproved(put(late));
    expect((await entryOf(late)).id).not.toBe(entry.id);
    check(await put(late, "member", keyed("add")), 201);
    expect(isMember(late)).toBe(false);
    check(await approve(entry), 404, "not_found");
    await unapproved(put(late));
  });

  it("ends an approval with its request, its time, a revocation or a restored copy", async () => {
    await askForApproval();
    const waitAgain = async () => {
      check(await put(late), 409);
      const entry = await entryOf(late);
      return { entry, approval: check(await approve(entry), 201).approval as Approval };
    };
    const gone = async ({ id }: Approval) => {
      expect((await openApprovals()).approvals).toEqual([]);
      check(await call("GET", `${approvalsUrl}/${id}`), 404, "not_found");
      expect(isMember(late)).toBe(false);
    };
    // Withdrawn, then replaced by another role.
    const withdrawn = await waitAgain();
    check(await call("DELETE", memberUrl(late)), 204);
    await gone(withdrawn.approval);
    const replaced = await waitAgain();
    await unapproved(put(late, "admin"));
    await gone(replaced.approval);
    await unapproved(put(late));

    const revoked = await waitAgain();
    const approver = await key({ kind: "team", id: "team" }, ["policy:write"]);
    const revoke = async (headers: Record<string, string>) => call("DELETE", `${approvalsUrl}/${revoked.approval.id}`, undefined, headers);
    const { etag } = await openApprovals();
    check(await revoke({ "if-match": etag }), 404, "not_found");
    check(await revoke(approver), 428, "precondition_required");
    check(await revoke({ ...approver, "if-match": (await openApprovals()).etag }), 204);
    check(await revoke({ ...approver, "if-match": etag }), 412, "team_revision_conflict");
    await gone(revoked.approval);
    expect(await entryOf(late)).toEqual(revoked.entry);
    expect(machineEvents("member.approval_revoked").map(({ details }) => details?.approvalId)).toEqual([revoked.approval.id]);
    await unapproved(put(late));

    const restored = await waitAgain();
    app.db.run(sql`UPDATE sync_instance SET incarnation = lower(hex(randomblob(16))) WHERE id = 1`);
    await unapproved(put(late));
    await gone(restored.approval);

    const expired = await waitAgain();
    const before = await openApprovals();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(expired.approval.expiresAt) });
    const after = await openApprovals();
    expect(after).toMatchObject({ approvals: [] });
    expect(after.etag).not.toBe(before.etag);
    await unapproved(put(late));
    await gone(expired.approval);
    // Never longer than the request itself.
    vi.setSystemTime(Date.parse(expired.entry.expiresAt!) - 600_000);
    expect(check(await approve(expired.entry, { validMinutes: 1440 }), 201).approval.expiresAt).toBe(expired.entry.expiresAt);
  });

  it("never approves more people than there are places, and checks the limit again when they join", async () => {
    await askForApproval();
    await setLimit(2);
    const third = person("third");
    await unapproved(put(late));
    await unapproved(put(third));
    const { approval } = check(await approve(await entryOf(late)), 201);
    // The capacity stays as it is. A new approval of the same request replaces the first and takes no other place.
    expect(await capacity()).toMatchObject({ limit: 2, active: 1, available: 1 });
    check(await approve(await entryOf(third)), 409, "team_member_limit");
    const renewed = check(await approve(await entryOf(late)), 201).approval;
    expect((await openApprovals()).approvals).toEqual([renewed]);
    check(await call("GET", `${approvalsUrl}/${approval.id}`), 404, "not_found");
    check(await activate(await entryOf(late)), 200);
    expect(await capacity()).toMatchObject({ active: 2, available: 0 });
    check(await approve(await entryOf(third)), 409, "team_member_limit");

    await setLimit(3);
    expect(isMember(third)).toBe(false);
    await unapproved(put(third));
    check(await approve(await entryOf(third)), 201);
    await setLimit(2);
    const full = check(await put(third), 409);
    expect(full).toEqual({ error: "team_member_limit", message: tIn("en", "policy.teamMemberLimit"), waiting: await entryOf(third) });
    await setLimit(3);
    expect(isMember(third)).toBe(false);
    check(await put(third), 201);
    expect(await capacity()).toMatchObject({ active: 3, available: 0, waiting: [] });
  });

  it("is shown in the policy of that team only", async () => {
    await setPolicy({ limits: { activeMembers: 5 }, features: { memberApproval: true } });
    const settings = async (resource: string) => {
      const { limits, features } = check(await call("GET", `${M}/${resource}`), 200);
      return { limits, features };
    };
    for (const view of ["policy", "policy/effective"]) {
      expect(await settings(`teams/team/${view}`)).toEqual({ limits: { activeMembers: 5 }, features: { memberApproval: true } });
      for (const resource of ["instance", `accounts/${first}`, "teams/other"]) {
        expect(await settings(`${resource}/${view}`)).toEqual({ limits: {}, features: {} });
      }
    }
  });

  it("replays a repeated PATCH, POST or DELETE whatever the revision is now, but not without a well-formed If-Match", async () => {
    const approver = await key({ kind: "team", id: "team" }, ["policy:write"]);
    const send = (method: string, url: string, body: object | undefined, reference: string, etag?: string) =>
      call(method, url, body, { ...approver, ...keyed(reference), ...(etag && { "if-match": etag }) });
    /** `etag` is current for the first call only: the write itself makes it stale. */
    const repeat = async (method: string, url: string, body: object | undefined, etag: string, status: number, conflict: string) => {
      const done = await send(method, url, body, `${method}-1`, etag);
      check(done, status);
      expect([done.headers["idempotent-replayed"], done.headers["cache-control"]]).toEqual([undefined, "no-store"]);
      const again = await send(method, url, body, `${method}-1`, etag);
      expect([again.statusCode, again.body, etagOf(again)]).toEqual([status, done.body, etagOf(done)]);
      expect([again.headers["idempotent-replayed"], again.headers["cache-control"]]).toEqual(["true", "no-store"]);
      for (const [reference, tag, refusal, error] of [
        [`${method}-2`, etag, 412, conflict],
        [`${method}-1`, undefined, 428, "precondition_required"],
        [`${method}-1`, `W/${etag}`, 400, "invalid_if_match"],
      ] as const) {
        const refused = await send(method, url, body, reference, tag);
        check(refused, refusal, error);
        expect(refused.headers["cache-control"]).toBe("no-store");
      }
      return done;
    };

    await repeat("PATCH", policyUrl(), { features: { memberApproval: true } }, '"0"', 200, "policy_revision_conflict");
    await unapproved(put(late));
    const request = approvalOf(await entryOf(late));
    const { etag } = await capacity();
    const given = await repeat("POST", approvalsUrl, request, etag, 201, "team_revision_conflict");
    const open = await openApprovals();
    expect(open.approvals).toEqual([given.json().approval]);
    const revoked = await repeat("DELETE", `${approvalsUrl}/${open.approvals[0]!.id}`, undefined, open.etag, 204, "team_revision_conflict");
    expect(revoked.body).toBe("");

    // The first answer again, although that approval has ended since. Nothing is approved a second time.
    expect((await send("POST", approvalsUrl, request, "POST-1", etag)).body).toBe(given.body);
    expect((await openApprovals()).approvals).toEqual([]);
    expect(["member.approved", "member.approval_revoked"].map((event) => machineEvents(event).length)).toEqual([1, 1]);
    await unapproved(put(late));
  });

  describe("whose answer to an approval got lost", () => {
    let writer: Record<string, string>;
    const wait = async (role = "member") => {
      await unapproved(put(late, role));
      return entryOf(late);
    };
    /** Approves a request with the caller's own reference, and returns the question they can still ask without the answer. */
    const issue = async (reference: string, entry: Entry, extra: object = {}) => {
      const request = { ...approvalOf(entry), ...extra };
      const response = await call("POST", approvalsUrl, request, { ...writer, ...keyed(reference), "if-match": (await capacity()).etag });
      return { question: { reference, ...request }, approval: check(response, 201).approval as Approval };
    };
    const ask = async (question: object, headers = writer) => check(await call("POST", evidenceUrl, question, headers), 200).evidence;
    beforeEach(async () => {
      writer = await key({ kind: "team", id: "team" }, ["policy:write"]);
      await askForApproval();
    });

    it("tells that it was used, when and in which membership, also once the person and their account are gone", async () => {
      const { question, approval } = await issue("reference-1", await wait());
      const { id: approvalId, approvedAt, expiresAt } = approval;
      const response = await call("POST", evidenceUrl, question, writer);
      expect(check(response, 200)).toEqual({ evidence: { outcome: "open", approvalId, approvedAt, expiresAt } });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(etagOf(response)).toBe((await openApprovals()).etag);

      check(await put(late), 201);
      const { activatedAt, episodeId } = await readApproval(approvalId);
      const used = { outcome: "used", approvalId, approvedAt, activatedAt, episodeId };
      expect(await ask(question)).toEqual(used);
      check(await call("DELETE", memberUrl(late)), 204);
      const lines = machineEvents("member_approval.evidence_read");
      expect(lines.length).toBeGreaterThan(0);
      expect(JSON.stringify(lines)).not.toContain(question.reference);

      app.db.delete(users).where(eq(users.id, late)).run();
      await askForApproval(false);
      purgeMachineData(app.db, Date.now() + 400 * DAY);
      app.db.run(sql`UPDATE sync_instance SET incarnation = lower(hex(randomblob(16))) WHERE id = 1`);
      expect(await ask(question)).toEqual(used);
    });

    it("tells why it ended unused, and only when nothing can use it anymore", async () => {
      const ended = async ({ question, approval }: Awaited<ReturnType<typeof issue>>, reason: string) => {
        const evidence = await ask(question);
        expect(evidence).toEqual({ outcome: "unused", approvalId: approval.id, approvedAt: approval.approvedAt, reason, endedAt: expect.any(String) });
        check(await call("GET", `${approvalsUrl}/${approval.id}`), 404, "not_found");
        expect(await ask(question)).toEqual(evidence);
      };
      const revoked = await issue("revoked", await wait());
      const { etag } = await openApprovals();
      check(await call("DELETE", `${approvalsUrl}/${revoked.approval.id}`, undefined, { ...writer, "if-match": etag }), 204);
      await ended(revoked, "revoked");

      const superseded = await issue("superseded", await wait());
      const withdrawn = await issue("withdrawn", await entryOf(late));
      await ended(superseded, "superseded");
      expect(await ask(withdrawn.question)).toMatchObject({ outcome: "open" });
      check(await call("DELETE", memberUrl(late)), 204);
      await ended(withdrawn, "ended");

      const replaced = await issue("replaced", await wait());
      const switched = await issue("switched", await wait("admin"));
      await ended(replaced, "ended");
      await askForApproval(false);
      await ended(switched, "ended");
      await askForApproval();

      const expired = await issue("expired", await wait("admin"), { validMinutes: 1 });
      const end = Date.parse(expired.approval.expiresAt);
      vi.useFakeTimers({ toFake: ["Date"], now: end - 1 });
      expect(await ask(expired.question)).toMatchObject({ outcome: "open" });
      vi.setSystemTime(end);
      await ended(expired, "expired");
      // A clock that goes back brings nothing back.
      vi.setSystemTime(end - 30_000);
      await ended(expired, "expired");
      const url = `${memberUrl(late)}/activate`;
      const current = { "if-match": (await capacity()).etag, ...keyed("late") };
      await unapproved(call("POST", url, { waitingId: expired.question.waitingId }, current));
      await unapproved(put(late, "admin"));
      expect(isMember(late)).toBe(false);

      purgeMachineData(app.db, end + 91 * DAY);
      expect(await ask(expired.question)).toEqual({ outcome: "unknown" });
      expect(app.db.select().from(teamApprovalReceipts).all()).toEqual([]);
    });

    it("counts the 90 days from when the end was recorded, not from when the approval ran out", async () => {
      const { question, approval } = await issue("late", await wait());
      // Nobody asked about the team in the meantime.
      const asked = Date.parse(approval.expiresAt) + 100 * DAY;
      vi.useFakeTimers({ toFake: ["Date"], now: asked });
      purgeMachineData(app.db);
      const evidence = await ask(question);
      expect(evidence).toMatchObject({ outcome: "unused", reason: "expired", endedAt: new Date(asked).toISOString() });
      purgeMachineData(app.db, asked + 90 * DAY);
      expect(await ask(question)).toEqual(evidence);
      purgeMachineData(app.db, asked + 90 * DAY + 1);
      expect(await ask(question)).toEqual({ outcome: "unknown" });
    });

    it("agrees with whichever came first when it is revoked and used at once", async () => {
      const { question, approval } = await issue("race", await wait());
      const headers = { ...writer, "if-match": (await openApprovals()).etag };
      const [revocation, addition] = await Promise.all([call("DELETE", `${approvalsUrl}/${approval.id}`, undefined, headers), put(late)]);
      const { outcome } = await ask(question);
      expect([
        [204, 409, "unused"],
        [412, 201, "used"],
      ]).toContainEqual([revocation.statusCode, addition.statusCode, outcome]);
      expect(isMember(late)).toBe(outcome === "used");
    });

    it("tells when a returning member became active again, not when they first joined", async () => {
      for (const disabled of [true, false]) app.db.update(users).set({ disabled }).where(eq(users.id, first)).run();
      const entry = await entryOf(first);
      const { question, approval } = await issue("return", entry);
      expect(approval).toEqual({
        id: opaque,
        waitingId: entry.id,
        kind: "membership",
        role: "member",
        accountId: first,
        approvedAt: expect.any(String),
        expiresAt: expect.any(String),
        activatedAt: null,
        episodeId: null,
      });
      check(await activate(entry), 200);
      const { members } = check(await call("GET", `${M}/teams/team/members?view=reconciliation`), 200);
      const { episodeId, joinedAt } = members.find((row: { accountId: string }) => row.accountId === first);
      const evidence = await ask(question);
      expect(evidence).toMatchObject({ outcome: "used", approvalId: approval.id, episodeId });
      expect(Date.parse(evidence.activatedAt)).toBeGreaterThanOrEqual(Date.parse(approval.approvedAt));
      expect(Date.parse(evidence.activatedAt)).toBeGreaterThan(Date.parse(joinedAt));
    });

    it("says unknown, never unused, about anything but exactly that approval, and only to the key that gave it", async () => {
      const entry = await wait();
      const unknown = { outcome: "unknown" };
      expect(await ask({ reference: "never-sent", ...approvalOf(entry) })).toEqual(unknown);
      check(await approve(entry, { role: "admin" }, { ...writer, ...keyed("refused") }), 404, "not_found");
      expect(await ask({ reference: "refused", ...approvalOf(entry), role: "admin" })).toEqual(unknown);

      const { question, approval } = await issue("mine", entry);
      const { etag } = await openApprovals();
      check(await call("DELETE", `${approvalsUrl}/${approval.id}`, undefined, { ...writer, "if-match": etag }), 204);
      // The default is part of the request, sent or not.
      expect(await ask({ ...question, validMinutes: 60 })).toMatchObject({ outcome: "unused", reason: "revoked" });
      for (const other of [{ reference: "yours" }, { waitingId: "other" }, { accountId: first }, { role: "admin" }, { validMinutes: 5 }]) {
        expect(await ask({ ...question, ...other })).toEqual(unknown);
      }
      expect(await ask({ reference: "mine", waitingId: entry.id, role: "member", invitationId: late })).toEqual(unknown);
      expect(await ask(question, await key({ kind: "team", id: "team" }))).toEqual(unknown);

      for (const wrong of [{ reference: undefined }, { reference: "not valid" }, { invitationId: "both" }, { keyId: "extra" }]) {
        check(await call("POST", evidenceUrl, { ...question, ...wrong }, writer), 400, "invalid_input");
      }
      const reader = await key({ kind: "team", id: "team" }, ["members:read", "members:write", "policy:read"]);
      check(await call("POST", evidenceUrl, question, reader), 403, "machine_action_not_allowed");
      check(await call("POST", evidenceUrl, question), 404, "not_found");
      check(await call("POST", evidenceUrl, question, await key({ kind: "team", id: "other" })), 404, "not_found");

      // After a restore, neither what had ended nor what was still open proves anything.
      const open = await issue("open", entry);
      app.db.run(sql`UPDATE sync_instance SET incarnation = lower(hex(randomblob(16))) WHERE id = 1`);
      for (const asked of [question, open.question]) expect(await ask(asked)).toEqual(unknown);
      app.db.delete(machineIdempotency).run();
      check(await approve(entry, {}, { ...writer, ...keyed("mine") }), 422, "idempotency_key_reused");
    });

    it("keeps one reference for one approval after the stored answer is gone and the key is rotated", async () => {
      const entry = await wait();
      const { question, approval } = await issue("once", entry);
      app.db.delete(machineIdempotency).run();
      check(await approve(entry, {}, { ...writer, ...keyed("once") }), 422, "idempotency_key_reused");

      const { id } = check(await call("GET", `${M}/instance`, undefined, writer), 200).key;
      const rotated = bearer(check(await admin.post(`/api/admin/machine-keys/${id}/rotate`, { overlapMinutes: 0 }), 200).secret);
      check(await call("POST", evidenceUrl, question, writer), 401, "machine_key_invalid");
      check(await approve(entry, {}, { ...rotated, ...keyed("once") }), 422, "idempotency_key_reused");
      expect(await ask(question, rotated)).toMatchObject({ outcome: "open", approvalId: approval.id });
      expect((await openApprovals()).approvals).toEqual([approval]);

      // Someone else's key has its own references.
      const other = await key({ kind: "team", id: "team" }, ["policy:write"]);
      const second = check(await approve(entry, {}, { ...other, ...keyed("once") }), 201).approval;
      expect(await ask(question, other)).toMatchObject({ outcome: "open", approvalId: second.id });
      expect(await ask(question, rotated)).toMatchObject({ outcome: "unused", reason: "superseded", approvalId: approval.id });
    });

    it("knows after a restore only what was used before the backup", async () => {
      const spent = await issue("spent", await wait());
      check(await put(late), 201);
      const used = await ask(spent.question);
      check(await call("DELETE", memberUrl(late)), 204);
      const revoked = await issue("revoked", await wait());
      const revocation = { ...writer, "if-match": (await openApprovals()).etag };
      check(await call("DELETE", `${approvalsUrl}/${revoked.approval.id}`, undefined, revocation), 204);

      await restoreAfter(async () => expect(await ask(revoked.question)).toMatchObject({ outcome: "unused", reason: "revoked" }));
      expect(await ask(revoked.question)).toEqual({ outcome: "unknown" });
      expect(await ask(spent.question)).toEqual(used);
    });

    it("refuses after a restore what was sent before it, and doesn't know what became of it", async () => {
      const entry = await wait();
      const { etag } = await capacity();
      const resend = () => call("POST", approvalsUrl, approvalOf(entry), { ...writer, ...keyed("lost"), "if-match": etag });
      const lost = { reference: "lost", ...approvalOf(entry) };
      await restoreAfter(async () => {
        check(await resend(), 201);
        check(await put(late), 201);
        expect(await ask(lost)).toMatchObject({ outcome: "used" });
      });
      // The team is as it was when this was sent, except for its revision. The person joined with it, which nobody here knows.
      check(await resend(), 412, "team_revision_conflict");
      expect((await capacity()).waiting).toEqual([entry]);
      expect(isMember(late)).toBe(false);
      expect(await ask(lost)).toEqual({ outcome: "unknown" });
      await unapproved(put(late));
      const { question } = await issue("after", entry);
      expect(await ask(question)).toMatchObject({ outcome: "open" });
    });
  });

  it("holds against writes that don't go through a route", async () => {
    await askForApproval();
    const insert = () => app.db.insert(teamMembers).values({ teamId: "team", userId: late, role: "member" }).run();
    expect(insert).toThrow(/team member approval required/);
    for (const disabled of [true, false]) app.db.update(users).set({ disabled }).where(eq(users.id, first)).run();
    const release = () => app.db.update(teamMembers).set({ waitingId: null, waitingSince: null }).where(eq(teamMembers.userId, first)).run();
    expect(release).toThrow(/team member approval required/);
    expect(await capacity()).toMatchObject({ active: 0, waiting: [{ kind: "membership", accountId: first }] });
  });
});

describe("which waiting requests are the same account's", () => {
  type Overlaps = { sameAccount: string[][]; unresolved: string[] };
  const none: Overlaps = { sameAccount: [], unresolved: [] };
  const overlapsUrl = (teamId?: string) => `${capacityUrl(teamId)}?view=overlaps`;
  let reader: Record<string, string>;
  let id: string;
  let other: string;
  let guest: Client;

  /** What the team's own key is told. Everything else in the answer is what any reader gets without asking for this. */
  async function overlaps(teamId?: string, headers = reader): Promise<Overlaps> {
    const response = await call("GET", overlapsUrl(teamId), undefined, headers);
    const { overlaps: told, ...rest } = check(response, 200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect({ ...rest, etag: etagOf(response) }).toEqual(await capacity(teamId));
    return told;
  }

  async function invite(role = "member", name = "invited", teamId?: string) {
    const response = await call("POST", invitesUrl(teamId), { email: `${name}@example.test`, role });
    expect([200, 201], response.body).toContain(response.statusCode);
  }
  async function accept(client: Client, teamId = "team") {
    const offers: { id: string; teamId: string; etag: string }[] = check(await client.get(browserInbox), 200).invitations;
    const { id: invitationId, etag } = offers.find((offer) => offer.teamId === teamId)!;
    return client.post(`${browserInbox}/accept`, { invitationId, consent: true }, { "if-match": etag });
  }
  const invitationOf = async (teamId?: string) => (await capacity(teamId)).waiting.find(({ kind }) => kind === "invitation")!;
  const additionOf = async (accountId: string, teamId?: string) => (await capacity(teamId)).waiting.find((entry) => entry.accountId === accountId)!;

  /** The same person waits twice: added directly, and with an invitation they accepted. */
  async function waitTwice(addedAs = "member", invitedAs = "member") {
    check(await put(id, addedAs), 409);
    await invite(invitedAs);
    check(await accept(guest), 409);
  }

  beforeEach(async () => {
    reader = await key({ kind: "team", id: "team" }, ["members:read", "members:match"]);
    id = person("invited");
    other = person("other");
    guest = signedIn(id);
    await verifyMailbox(guest, id, "invited");
    await setLimit(0);
  });

  it("is told only when asked for, and only to the team's own key that may match them", async () => {
    // An empty answer means that nobody waits twice. A server that can't tell leaves the field out instead.
    expect(await overlaps()).toEqual(none);
    await waitTwice();
    const plain = await call("GET", capacityUrl(), undefined, reader);
    expect(Object.keys(check(plain, 200))).toEqual(["limit", "active", "available", "waiting"]);
    expect(plain.json().waiting.map((entry: Entry) => Object.keys(entry))).toEqual([
      ["kind", "id", "accountId", "role", "since", "expiresAt"],
      ["kind", "id", "invitationId", "role", "since", "expiresAt"],
    ]);
    for (const query of ["view=", "view=reconciliation", "view=OVERLAPS", "view=overlaps&view=overlaps", "overlaps=true"]) {
      const response = await call("GET", `${capacityUrl()}?${query}`, undefined, reader);
      expect([response.statusCode, response.body, etagOf(response)]).toEqual([200, plain.body, etagOf(plain)]);
    }

    // An instance key reads the capacity of every team, but not this.
    expect((await call("GET", capacityUrl())).body).toBe(plain.body);
    check(await call("GET", overlapsUrl()), 404, "not_found");
    check(await call("GET", overlapsUrl(), undefined, await key({ kind: "team", id: "other" })), 404, "not_found");
    const writer = await key({ kind: "team", id: "team" }, ["members:write", "policy:read", "policy:write"]);
    check(await call("GET", overlapsUrl(), undefined, writer), 403, "machine_action_not_allowed");
    for (const client of [new Client(app), guest, admin]) check(await client.get(overlapsUrl()), 401, "machine_key_invalid");
    expect(machineEvents("member_capacity.overlaps_read")).toHaveLength(1);

    expect((await overlaps()).sameAccount).toHaveLength(1);
    const lines = machineEvents("member_capacity.overlaps_read");
    expect(lines.map(({ scopeKind, scopeId, targetId, details }) => [scopeKind, scopeId, targetId, details])).toEqual([
      ["team", "team", null, null],
      ["team", "team", null, null],
    ]);
    check(await call("DELETE", `${M}/key`, undefined, reader), 204);
    check(await call("GET", overlapsUrl(), undefined, reader), 401, "machine_key_invalid");
  });

  describe("the action it needs", () => {
    const own = { kind: "team", id: "team" } as const;
    type Issued = { id: string; actions: string[]; headers: Record<string, string> };
    const issued = (response: LightMyRequestResponse): Issued => {
      const { key: made, secret } = check(response, 200);
      return { id: made.id, actions: made.actions, headers: bearer(secret) };
    };
    const issueKey = async (actions: string[], scope: object = own) => issued(await admin.post("/api/admin/machine-keys", { name: "Fixture", scope, actions }));
    const rotate = async (of: Issued, overlapMinutes = 60) => issued(await admin.post(`/api/admin/machine-keys/${of.id}/rotate`, { overlapMinutes }));
    const ask = (from: Issued, url = overlapsUrl()) => call("GET", url, undefined, from.headers);
    const allButMatch = ["members", "groups", "policy"].flatMap((name) => [`${name}:read`, `${name}:write`]);
    allButMatch.push("usage:read", "backup:read", "backup:run", "audit:read");

    it("is needed besides reading members, and no other action stands in for it", async () => {
      await waitTwice();
      const { body } = await call("GET", capacityUrl());
      for (const from of [await issueKey(["members:read"]), await issueKey(allButMatch)]) {
        const refused = await ask(from);
        check(refused, 403, "machine_action_not_allowed");
        expect(Object.keys(refused.json()).sort()).toEqual(["error", "message"]);
        expect((await call("HEAD", overlapsUrl(), undefined, from.headers)).statusCode).toBe(403);
        // What such a key could read before is as it was.
        const plain = await ask(from, capacityUrl());
        expect([plain.statusCode, plain.body]).toEqual([200, body]);
        check(await ask(from, `${M}/teams/team/members`), 200);
      }
      expect((await call("HEAD", overlapsUrl(), undefined, reader)).statusCode).toBe(200);
      expect((await overlaps()).sameAccount).toHaveLength(1);
    });

    it("reads and changes nothing by itself", async () => {
      await waitTwice();
      const addition = await additionOf(id);
      const { invitationId } = await invitationOf();
      const before = await capacity();
      const { headers } = await issueKey(["members:match"]);
      const team = `${M}/teams/team`;
      const roster = [overlapsUrl(), capacityUrl(), `${team}/members`, `${team}/members?view=reconciliation`];
      const requests = [invitesUrl(), approvalsUrl, `${approvalsUrl}/any`];
      const others = ["groups", "policy", "policy/effective", "storage-allocations", "storage-usage", "usage", "audit"].map((name) => `${team}/${name}`);
      for (const url of [...roster, ...requests, ...others]) check(await call("GET", url, undefined, headers), 403, "machine_action_not_allowed");
      const write = { ...headers, "if-match": before.etag, ...keyed("match-only") };
      const writes: [string, string, object?][] = [
        ["PUT", memberUrl(id), { role: "admin" }],
        ["DELETE", memberUrl(id)],
        ["POST", `${memberUrl(id)}/activate`, { waitingId: addition.id }],
        ["POST", invitesUrl(), { email: "new@example.test", role: "member" }],
        ["DELETE", `${invitesUrl()}/${invitationId}`],
        ["POST", approvalsUrl, approvalOf(addition)],
        ["POST", evidenceUrl, { ...approvalOf(addition), reference: "any" }],
      ];
      for (const [method, url, body] of writes) check(await call(method, url, body, write), 403, "machine_action_not_allowed");
      expect(await capacity()).toEqual(before);
    });

    it("is only for the exact team's key, and only when it was selected", async () => {
      for (const scope of [{ kind: "instance" }, { kind: "account", id }]) {
        for (const actions of [["members:match"], ["usage:read", "members:match"]]) {
          check(await admin.post("/api/admin/machine-keys", { name: "Fixture", scope, actions }), 400, "invalid_input");
        }
      }
      expect((await issueKey(["members:read"])).actions).toEqual(["members:read"]);
      expect((await issueKey(allButMatch)).actions).toEqual(allButMatch);
      const both = await issueKey(["members:read", "members:match"]);
      expect(both.actions).toEqual(["members:read", "members:match"]);
      // The key can see for itself what it holds, and so can the instance's administrators.
      expect(check(await ask(both, `${M}/instance`), 200).key).toMatchObject({ id: both.id, scope: own, actions: both.actions });
      const logged = app.db.select().from(auditEvents).where(eq(auditEvents.action, "settings.changed")).all();
      expect(logged.map(({ details }) => details)).toContainEqual({ change: "machine_key_issued", scope: "team", scopeId: "team", actions: both.actions });

      // Not even a stored grant opens it to a key of the instance.
      const instance = await issueKey(["members:read"], { kind: "instance" });
      app.db.update(machineKeys).set({ actions: both.actions }).where(eq(machineKeys.id, instance.id)).run();
      check(await ask(instance), 404, "not_found");
      check(await ask(instance, capacityUrl()), 200);
    });

    it("is neither added nor lost by a rotation, and ends with the key", async () => {
      const [old, both] = [await issueKey(["members:read"]), await issueKey(["members:read", "members:match"])];
      const renewed = await rotate(old);
      expect(renewed.actions).toEqual(["members:read"]);
      check(await admin.post(`/api/admin/machine-keys/${old.id}/rotate`, { actions: both.actions }), 400, "invalid_input");
      for (const from of [old, renewed]) {
        check(await ask(from), 403, "machine_action_not_allowed");
        check(await ask(from, capacityUrl()), 200);
      }

      const second = await rotate(both);
      expect(second.actions).toEqual(both.actions);
      for (const from of [both, second]) expect(check(await ask(from), 200).overlaps).toEqual(none);
      const third = await rotate(second, 0);
      check(await ask(second), 401, "machine_key_invalid");
      check(await ask(third), 200);
      check(await admin.delete(`/api/admin/machine-keys/${third.id}`), 200);
      check(await ask(third), 401, "machine_key_invalid");
    });

    it("leaves a line for each answer and refusal, with the action that was missing and nobody's requests", async () => {
      await waitTwice();
      const both = await issueKey(["members:read", "members:match"]);
      const keys = [both, await issueKey(["members:read"]), await issueKey(["members:match"]), await issueKey(["members:read"], { kind: "instance" })];
      for (const from of keys) await ask(from);
      const { waiting } = await capacity();
      expect(waiting).toHaveLength(2);
      const lines = keys.map(({ id: keyId }) => app.db.select().from(machineAudit).where(eq(machineAudit.keyId, keyId)).all());
      expect(lines.map((of) => of.map(({ event, action, status, scopeKind }) => [event, action, status, scopeKind]))).toEqual([
        [["member_capacity.overlaps_read", "members:match", 200, "team"]],
        [["request.refused", "members:match", 403, "team"]],
        [["request.refused", "members:read", 403, "team"]],
        [["request.refused", null, 404, "instance"]],
      ]);
      for (const secret of [id, "@example.test", ...waiting.map((entry) => entry.id)]) expect(JSON.stringify(lines)).not.toContain(secret);
      expect(lines.flat().every(({ targetId, details }) => targetId === null && details === null)).toBe(true);
    });
  });

  it("groups one account's requests whatever their roles, and nobody else's", async () => {
    const third = person("third");
    const thirdClient = signedIn(third);
    await verifyMailbox(thirdClient, third, "third");
    await invite("admin");
    await invite("admin", "third");
    // Waiting with an invitation only: nothing tells whose it is.
    check(await accept(guest), 409);
    check(await accept(thirdClient), 409);
    expect(await overlaps()).toEqual(none);
    const { body } = await call("GET", overlapsUrl(), undefined, reader);
    for (const secret of [id, third, "@example.test", "Name of"]) expect(body).not.toContain(secret);

    // Someone else asks for the same role as the invitation, and the invited person for another one.
    check(await put(other, "admin"), 409);
    expect(await overlaps()).toEqual(none);
    check(await put(id, "member"), 409);
    const { sameAccount, unresolved } = await overlaps();
    expect(unresolved).toEqual([]);
    expect(sameAccount).toHaveLength(1);
    const { waiting } = await capacity();
    const grouped = waiting.filter((entry) => sameAccount[0]!.includes(entry.id));
    expect(grouped.map(({ kind, role }) => [kind, role])).toEqual([
      ["invitation", "admin"],
      ["addition", "member"],
    ]);
    // In the order of the waiting list, and with the invitation of this person rather than the other one.
    expect(sameAccount[0]).toEqual(grouped.map((entry) => entry.id));
    const invited = check(await call("GET", invitesUrl()), 200).invitations.find((row: { email: string }) => row.email === "invited@example.test");
    expect(grouped[0]!.invitationId).toBe(invited.id);

    check(await put(third), 409);
    expect((await overlaps()).sameAccount).toHaveLength(2);
    // Joining either way ends both requests of that person only.
    await setLimit(1);
    check(await accept(guest), 201);
    const left = await overlaps();
    expect(left).toEqual({ sameAccount: [expect.any(Array)], unresolved: [] });
    expect(left.sameAccount[0]).toContain((await additionOf(third)).id);
    expect(sameAccount[0]!.filter((entry) => JSON.stringify(left).includes(entry))).toEqual([]);
  });

  it("keeps teams apart, also for someone who waits twice in both", async () => {
    await setLimit(0, "other");
    await waitTwice();
    const elsewhere = await key({ kind: "team", id: "other" }, ["members:read", "members:match"]);
    check(await put(id, "member", {}, "other"), 409);
    // One request in each team is no overlap.
    expect(await overlaps("other", elsewhere)).toEqual(none);
    await invite("member", "invited", "other");
    check(await accept(guest, "other"), 409);
    const [here, there] = [await overlaps(), await overlaps("other", elsewhere)];
    expect([here.sameAccount[0], there.sameAccount[0]]).toEqual([expect.any(Array), expect.any(Array)]);
    expect(new Set([...here.sameAccount[0]!, ...there.sameAccount[0]!]).size).toBe(4);
    check(await call("GET", overlapsUrl(), undefined, elsewhere), 404, "not_found");
    check(await call("GET", overlapsUrl("other"), undefined, reader), 404, "not_found");
  });

  it("follows a changed role or offer, a withdrawal, a revocation and a disabled account, each at a new revision", async () => {
    const etags: string[] = [];
    const ended: string[] = [];
    let current: string[] = [];
    /** After a change, this many of the person's requests wait. An ID that ended never comes back. */
    const now = async (count: 0 | 1 | 2) => {
      const { waiting, etag } = await capacity();
      expect(etags).not.toContain(etag);
      etags.push(etag);
      const ids = waiting.map((entry) => entry.id);
      expect(ids).toHaveLength(count);
      ended.push(...current.filter((entry) => !ids.includes(entry)));
      expect(ids.filter((entry) => ended.includes(entry))).toEqual([]);
      expect(await overlaps()).toEqual({ sameAccount: count === 2 ? [ids] : [], unresolved: [] });
      current = ids;
    };
    await waitTwice();
    await now(2);
    const [addition, invitation] = [await additionOf(id), await invitationOf()];

    // Another role is another request, but still the same person's.
    check(await put(id, "admin"), 409);
    await now(2);
    expect(current).toContain(invitation.id);
    expect(current).not.toContain(addition.id);
    await invite("admin");
    await now(1);
    check(await accept(guest), 409);
    await now(2);

    check(await call("DELETE", memberUrl(id)), 204);
    await now(1);
    check(await put(id), 409);
    await now(2);
    check(await call("DELETE", `${invitesUrl()}/${invitation.invitationId}`), 204);
    await now(1);
    await invite();
    check(await accept(guest), 409);
    await now(2);

    check(await call("POST", `${M}/accounts/${id}/disable`), 200);
    await now(0);
    expect(ended).toHaveLength(6);
  });

  it("ends when either request runs out", async () => {
    await invite();
    check(await accept(guest), 409);
    const { expiresAt } = await invitationOf();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(expiresAt!) - DAY });
    check(await put(id), 409);
    const { etag } = await capacity();
    expect((await overlaps()).sameAccount).toHaveLength(1);
    vi.setSystemTime(Date.parse(expiresAt!));
    expect(await overlaps()).toEqual(none);
    const later = await capacity();
    expect(later.waiting).toMatchObject([{ kind: "addition", accountId: id }]);
    expect(later.etag).not.toBe(etag);
  });

  it("doesn't tie an offer to whoever had its address before", async () => {
    await waitTwice();
    expect((await overlaps()).sameAccount).toHaveLength(1);
    // The address moves to someone else, who accepts the same offer.
    check(await admin.patch(`/api/admin/users/${id}`, { email: "moved@example.test" }), 200);
    expect(await overlaps()).toEqual(none);
    const successor = signedIn(other);
    await verifyMailbox(successor, other, "invited");
    check(await accept(successor), 409);
    expect((await capacity()).waiting).toHaveLength(2);
    expect(await overlaps()).toEqual(none);
    check(await put(other), 409);
    const expected = (await capacity()).waiting.filter(({ accountId }) => accountId !== id).map((entry) => entry.id);
    expect(expected).toHaveLength(2);
    expect(await overlaps()).toEqual({ sameAccount: [expected], unresolved: [] });
  });

  it("says so when it doesn't know who accepted, without guessing from the address", async () => {
    await waitTwice();
    const before = await invitationOf();
    // As left by a server that didn't record the account yet, see team-access-migration.test.ts.
    app.db.update(teamInvitations).set({ waitingAccountId: null }).where(eq(teamInvitations.id, before.invitationId!)).run();
    expect(await overlaps()).toEqual({ sameAccount: [], unresolved: [before.id] });
    check(await accept(guest), 409);
    const after = await invitationOf();
    expect(after.id).not.toBe(before.id);
    expect(await overlaps()).toEqual({ sameAccount: [(await capacity()).waiting.map((entry) => entry.id)], unresolved: [] });
  });

  it("approves nothing: each request still needs its own approval, and the person their own acceptance", async () => {
    await setPolicy({ limits: { activeMembers: null }, features: { memberApproval: true } });
    await waitTwice();
    const told = await overlaps();
    expect(told.sameAccount).toHaveLength(1);
    const [addition, invitation] = [await additionOf(id), await invitationOf()];
    check(await approve(addition, {}, reader), 403, "machine_action_not_allowed");
    check(await approve({ ...addition, id: invitation.id }), 404, "not_found");
    const { approval } = check(await approve(addition), 201);
    // Approving changes the revision, not who waits. The other request isn't approved by it.
    expect(await overlaps()).toEqual(told);
    check(await accept(guest), 409, "team_member_limit");
    expect(isMember(id)).toBe(false);
    check(await activate(addition), 200);
    expect(await readApproval(approval.id)).toMatchObject({ accountId: id, activatedAt: expect.any(String) });
    expect(await overlaps()).toEqual(none);
  });

  it("survives a restart, and is read at a new revision in a restored copy", async () => {
    await waitTwice();
    const before = await overlaps();
    expect(before.sameAccount).toHaveLength(1);
    const { etag, waiting } = await capacity();
    await closeApp();
    app = await openApp();
    expect(await overlaps()).toEqual(before);
    expect((await capacity()).etag).toBe(etag);

    let later = "";
    await restoreAfter(async () => {
      check(await call("DELETE", memberUrl(id)), 204);
      check(await put(id, "admin"), 409);
      expect(await overlaps()).not.toEqual(before);
      later = (await capacity()).etag;
    });
    // The copy only knows the requests from before it was made. Nothing decided on an earlier snapshot goes through.
    expect(await overlaps()).toEqual(before);
    expect([etag, later]).not.toContain((await capacity()).etag);
    await setLimit(5);
    const addition = waiting.find(({ accountId }) => accountId === id)!;
    for (const stale of [etag, later]) check(await activate(addition, { etag: stale }), 412, "team_revision_conflict");
    expect(isMember(id)).toBe(false);
  });
});

it("asks for a place like anyone else once a staged account is activated", async () => {
  const smtp = { provider: "smtp", from: "nibloft@example.test", smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" } };
  check(await admin.put("/api/admin/mail", smtp), 200);
  await setLimit(0);
  const { account } = check(await call("POST", `${M}/accounts/staged`, { name: "Noor", email: "noor@example.test" }, keyed("stage")), 201);
  check(await put(account.id), 409, "account_disabled");
  expect((await capacity()).waiting).toEqual([]);
  check(await call("PATCH", `${M}/accounts/${account.id}/policy`, { features: { publicLinks: false } }, { "if-match": '"0"' }), 200);
  check(await call("POST", `${M}/accounts/${account.id}/activate`, { policyRevision: 1 }, keyed("activate")), 200);
  check(await put(account.id), 409, "team_member_limit");
  expect(isMember(account.id)).toBe(false);
});
