import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { machineKeys } from "../src/db/machine-schema.js";
import { auditEvents, machineAudit, machineIdempotency, teams } from "../src/db/schema.js";
import { ACTIONS_BY_SCOPE, MACHINE_ACTIONS, MADE_KEY_ACTIONS } from "../src/machine/actions.js";
import { MAX_MADE_KEYS_PER_TEAM } from "../src/machine/keys.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** Keys that an instance key makes for the teams it created (docs/API.md › Keys for a team you created). */

const M = "/api/machine/v1";
const K = "/api/admin/machine-keys";
const PARENT = ["teams:write", "team-keys:write"];

interface Made {
  key: { id: string; name: string; status: string; issuedBy?: string; rotatedFrom: string | null; expiresAt: string | null; actions: string[] };
  secret: string;
}

let app: FastifyInstance;
let admin: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
});
afterEach(async () => {
  await app.close();
});

async function issue(actions: string[], scope: object = { kind: "instance" }, by = admin): Promise<Made> {
  const res = await by.post(K, { name: "Provisioning", scope, actions });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

function call(secret: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.inject({ method: method as "GET", url: M + url, payload: body as object, headers: { authorization: `Bearer ${secret}`, ...headers } });
}

async function createTeam(secret: string, name = "Alpha"): Promise<string> {
  const res = await call(secret, "POST", "/teams", { name });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().team.id;
}

let reference = 0;
const once = (key = `ref-${++reference}`) => ({ "idempotency-key": key });
const ask = (secret: string, team: string, body: object = { name: "Members", actions: ["members:read"] }, headers = once()) =>
  call(secret, "POST", `/teams/${team}/keys`, body, headers);

async function make(secret: string, team: string, actions: string[] = ["members:read"]): Promise<Made> {
  const res = await ask(secret, team, { name: "Members", actions });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

const works = async (secret: string) => {
  const { statusCode } = await call(secret, "GET", "/instance");
  expect([200, 401]).toContain(statusCode);
  return statusCode === 200;
};
const change = (id: string, values: Partial<typeof machineKeys.$inferInsert>) => app.db.update(machineKeys).set(values).where(eq(machineKeys.id, id)).run();
const expire = (id: string) => change(id, { expiresAt: new Date(Date.now() - 1) });
const madeIn = (team: string) => app.db.select().from(machineKeys).where(eq(machineKeys.scopeId, team)).all();
const listed = async (id: string) => (await admin.get(K)).json().keys.find((k: { id: string }) => k.id === id);

function expectRefusal(res: Awaited<ReturnType<typeof call>>, status: number, error: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json().error).toBe(error);
}

describe("what an instance key may make", () => {
  it("gives a new team separate keys that reach only that team, with only their own actions", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const other = await createTeam(parent.secret, "Beta");

    const res = await ask(parent.secret, team, { name: " Members ", actions: ["members:read", "members:write", "members:read"], expiresInDays: 30 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const members = res.json() as Made;
    expect(members.secret).toMatch(/^nmk_/);
    expect(members.key).toMatchObject({
      name: "Members",
      scope: { kind: "team", id: team },
      actions: ["members:read", "members:write"],
      status: "active",
      createdBy: await admin.id(),
      issuedBy: parent.key.id,
      rotatedFrom: null,
    });
    const days = (new Date(members.key.expiresAt!).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    const settings = await make(parent.secret, team, ["policy:read", "policy:write", "usage:read"]);
    expect(settings.key.expiresAt).toBeNull();

    // Each does its own part, also on the routes that want a key of exactly this team.
    const account = await (await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" })).id();
    const on = { features: { memberApproval: true } };
    expect((await call(settings.secret, "PATCH", `/teams/${team}/policy`, on, { "if-match": '"0"' })).statusCode).toBe(200);
    expectRefusal(await call(members.secret, "PUT", `/teams/${team}/members/${account}`, { role: "member" }), 409, "team_member_limit");
    const capacity = await call(members.secret, "GET", `/teams/${team}/member-capacity`);
    const approval = { waitingId: capacity.json().waiting[0].id, accountId: account, role: "member" };
    const tag = { "if-match": capacity.headers.etag as string };
    // Whoever adds members can't approve them, nor can the parent itself.
    expectRefusal(await call(members.secret, "POST", `/teams/${team}/member-approvals`, approval, { ...tag, ...once() }), 403, "machine_action_not_allowed");
    expectRefusal(await call(parent.secret, "POST", `/teams/${team}/member-approvals`, approval, { ...tag, ...once() }), 404, "not_found");
    const approved = await call(settings.secret, "POST", `/teams/${team}/member-approvals`, approval, { ...tag, ...once() });
    expect(approved.statusCode, approved.body).toBe(201);
    expectRefusal(await call(settings.secret, "PUT", `/teams/${team}/members/${account}`, { role: "member" }), 403, "machine_action_not_allowed");
    expect((await call(members.secret, "PUT", `/teams/${team}/members/${account}`, { role: "member" })).statusCode).toBe(201);

    for (const { secret } of [members, settings]) {
      expect((await call(secret, "GET", `/teams/${other}/members`)).statusCode).toBe(404);
      expect((await call(secret, "GET", "/accounts")).statusCode).toBe(404);
      expect((await call(secret, "GET", "/instance/policy")).statusCode).toBe(404);
    }
  });

  it("refuses everything outside the fixed list of team actions", async () => {
    // Every team action except backups. A new action has to be added on purpose.
    expect([...MADE_KEY_ACTIONS]).toEqual(ACTIONS_BY_SCOPE.team.filter((action) => !action.startsWith("backup:")));
    expect(ACTIONS_BY_SCOPE.team).not.toContain("team-keys:write");
    expect(ACTIONS_BY_SCOPE.account).not.toContain("team-keys:write");

    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const refused = MACHINE_ACTIONS.filter((action) => !(MADE_KEY_ACTIONS as readonly string[]).includes(action));
    expect(refused).toEqual(expect.arrayContaining(["teams:write", "team-keys:write", "backup:run", "backup:read", "accounts:write"]));
    for (const action of refused) expectRefusal(await ask(parent.secret, team, { name: "x", actions: ["members:read", action] }), 400, "invalid_input");
    for (const body of [
      { name: "x", actions: [] },
      { name: " ", actions: ["members:read"] },
      { name: "x", actions: ["members:read"], expiresInDays: 0 },
      { name: "x", actions: ["members:read"], scope: { kind: "instance" } },
      { name: "x", actions: ["members:read"], scope: { kind: "account", id: await admin.id() } },
    ]) {
      expectRefusal(await ask(parent.secret, team, body), 400, "invalid_input");
    }
    expect(madeIn(team)).toHaveLength(0);
    expect((await make(parent.secret, team, [...MADE_KEY_ACTIONS])).key.actions).toEqual([...MADE_KEY_ACTIONS]);
  });

  it("needs the action of its own, which only an instance key can have", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    // An existing key with every other action can do no more than before.
    const all = await issue(ACTIONS_BY_SCOPE.instance.filter((action) => action !== "team-keys:write"));
    const own = await createTeam(all.secret, "Own");
    const child = await make(parent.secret, team, [...MADE_KEY_ACTIONS]);
    for (const [secret, id] of [
      [all.secret, own],
      [child.secret, team],
    ] as const) {
      const key = `/teams/${id}/keys/${child.key.id}`;
      expectRefusal(await ask(secret, id), 403, "machine_action_not_allowed");
      expectRefusal(await call(secret, "GET", `/teams/${id}/keys`), 403, "machine_action_not_allowed");
      expectRefusal(await call(secret, "POST", `${key}/rotate`, {}, once()), 403, "machine_action_not_allowed");
      expectRefusal(await call(secret, "DELETE", key), 403, "machine_action_not_allowed");
    }
    for (const scope of [
      { kind: "team", id: team },
      { kind: "account", id: await admin.id() },
    ]) {
      expect((await admin.post(K, { name: "x", scope, actions: ["team-keys:write"] })).statusCode).toBe(400);
    }
  });

  it("answers 404 for a team it didn't create, as for one that doesn't exist", async () => {
    const parent = await issue(PARENT);
    const stranger = await issue(PARENT);
    const theirs = await createTeam(stranger.secret);
    const { key } = await make(stranger.secret, theirs);
    // A team from before the creator was recorded, or made in another way.
    app.db.insert(teams).values({ id: "older", name: "Older" }).run();
    for (const team of [theirs, "older", "nope"]) {
      expectRefusal(await ask(parent.secret, team), 404, "not_found");
      expectRefusal(await call(parent.secret, "GET", `/teams/${team}/keys`), 404, "not_found");
      expectRefusal(await call(parent.secret, "POST", `/teams/${team}/keys/${key.id}/rotate`, {}, once()), 404, "not_found");
      expectRefusal(await call(parent.secret, "DELETE", `/teams/${team}/keys/${key.id}`), 404, "not_found");
    }
    // Nor does the right team lead to a key of another one, or to one that an administrator issued.
    const mine = await createTeam(parent.secret, "Mine");
    const byHand = await issue(["members:read"], { kind: "team", id: mine });
    expect(byHand.key).not.toHaveProperty("issuedBy");
    for (const id of [key.id, byHand.key.id, parent.key.id, "nope"]) {
      expectRefusal(await call(parent.secret, "DELETE", `/teams/${mine}/keys/${id}`), 404, "not_found");
      expectRefusal(await call(parent.secret, "POST", `/teams/${mine}/keys/${id}/rotate`, {}, once()), 404, "not_found");
    }
    expect((await call(parent.secret, "GET", `/teams/${mine}/keys`)).json()).toEqual({ keys: [] });
    expect(await works(byHand.secret)).toBe(true);
  });
});

describe("the key it came from", () => {
  it("takes its team keys with it when it is revoked, by an administrator or itself, or expires", async () => {
    for (const end of ["administrator", "itself", "expiry"]) {
      const parent = await issue(PARENT);
      const child = await make(parent.secret, await createTeam(parent.secret));
      expect(await works(child.secret)).toBe(true);
      if (end === "administrator") expect((await admin.delete(`${K}/${parent.key.id}`)).statusCode).toBe(200);
      else if (end === "itself") expect((await call(parent.secret, "DELETE", "/key")).statusCode).toBe(204);
      else expire(parent.key.id);
      expect(await works(child.secret), end).toBe(false);
      // The administration doesn't show it as active, and can't bring it back by rotating it.
      expect(await listed(child.key.id)).toMatchObject({ status: "revoked", revokedAt: null, issuedBy: parent.key.id });
      expect((await admin.post(`${K}/${child.key.id}/rotate`, {})).statusCode).toBe(404);
    }
  });

  it("can be rotated without losing its teams, also with none of the overlap left", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const child = await make(parent.secret, team);
    const next: Made = (await admin.post(`${K}/${parent.key.id}/rotate`, { overlapMinutes: 60 })).json();
    // Both keys of the line manage the same team keys during the overlap.
    const during = await make(parent.secret, team);
    expect((await call(next.secret, "GET", `/teams/${team}/keys`)).json().keys.map((k: { id: string }) => k.id)).toEqual(
      expect.arrayContaining([child.key.id, during.key.id]),
    );
    expire(parent.key.id);
    expect(await works(parent.secret)).toBe(false);
    for (const { secret, key } of [child, during]) {
      expect(await works(secret)).toBe(true);
      expect((await listed(key.id)).status).toBe("active");
    }
    const last: Made = (await admin.post(`${K}/${next.key.id}/rotate`, { overlapMinutes: 0 })).json();
    expect(await works(child.secret)).toBe(true);
    expect((await call(last.secret, "DELETE", `/teams/${team}/keys/${during.key.id}`)).statusCode).toBe(204);
    // The end of the line is the end of what it made, whichever key of it did.
    await admin.delete(`${K}/${last.key.id}`);
    expect(await works(child.secret)).toBe(false);
  });

  it("needs an active administrator, and one who rotates it takes over", async () => {
    const ada = await inviteUser(app, admin, { name: "Ada", email: "ada@example.com", password: "motdepasse-ada" });
    const adaId = await ada.id();
    const role = (to: string) => admin.patch(`/api/admin/users/${adaId}`, { role: to });
    await role("admin");
    const parent = await issue(PARENT, { kind: "instance" }, ada);
    const child = await make(parent.secret, await createTeam(parent.secret));
    await role("member");
    expect(await works(parent.secret)).toBe(false);
    expect(await works(child.secret)).toBe(false);
    await role("admin");
    expect(await works(child.secret)).toBe(true);
    await admin.post(`${K}/${parent.key.id}/rotate`, { overlapMinutes: 60 });
    await role("member");
    expect(await works(parent.secret)).toBe(false);
    expect(await works(child.secret)).toBe(true);
  });

  it("still answers for a team key that an administrator rotated", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const child = await make(parent.secret, team);
    const next: Made = (await admin.post(`${K}/${child.key.id}/rotate`, { overlapMinutes: 0 })).json();
    expect(next.key).toMatchObject({ issuedBy: parent.key.id, rotatedFrom: child.key.id });
    expect(await works(next.secret)).toBe(true);
    await admin.delete(`${K}/${parent.key.id}`);
    expect(await works(next.secret)).toBe(false);
  });
});

describe("rotating and revoking a team key", () => {
  it("replaces it with the same actions, and ends it at once", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const child = await make(parent.secret, team, ["policy:read", "policy:write"]);
    const path = `/teams/${team}/keys/${child.key.id}`;
    expectRefusal(await call(parent.secret, "POST", `${path}/rotate`, { actions: ["members:read"] }, once()), 400, "invalid_input");
    const res = await call(parent.secret, "POST", `${path}/rotate`, { overlapMinutes: 5, expiresInDays: 7 }, once("rotate-1"));
    expect(res.statusCode, res.body).toBe(201);
    const next = res.json() as Made;
    expect(next.key).toMatchObject({ actions: ["policy:read", "policy:write"], issuedBy: parent.key.id, rotatedFrom: child.key.id });
    expect(await works(child.secret)).toBe(true);
    expect(await works(next.secret)).toBe(true);
    const again = await call(parent.secret, "POST", `${path}/rotate`, { overlapMinutes: 5, expiresInDays: 7 }, once("rotate-1"));
    expect(again.json()).toEqual({ key: next.key, secret: null });
    expect(madeIn(team)).toHaveLength(2);

    expect((await call(parent.secret, "DELETE", path)).statusCode).toBe(204);
    expect(await works(child.secret)).toBe(false);
    expect(await works(next.secret)).toBe(true);
    expectRefusal(await call(parent.secret, "DELETE", path), 404, "not_found");
    expectRefusal(await call(parent.secret, "POST", `${path}/rotate`, {}, once()), 404, "not_found");
    expect((await call(parent.secret, "GET", `/teams/${team}/keys`)).json().keys.map((k: { id: string }) => k.id)).toEqual([next.key.id]);
    // An administrator can end one like any other key.
    expect((await admin.delete(`${K}/${next.key.id}`)).json().key.status).toBe("revoked");
    expect(await works(next.secret)).toBe(false);
  });
});

