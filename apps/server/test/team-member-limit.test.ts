import path from "node:path";
import { LOCALES, mobileCatalogSnapshotSchema, tIn } from "@nibloft/shared";
import { and, eq, like } from "drizzle-orm";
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
  pagePermissions,
  pages,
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

type Entry = { kind: string; id: string; accountId?: string; invitationId?: string; role: string; since: string; expiresAt: string | null };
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
  return buildApp({ db: openDb(path.join(tempDir, "team.sqlite")), config, mailSender: async () => {} });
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

async function key(scope: { kind: "instance" } | { kind: "team"; id: string }) {
  const actions = ["members:read", "members:write", "policy:read", "policy:write", ...(scope.kind === "instance" ? ["accounts:write"] : [])];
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

async function setLimit(activeMembers: number | null, teamId = "team") {
  const policy = await call("GET", policyUrl(teamId));
  check(policy, 200);
  check(await call("PATCH", policyUrl(teamId), { limits: { activeMembers } }, { "if-match": etagOf(policy) }), 200);
}

/** Approves a waiting request the way a console does: with the snapshot it has just read. */
async function activate(entry: Pick<Entry, "id"> & { accountId?: string }, extra: { etag?: string; key?: string; teamId?: string } = {}) {
  const etag = extra.etag ?? (await capacity(extra.teamId)).etag;
  const headers = { "if-match": etag, ...keyed(extra.key ?? `activate-${entry.id}`) };
  return call("POST", `${memberUrl(entry.accountId!, extra.teamId)}/activate`, { waitingId: entry.id }, headers);
}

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

  it("ends the wait when the person is added directly", async () => {
    check(await accept(guest), 409);
    check(await put(id), 409);
    expect((await capacity()).waiting.map(({ kind }) => kind).sort()).toEqual(["addition", "invitation"]);
    await setLimit(2);
    check(await put(id), 201);
    expect(await capacity()).toMatchObject({ active: 2, waiting: [] });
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