describe("a lost answer", () => {
  it("is repeated without the secret, which is stored nowhere", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const body = { name: "Members", actions: ["members:read"] };
    expectRefusal(await call(parent.secret, "POST", `/teams/${team}/keys`, body), 428, "idempotency_key_required");
    const first = await ask(parent.secret, team, body, once("setup-1"));
    const { key, secret } = first.json() as Made;
    const again = await ask(parent.secret, team, body, once("setup-1"));
    expect(again.statusCode).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json()).toEqual({ key, secret: null });
    expect(madeIn(team)).toHaveLength(1);
    expectRefusal(await ask(parent.secret, team, { ...body, actions: ["members:write"] }, once("setup-1")), 422, "idempotency_key_reused");
    for (const table of [machineKeys, machineIdempotency, machineAudit, auditEvents]) {
      expect(JSON.stringify(app.db.select().from(table).all())).not.toContain(secret);
    }
    // The caller ends the key it never got and makes another.
    expect((await call(parent.secret, "DELETE", `/teams/${team}/keys/${key.id}`)).statusCode).toBe(204);
    expect(await works((await make(parent.secret, team)).secret)).toBe(true);
  });

  it("isn't repeated to a key that has ended", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    await ask(parent.secret, team, undefined, once("setup-1"));
    await admin.delete(`${K}/${parent.key.id}`);
    expectRefusal(await ask(parent.secret, team, undefined, once("setup-1")), 401, "machine_key_invalid");
  });
});

describe("limits", () => {
  it("keeps a small number of active keys per team, also for calls at the same time and rotations", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const same = await Promise.all([1, 2, 3].map(() => ask(parent.secret, team, undefined, once("same"))));
    expect(same.filter((res) => res.json().secret)).toHaveLength(1);
    expect(madeIn(team)).toHaveLength(1);

    const results = await Promise.all(Array.from({ length: MAX_MADE_KEYS_PER_TEAM + 2 }, () => ask(parent.secret, team)));
    expect(results.filter((res) => res.statusCode === 201)).toHaveLength(MAX_MADE_KEYS_PER_TEAM - 1);
    for (const res of results.filter((r) => r.statusCode !== 201)) expectRefusal(res, 409, "team_key_limit");
    expect(madeIn(team)).toHaveLength(MAX_MADE_KEYS_PER_TEAM);

    // An overlap needs a place of its own. The refused rotation leaves the old key as it was.
    const [first, second] = madeIn(team);
    const rotate = (id: string, overlapMinutes: number) => call(parent.secret, "POST", `/teams/${team}/keys/${id}/rotate`, { overlapMinutes }, once());
    expectRefusal(await rotate(first!.id, 60), 409, "team_key_limit");
    expect(madeIn(team).find(({ id }) => id === first!.id)!.expiresAt).toBeNull();
    expect((await rotate(first!.id, 0)).statusCode).toBe(201);
    // One that ended makes room, and neither other teams nor an administrator's keys count.
    expectRefusal(await ask(parent.secret, team), 409, "team_key_limit");
    await issue(["members:read"], { kind: "team", id: team });
    await make(parent.secret, await createTeam(parent.secret, "Beta"));
    expire(second!.id);
    await make(parent.secret, team);
  });
});

describe("the logs", () => {
  it("name the key it came from, the team, the actions and the expiry, never the secret", async () => {
    const parent = await issue(PARENT);
    const team = await createTeam(parent.secret);
    const body = { name: "Members", actions: ["members:read"], expiresInDays: 30 };
    const made = (await ask(parent.secret, team, body, once("log-1"))).json() as Made;
    const next = (await call(parent.secret, "POST", `/teams/${team}/keys/${made.key.id}/rotate`, { overlapMinutes: 5 }, once())).json() as Made;
    await call(parent.secret, "DELETE", `/teams/${team}/keys/${next.key.id}`);

    const lines = app.db
      .select()
      .from(machineAudit)
      .where(inArray(machineAudit.event, ["team_key.issued", "team_key.rotated", "team_key.revoked"]))
      .all();
    const shared = { keyId: parent.key.id, scopeKind: "team", scopeId: team, action: "team-keys:write", targetType: "key" };
    expect(lines).toHaveLength(3);
    expect(lines.find((l) => l.event === "team_key.issued")).toMatchObject({
      ...shared,
      targetId: made.key.id,
      idempotencyKey: "log-1",
      details: { actions: ["members:read"], expiresAt: made.key.expiresAt },
    });
    expect(lines.find((l) => l.event === "team_key.rotated")).toMatchObject({
      ...shared,
      targetId: next.key.id,
      details: { previousKeyId: made.key.id, overlapMinutes: 5, actions: ["members:read"], expiresAt: null },
    });
    expect(lines.find((l) => l.event === "team_key.revoked")).toMatchObject({ ...shared, targetId: next.key.id });

    const activity = app.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "settings.changed"))
      .all()
      .filter((e) => (e.details as { machineKeyId?: string }).machineKeyId === parent.key.id);
    expect(activity.map((e) => (e.details as { change: string }).change).sort()).toEqual(["machine_key_issued", "machine_key_revoked", "machine_key_rotated"]);
    const all = JSON.stringify([app.db.select().from(machineAudit).all(), app.db.select().from(auditEvents).all()]);
    for (const { secret } of [parent, made, next]) expect(all).not.toContain(secret);
  });
});
