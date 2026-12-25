import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { auditEvents, machineAudit, machineIdempotency, machineKeys, passwordResets, sessions, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { usageReport, periodOf } from "../src/machine/usage.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { signInDevice } from "./mobile-session-helpers.js";

const SMTP = { provider: "smtp", from: "nibloft@example.com", smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "" } };
const M = "/api/machine/v1";
const K = "/api/admin/machine-keys";

let app: FastifyInstance;
let admin: Client;
let mails: { to: string; subject: string; text: string }[];

beforeEach(async () => {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail) });
  admin = await setupAdmin(app);
});

afterEach(async () => {
  await app.close();
});

type Scope = { kind: "instance" } | { kind: "team" | "account"; id: string };

async function issue(scope: Scope, actions: string[], name = "Console") {
  const res = await admin.post(K, { name, scope, actions });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  return res.json() as { secret: string; key: { id: string; prefix: string } };
}

function call(secret: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method: method as "GET",
    url,
    payload: body as object,
    headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...headers },
  });
}

async function personalToken(readOnly: boolean): Promise<string> {
  const res = await admin.post("/api/tokens", { name: "Script", workspaceIds: [await admin.personalWorkspace()], readOnly, expiresInDays: null });
  expect(res.statusCode, res.body).toBe(200);
  const token = res.json().token as string;
  // It works where personal tokens do.
  expect((await call(token, "GET", "/api/auth/me")).statusCode).toBe(200);
  return token;
}

const ALL = ["accounts:read", "accounts:write", "teams:write", "members:read", "members:write", "policy:read", "policy:write", "usage:read", "audit:read"];

describe("machine keys", () => {
  it("sends no-store for key metadata, activity, secrets and refusals", async () => {
    const { secret, key } = await issue({ kind: "instance" }, ["policy:read", "audit:read"]);
    const policy = await call(secret, "GET", `${M}/instance/policy`);
    const audit = await call(secret, "GET", `${M}/instance/audit`);
    const rotated = await admin.post(`${K}/${key.id}/rotate`, { overlapMinutes: 5 });
    expect(rotated.json().secret).toMatch(/^nmk_/);

    const cases = [
      [policy, 200],
      [audit, 200],
      [await admin.get(K), 200],
      [await admin.request("HEAD", K), 200],
      [await admin.get(`${K}/audit?keyId=${key.id}`), 200],
      [rotated, 200],
      [await admin.delete(`${K}/${key.id}`), 200],
      [await call(rotated.json().secret, "DELETE", `${M}/key`), 204],
      [await admin.get(`${K}/audit?limit=0`), 400],
      [await call(null, "GET", `${K}/audit`), 401],
      [await call("invalid", "GET", K), 401],
      [await call(secret, "GET", `${M}/instance/policy`), 401],
      [await admin.post(K, {}, { origin: "https://other.example.test" }), 403],
      [await call(secret, "DELETE", `${M}/key`, undefined, { origin: "https://other.example.test" }), 403],
      [await admin.post(`${K}/missing/rotate`), 404],
    ] as const;
    for (const [res, status] of cases) {
      expect(res.statusCode, res.body).toBe(status);
      expect(res.headers["cache-control"], res.body).toBe("no-store");
    }
  });

  it("are issued by administrators only, shown once and stored as a hash", async () => {
    const { secret, key } = await issue({ kind: "instance" }, ["policy:read"]);
    expect(secret).toMatch(/^nmk_[A-Za-z0-9_-]{40,}$/);
    expect(key.prefix).toBe(secret.slice(0, 10));
    const listed = (await admin.get("/api/admin/machine-keys")).json();
    expect(listed.keys).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(secret);
    const row = app.db.select().from(machineKeys).get()!;
    expect(row.tokenHash).toBe(createHash("sha256").update(secret).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(secret);
    // Logged in the instance's activity log, without the secret.
    const line = app.db.select().from(auditEvents).where(eq(auditEvents.action, "settings.changed")).get()!;
    expect(line.details).toMatchObject({ change: "machine_key_issued", scope: "instance", actions: ["policy:read"] });
    expect(JSON.stringify(line)).not.toContain(secret);

    const member = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    expect((await member.post("/api/admin/machine-keys", { name: "x", scope: { kind: "instance" }, actions: ["policy:read"] })).statusCode).toBe(403);
    expect((await member.get("/api/admin/machine-keys")).statusCode).toBe(403);
    // Not with a personal token either, even an administrator's.
    const token = await personalToken(false);
    const viaToken = await call(token, "POST", "/api/admin/machine-keys", { name: "x", scope: { kind: "instance" }, actions: ["policy:read"] });
    expect(viaToken.statusCode).toBe(403);
  });

  it("grant only actions a key of that scope may hold, on teams and accounts that exist", async () => {
    const team = await makeTeam("Alpha");
    const bad = await admin.post("/api/admin/machine-keys", { name: "t", scope: { kind: "team", id: team }, actions: ["teams:write"] });
    expect(bad.statusCode).toBe(400);
    const noId = await admin.post("/api/admin/machine-keys", { name: "t", scope: { kind: "team" }, actions: ["members:read"] });
    expect(noId.statusCode).toBe(400);
    const missing = await admin.post("/api/admin/machine-keys", { name: "t", scope: { kind: "team", id: "nope" }, actions: ["policy:write"] });
    expect(missing.statusCode).toBe(404);
    const account = await admin.post("/api/admin/machine-keys", { name: "a", scope: { kind: "account", id: await admin.id() }, actions: ["members:write"] });
    expect(account.statusCode).toBe(400);
  });

  it("are refused without a key, with cookies or personal tokens, and outside the machine API", async () => {
    const { secret } = await issue({ kind: "instance" }, ["policy:read"]);
    expect((await call(null, "GET", `${M}/instance`)).statusCode).toBe(401);
    // The administrator's session cookie means nothing here.
    expect((await admin.get(`${M}/instance`)).statusCode).toBe(401);
    const token = await personalToken(true);
    const viaToken = await call(token, "GET", `${M}/instance`);
    expect(viaToken.statusCode).toBe(401);
    expect(viaToken.json().error).toBe("machine_key_invalid");
    // And a machine key opens nothing else.
    expect((await call(secret, "GET", "/api/auth/me")).statusCode).toBe(401);
    expect((await call(secret, "GET", "/api/admin/users")).statusCode).toBe(401);
  });

  it("describe the instance they are bound to, and stop working on another instance", async () => {
    const { secret, key } = await issue({ kind: "instance" }, ["policy:read"]);
    const res = await call(secret, "GET", `${M}/instance`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ api: { version: 1 }, key: { id: key.id, scope: { kind: "instance", id: null }, actions: ["policy:read"], status: "active" } });
    expect(body.instanceId).toMatch(/^[0-9a-f]{32}$/);
    expect(body.version).toBeTruthy();
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(body)).not.toContain(secret);

    // The database copied to another instance: the key doesn't come along.
    app.db.run(sql`UPDATE mobile_instance SET instance_id = ${"f".repeat(32)} WHERE id = 1`);
    expect((await call(secret, "GET", `${M}/instance`)).statusCode).toBe(401);
  });

  it("are revoked at once, by an administrator or by themselves", async () => {
    const a = await issue({ kind: "instance" }, ["policy:read"]);
    const b = await issue({ kind: "instance" }, ["policy:read"], "Other");
    expect((await call(a.secret, "GET", `${M}/instance/policy`)).statusCode).toBe(200);
    expect((await admin.delete(`/api/admin/machine-keys/${a.key.id}`)).json().key.status).toBe("revoked");
    expect((await call(a.secret, "GET", `${M}/instance/policy`)).statusCode).toBe(401);

    expect((await call(b.secret, "DELETE", `${M}/key`)).statusCode).toBe(204);
    expect((await call(b.secret, "GET", `${M}/instance`)).statusCode).toBe(401);
    const row = app.db.select().from(machineKeys).where(eq(machineKeys.id, b.key.id)).get()!;
    expect(row.revokedBy).toBe("self");
    expect(
      app.db
        .select()
        .from(machineAudit)
        .where(eq(machineAudit.keyId, b.key.id))
        .all()
        .map((l) => l.event),
    ).toContain("key.revoked");
  });

  it("rotate with a short overlap, or none", async () => {
    const scope = { kind: "team" as const, id: await makeTeam("Alpha") };
    const old = await issue(scope, ["policy:read"]);
    const res = await admin.post(`/api/admin/machine-keys/${old.key.id}/rotate`, { overlapMinutes: 5 });
    expect(res.statusCode, res.body).toBe(200);
    const next = res.json();
    expect(next.secret).not.toBe(old.secret);
    expect(next.key).toMatchObject({ rotatedFrom: old.key.id, scope, actions: ["policy:read"] });
    const denied = await call(next.secret, "PATCH", `${M}/teams/${scope.id}/policy`, { limits: { storageBytes: 1 } }, { "if-match": '"0"' });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("machine_action_not_allowed");
    // Both work during the overlap.
    expect((await call(old.secret, "GET", `${M}/instance`)).statusCode).toBe(200);
    expect((await call(next.secret, "GET", `${M}/instance`)).statusCode).toBe(200);
    // Once the overlap is over, only the new one.
    app.db
      .update(machineKeys)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(machineKeys.id, old.key.id))
      .run();
    expect((await call(old.secret, "GET", `${M}/instance`)).statusCode).toBe(401);
    expect((await admin.post(`/api/admin/machine-keys/${old.key.id}/rotate`, {})).statusCode).toBe(404);

    const again = await admin.post(`/api/admin/machine-keys/${next.key.id}/rotate`, { overlapMinutes: 0 });
    expect((await call(next.secret, "GET", `${M}/instance`)).statusCode).toBe(401);
    expect((await call(again.json().secret, "GET", `${M}/instance`)).statusCode).toBe(200);
  });

  it("stop working when their issuer is no longer an active administrator", async () => {
    const other = await inviteUser(app, admin, { name: "Ada", email: "ada@example.com", password: "motdepasse-ada" });
    const adaId = await other.id();
    await admin.patch(`/api/admin/users/${adaId}`, { role: "admin" });
    const res = await other.post("/api/admin/machine-keys", { name: "Ada's", scope: { kind: "instance" }, actions: ["policy:read"] });
    const secret = res.json().secret;
    expect((await call(secret, "GET", `${M}/instance`)).statusCode).toBe(200);
    await admin.patch(`/api/admin/users/${adaId}`, { role: "member" });
    expect((await call(secret, "GET", `${M}/instance`)).statusCode).toBe(401);
  });
});

async function makeTeam(name: string, ownerId?: string): Promise<string> {
  const { secret } = await issue({ kind: "instance" }, ["teams:write"], `setup-${name}`);
  const res = await call(secret, "POST", `${M}/teams`, { name, ...(ownerId ? { ownerId } : {}) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().team.id;
}

describe("scopes and actions", () => {
  it("keep a key to its own actions and resources; others look like they don't exist", async () => {
    const alpha = await makeTeam("Alpha");
    const beta = await makeTeam("Beta");
    const { secret } = await issue({ kind: "team", id: alpha }, ["members:read", "policy:read"]);
    expect((await call(secret, "GET", `${M}/teams/${alpha}/policy`)).statusCode).toBe(200);
    expect((await call(secret, "GET", `${M}/teams/${alpha}/members`)).statusCode).toBe(200);
    // Another team, the instance, accounts: not found.
    expect((await call(secret, "GET", `${M}/teams/${beta}/policy`)).statusCode).toBe(404);
    expect((await call(secret, "GET", `${M}/teams/does-not-exist/policy`)).statusCode).toBe(404);
    expect((await call(secret, "GET", `${M}/instance/policy`)).statusCode).toBe(404);
    expect((await call(secret, "GET", `${M}/accounts`)).statusCode).toBe(404);
    // Its own team, an action it wasn't given: refused.
    const refused = await call(secret, "GET", `${M}/teams/${alpha}/usage`);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("machine_action_not_allowed");
  });

  it("let an account key read only its own account", async () => {
    const me = await admin.id();
    const mia = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const { secret } = await issue({ kind: "account", id: me }, ["usage:read", "policy:read"]);
    expect((await call(secret, "GET", `${M}/accounts/${me}/usage`)).statusCode).toBe(200);
    expect((await call(secret, "GET", `${M}/accounts/${await mia.id()}/usage`)).statusCode).toBe(404);
    expect((await call(secret, "PATCH", `${M}/accounts/${me}/policy`, { limits: { storageBytes: 1 } }, { "if-match": '"0"' })).statusCode).toBe(403);
  });
});

describe("policy", () => {
  it.each(["team", "account"] as const)("limits a %s policy writer to its own policy and explicit actions", async (kind) => {
    const member = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const accountId = await member.id();
    const teamId = await makeTeam("Alpha", accountId);
    const id = kind === "team" ? teamId : accountId;
    const otherId = kind === "team" ? await makeTeam("Beta") : await admin.id();
    const collection = kind === "team" ? "teams" : "accounts";
    const otherKindPath = kind === "team" ? `accounts/${accountId}` : `teams/${teamId}`;
    const url = `${M}/${collection}/${id}/policy`;
    const scope = { kind, id };
    const headers = { "if-match": '"0"' };
    const ceiling = { limits: { storageBytes: 100 }, features: { publicLinks: false } };
    const patch = { limits: { storageBytes: 200 }, features: { publicLinks: true } };
    const instance = await issue({ kind: "instance" }, ["policy:read", "policy:write"]);
    expect((await call(instance.secret, "PATCH", `${M}/instance/policy`, ceiling, headers)).statusCode).toBe(200);

    const reader = await issue(scope, ["policy:read"]);
    const writer = await issue(scope, ["policy:write"]);
    expect((await call(writer.secret, "POST", K, { name: "Another writer", scope, actions: ["policy:write"] })).statusCode).toBe(401);
    const denied = await call(reader.secret, "PATCH", url, patch, headers);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("machine_action_not_allowed");
    const readDenied = await call(writer.secret, "GET", url);
    expect(readDenied.statusCode).toBe(403);
    expect(readDenied.json().error).toBe("machine_action_not_allowed");

    expect((await call(writer.secret, "PATCH", url, patch)).statusCode).toBe(428);
    const retryHeaders = { ...headers, "idempotency-key": "scoped-policy" };
    const updated = await call(writer.secret, "PATCH", url, patch, retryHeaders);
    expect(updated.statusCode).toBe(200);
    expect(updated.headers.etag).toBe('"1"');
    expect(updated.json()).toEqual({ revision: 1, ...patch });

    const replay = await call(writer.secret, "PATCH", url, patch, retryHeaders);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.headers.etag).toBe(updated.headers.etag);
    expect(replay.json()).toEqual(updated.json());
    const stale = await call(writer.secret, "PATCH", url, patch, headers);
    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ error: "policy_revision_conflict", revision: 1 });

    const missing = await call(writer.secret, "PATCH", `${M}/${collection}/missing/policy`, patch, retryHeaders);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("not_found");
    for (const resource of [`${collection}/${otherId}`, otherKindPath, "instance"]) {
      const outside = await call(writer.secret, "PATCH", `${M}/${resource}/policy`, patch, retryHeaders);
      expect(outside.statusCode).toBe(404);
      expect(outside.json()).toEqual(missing.json());
    }

    expect((await call(reader.secret, "GET", url)).json()).toEqual(updated.json());
    expect((await call(reader.secret, "GET", `${url}/effective`)).json()).toEqual({ revision: 1, ...ceiling });
    expect((await call(instance.secret, "GET", `${M}/instance/policy`)).json()).toEqual({ revision: 1, ...ceiling });
    const entries = app.db.select().from(machineAudit).where(eq(machineAudit.keyId, writer.key.id)).all();
    expect(entries.filter((entry) => entry.event === "policy.updated")).toEqual([
      expect.objectContaining({ action: "policy:write", scopeKind: kind, scopeId: id, targetId: id, status: 200 }),
    ]);

    const rotation = await admin.post(`${K}/${writer.key.id}/rotate`, { overlapMinutes: 0 });
    expect(rotation.statusCode).toBe(200);
    expect(rotation.json().key).toMatchObject({ scope, actions: ["policy:write"] });
    const rotated = rotation.json().secret;
    expect((await call(writer.secret, "PATCH", url, patch, retryHeaders)).statusCode).toBe(401);
    expect((await call(rotated, "PATCH", url, patch, { "if-match": '"1"' })).statusCode).toBe(200);
    expect((await admin.delete(`${K}/${rotation.json().key.id}`)).statusCode).toBe(200);
    expect((await call(rotated, "PATCH", url, patch, { "if-match": '"2"' })).statusCode).toBe(401);
  });

  it("requires an instance administrator session to issue scoped policy writers", async () => {
    const owner = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const teammate = await inviteUser(app, admin, { name: "Kai", email: "kai@example.com", password: "motdepasse-kai" });
    const accountId = await owner.id();
    const teamId = await makeTeam("Alpha", accountId);
    const team = { name: "Team writer", scope: { kind: "team", id: teamId }, actions: ["policy:write"] };
    const account = { name: "Account writer", scope: { kind: "account", id: accountId }, actions: ["policy:write"] };
    const patch = { limits: { storageBytes: 100 } };
    const headers = { "if-match": '"0"' };
    expect((await owner.post(K, account)).statusCode).toBe(403);
    expect((await owner.request("PATCH", `${M}/accounts/${accountId}/policy`, patch, headers)).statusCode).toBe(401);

    const members = await issue({ kind: "team", id: teamId }, ["members:write"]);
    const teamPolicy = `${M}/teams/${teamId}/policy`;
    expect((await owner.post(K, team)).statusCode).toBe(403);
    expect((await owner.request("PATCH", teamPolicy, patch, headers)).statusCode).toBe(401);
    const memberUrl = `${M}/teams/${teamId}/members/${await teammate.id()}`;
    for (const [role, status] of [["member", 201], ["admin", 200]] as const) {
      expect((await call(members.secret, "PUT", memberUrl, { role })).statusCode).toBe(status);
      expect((await teammate.post(K, team)).statusCode).toBe(403);
      expect((await teammate.request("PATCH", teamPolicy, patch, headers)).statusCode).toBe(401);
    }
    const denied = await call(members.secret, "PATCH", teamPolicy, patch, headers);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("machine_action_not_allowed");
    expect((await call(await personalToken(false), "POST", K, team)).statusCode).toBe(403);
    const device = await signInDevice(new Client(app), admin);
    const deviceDenied = await call(device.access_token, "POST", K, account);
    expect(deviceDenied.statusCode).toBe(403);
  });

  it("is read with its revision and changed only with a matching If-Match", async () => {
    const { secret } = await issue({ kind: "instance" }, ["policy:read", "policy:write"]);
    const read = await call(secret, "GET", `${M}/instance/policy`);
    expect(read.statusCode).toBe(200);
    expect(read.headers.etag).toBe('"0"');
    expect(read.json()).toEqual({ revision: 0, limits: {}, features: {} });

    const patch = { limits: { historyDays: 90 }, features: { publicForms: false }, reason: "Policy update" };
    expect((await call(secret, "PATCH", `${M}/instance/policy`, patch)).statusCode).toBe(428);
    expect((await call(secret, "PATCH", `${M}/instance/policy`, patch, { "if-match": 'W/"0"' })).statusCode).toBe(400);
    const ok = await call(secret, "PATCH", `${M}/instance/policy`, patch, { "if-match": '"0"' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers.etag).toBe('"1"');
    expect(ok.json()).toEqual({ revision: 1, limits: { historyDays: 90 }, features: { publicForms: false } });

    const stale = await call(secret, "PATCH", `${M}/instance/policy`, { limits: { historyDays: 30 } }, { "if-match": '"0"' });
    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ error: "policy_revision_conflict", revision: 1 });

    const team = await makeTeam("Alpha");
    await call(secret, "PATCH", `${M}/teams/${team}/policy`, { limits: { historyDays: 60 } }, { "if-match": '"0"' });
    const effective = (await call(secret, "GET", `${M}/teams/${team}/policy/effective`)).json();
    expect(effective).toMatchObject({ revision: 1, limits: { historyDays: 60 }, features: { publicForms: false } });
  });

  it("revalidates guests only after a committed change to effective guest access", async () => {
    const { secret } = await issue({ kind: "instance" }, ["policy:write"]);
    const revalidations: { scope: Scope; revision: number }[] = [];
    app.collab.revalidateGuestPolicy = (scope) => {
      expect(app.db.$client.inTransaction).toBe(false);
      const revision = app.db.$client.prepare<[], number>("SELECT revision FROM policies WHERE scope_key = 'instance'").pluck().get();
      revalidations.push({ scope, revision: revision! });
    };
    const patch = (body: object, version: number) => call(secret, "PATCH", `${M}/instance/policy`, body, { "if-match": `"${version}"` });
    expect((await patch({ limits: { historyDays: 30 }, features: { publicLinks: false } }, 0)).statusCode).toBe(200);
    expect((await patch({ features: { guests: true } }, 1)).statusCode).toBe(200);
    expect(revalidations).toEqual([]);

    app.db.$client.exec(`
      CREATE TEMP TRIGGER fail_policy_write BEFORE INSERT ON machine_audit
      WHEN NEW.event = 'policy.updated' BEGIN SELECT RAISE(ABORT, 'test rollback'); END
    `);
    try {
      expect((await patch({ features: { guests: false } }, 2)).statusCode).toBe(500);
      expect(revalidations).toEqual([]);
    } finally {
      app.db.$client.exec("DROP TRIGGER fail_policy_write");
    }

    const headers = { "if-match": '"2"', "idempotency-key": "guests-off" };
    expect((await call(secret, "PATCH", `${M}/instance/policy`, { features: { guests: false } }, headers)).statusCode).toBe(200);
    expect((await call(secret, "PATCH", `${M}/instance/policy`, { features: { guests: false } }, headers)).headers["idempotent-replayed"]).toBe("true");
    expect((await patch({ features: { guests: true } }, 2)).statusCode).toBe(412);
    expect((await patch({ features: { guests: false } }, 3)).statusCode).toBe(200);
    expect((await patch({ features: { guests: null } }, 4)).statusCode).toBe(200);
    expect(revalidations).toEqual([
      { scope: { kind: "instance" }, revision: 3 },
      { scope: { kind: "instance" }, revision: 5 },
    ]);
  });
});

describe("idempotency", () => {
  it("replays the first answer to the same request, refuses a different one, and keeps nothing from failures", async () => {
    const { secret } = await issue({ kind: "instance" }, ["policy:read", "policy:write"]);
    const headers = { "if-match": '"0"', "idempotency-key": "7d1e0c52-policy-42" };
    const body = { limits: { historyDays: 90 } };
    const first = await call(secret, "PATCH", `${M}/instance/policy`, body, headers);
    expect(first.statusCode).toBe(200);
    const again = await call(secret, "PATCH", `${M}/instance/policy`, body, headers);
    expect(again.statusCode).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.headers.etag).toBe('"1"');
    expect(again.json()).toEqual(first.json());
    expect((await call(secret, "GET", `${M}/instance/policy`)).json().revision).toBe(1);

    const other = await call(secret, "PATCH", `${M}/instance/policy`, { limits: { historyDays: 1 } }, headers);
    expect(other.statusCode).toBe(422);
    expect(other.json().error).toBe("idempotency_key_reused");
    expect((await call(secret, "PATCH", `${M}/instance/policy`, body, { ...headers, "idempotency-key": "bad key!" })).statusCode).toBe(400);

    // A failed write (stale revision) stores nothing: the same Idempotency-Key works once the request is right.
    const failed = await call(secret, "PATCH", `${M}/instance/policy`, { limits: { historyDays: 5 } }, { "if-match": '"0"', "idempotency-key": "retry-1" });
    expect(failed.statusCode).toBe(412);
    const retried = await call(secret, "PATCH", `${M}/instance/policy`, { limits: { historyDays: 5 } }, { "if-match": '"1"', "idempotency-key": "retry-1" });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().revision).toBe(2);

    // Idempotency-Keys belong to one machine key: another key's identical request runs on its own.
    const b = await issue({ kind: "instance" }, ["policy:write"], "Other");
    const fromB = await call(b.secret, "PATCH", `${M}/instance/policy`, body, { "if-match": '"2"', "idempotency-key": "7d1e0c52-policy-42" });
    expect(fromB.statusCode).toBe(200);
    expect(fromB.headers["idempotent-replayed"]).toBeUndefined();
  });
});

describe("machine activity log", () => {
  it("has one line per call, refusals included, scoped by resource and without secrets or bodies", async () => {
    const alpha = await makeTeam("Alpha");
    const beta = await makeTeam("Beta");
    const instanceKey = await issue({ kind: "instance" }, ["policy:read", "policy:write", "audit:read"]);
    const teamKey = await issue({ kind: "team", id: alpha }, ["policy:read", "audit:read"], "Team Alpha");
    app.db.delete(machineAudit).run();

    await call(instanceKey.secret, "PATCH", `${M}/teams/${beta}/policy`, { limits: { historyDays: 7 }, reason: "Plan change" }, { "if-match": '"0"' });
    await call(teamKey.secret, "GET", `${M}/teams/${alpha}/policy`);
    await call(teamKey.secret, "GET", `${M}/teams/${beta}/policy`);
    await call(teamKey.secret, "GET", `${M}/teams/${alpha}/usage`);

    const lines = app.db.select().from(machineAudit).orderBy(machineAudit.id).all();
    expect(lines.map((l) => [l.keyName, l.event, l.status, l.scopeKind, l.scopeId])).toEqual([
      ["Console", "policy.updated", 200, "team", beta],
      ["Team Alpha", "policy.read", 200, "team", alpha],
      ["Team Alpha", "request.refused", 404, "team", alpha],
      ["Team Alpha", "request.refused", 403, "team", alpha],
    ]);
    expect(lines[0]!.route).toBe(`${M}/teams/:teamId/policy`);
    expect(lines[0]!.details).toEqual({ fromRevision: 0, toRevision: 1, limits: ["historyDays"], features: [], reason: "Plan change" });
    const all = JSON.stringify(lines);
    expect(all).not.toContain(instanceKey.secret);
    expect(all).not.toContain(teamKey.secret);

    // The team's key reads its team's lines only; the instance's key reads all of them; neither sees addresses.
    const teamView = (await call(teamKey.secret, "GET", `${M}/teams/${alpha}/audit`)).json();
    expect(teamView.entries.every((e: { resource: { id: string } }) => e.resource.id === alpha)).toBe(true);
    expect(teamView.entries.some((e: { resource: { id: string } }) => e.resource.id === beta)).toBe(false);
    expect(teamView.entries[0]).not.toHaveProperty("ip");
    const instanceView = (await call(instanceKey.secret, "GET", `${M}/instance/audit?limit=2`)).json();
    expect(instanceView.entries).toHaveLength(2);
    expect(instanceView.next).toBeTruthy();
    const more = (await call(instanceKey.secret, "GET", `${M}/instance/audit?limit=200&before=${instanceView.next}`)).json();
    expect(more.entries.length).toBeGreaterThanOrEqual(3);

    // Administrators see everything, with addresses.
    const local = (await admin.get("/api/admin/machine-keys/audit")).json();
    expect(local.entries[0]).toHaveProperty("ip");
  });
});

describe("usage", () => {
  it("counts machine calls and personal token calls, and reports stored bytes and people", async () => {
    const team = await makeTeam("Alpha", await admin.id());
    const { secret } = await issue({ kind: "instance" }, ["usage:read"]);
    const before = (await call(secret, "GET", `${M}/instance/usage`)).json();
    expect(before).toMatchObject({
      period: periodOf(),
      storage: { usedBytes: 0, reservedBytes: 0 },
      accounts: { total: 1, active: 1, disabled: 0, admins: 1, guests: 0, pendingInvitations: 0 },
      teams: { total: 1 },
    });
    const after = (await call(secret, "GET", `${M}/instance/usage`)).json();
    expect(after.api).toEqual({ calls: 0, machineCalls: before.api.machineCalls + 1 });
    expect(after.mcp).toEqual({ calls: 0 });
    expect(after.ai).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });

    const teamUsage = (await call(secret, "GET", `${M}/teams/${team}/usage?period=2026-01`)).json();
    expect(teamUsage).toMatchObject({ period: "2026-01", members: { total: 1, owners: 1 }, api: { calls: 0, machineCalls: 0 } });
    expect((await call(secret, "GET", `${M}/teams/${team}/usage?period=2026-13`)).statusCode).toBe(400);
    // Calls are counted against the resource they addressed.
    expect(usageReport(app.db, { kind: "team", id: team }, periodOf()).api.machineCalls).toBe(2);
  });

  it("reports personal token, MCP and AI counters, kept apart from machine calls", async () => {
    const me = await admin.id();
    const { secret } = await issue({ kind: "instance" }, ["usage:read", "policy:write"]);
    const token = await personalToken(true); // one call to /api/auth/me
    await call(token, "GET", "/api/workspaces");
    await call(token, "GET", "/api/auth/me");
    // The browser's own requests are not API calls.
    await admin.get("/api/workspaces");
    app.usageLimits!.meterCall("mcp", [{ kind: "account", id: me }], { cost: 2 });

    const mine = (await call(secret, "GET", `${M}/accounts/${me}/usage`)).json();
    expect(mine.api).toEqual({ calls: 3, machineCalls: 0 });
    expect(mine.mcp).toEqual({ calls: 2 });
    const all = (await call(secret, "GET", `${M}/instance/usage`)).json();
    expect(all.api.calls).toBe(3);
    expect(all.api.machineCalls).toBeGreaterThanOrEqual(1);
    expect(all.mcp).toEqual({ calls: 2 });

    // Policy reaches personal tokens on real routes, with Retry-After; the machine API is neither refused nor counted.
    // (Minutes are counted from when a limit is set.)
    await call(secret, "PATCH", `${M}/accounts/${me}/policy`, { limits: { apiCallsPerMinute: 1 } }, { "if-match": '"0"' });
    expect((await call(token, "GET", "/api/workspaces")).statusCode).toBe(200);
    const limited = await call(token, "GET", "/api/workspaces");
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: "too_many_requests", limit: 1 });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    await call(secret, "PATCH", `${M}/instance/policy`, { features: { api: false } }, { "if-match": '"0"' });
    const off = await call(token, "GET", "/api/auth/me");
    expect(off.statusCode).toBe(403);
    expect(off.json().error).toBe("api_off");
    expect((await call(secret, "GET", `${M}/accounts/${me}/usage`)).json().api.calls).toBe(4);
    // Signed-in sessions are untouched.
    expect((await admin.get("/api/auth/me")).statusCode).toBe(200);
  });
});

describe("accounts", () => {
  it("are listed, disabled (signed out everywhere) and restored, administrators excepted", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:read", "accounts:write"]);
    const mia = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const miaId = await mia.id();
    const list = (await call(secret, "GET", `${M}/accounts?limit=1`)).json();
    expect(list.accounts).toHaveLength(1);
    expect(Object.keys(list.accounts[0]).sort()).toEqual(["createdAt", "disabled", "email", "id", "name", "role"]);
    const rest = (await call(secret, "GET", `${M}/accounts?after=${list.next}`)).json();
    expect(rest.accounts.map((a: { id: string }) => a.id)).toEqual([miaId]);
    expect(rest.next).toBeNull();

    const disabled = await call(secret, "POST", `${M}/accounts/${miaId}/disable`, {}, { "idempotency-key": "disable-mia" });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(disabled.json().account.disabled).toBe(true);
    expect((await mia.get("/api/auth/me")).statusCode).toBe(401);
    const logged = app.db.select().from(auditEvents).where(eq(auditEvents.action, "user.disabled")).get()!;
    expect(logged).toMatchObject({ actorId: null, targetId: miaId, details: { machineKey: "Console" } });

    const replay = await call(secret, "POST", `${M}/accounts/${miaId}/disable`, {}, { "idempotency-key": "disable-mia" });
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect((await call(secret, "POST", `${M}/accounts/${miaId}/restore`)).json().account.disabled).toBe(false);
    expect(app.db.select().from(users).where(eq(users.id, miaId)).get()!.disabled).toBe(false);

    const protectedAdmin = await call(secret, "POST", `${M}/accounts/${await admin.id()}/disable`);
    expect(protectedAdmin.statusCode).toBe(403);
    expect(protectedAdmin.json().error).toBe("machine_admin_protected");
    expect((await call(secret, "POST", `${M}/accounts/nobody/disable`)).statusCode).toBe(404);
  });

  it("are invited by e-mail, without the link or token coming back", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:read", "accounts:write"]);
    const unavailable = await call(secret, "POST", `${M}/accounts/invitations`, { email: "new@example.com" });
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json().error).toBe("mail_unavailable");

    await admin.put("/api/admin/mail", SMTP);
    const headers = { "idempotency-key": "invite-new" };
    const res = await call(secret, "POST", `${M}/accounts/invitations`, { email: "New@Example.com" }, headers);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ status: "pending", email: "new@example.com", role: "member" });
    expect(res.body).not.toMatch(/invite\/|token/i);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toMatch(/\/invite\/[\w-]+/);
    // A replay answers the same and sends nothing more.
    const again = await call(secret, "POST", `${M}/accounts/invitations`, { email: "New@Example.com" }, headers);
    expect(again.json()).toEqual(res.json());
    expect(mails).toHaveLength(1);

    // The invited person signs up through the e-mailed link as usual.
    const token = mails[0]!.text.match(/\/invite\/([\w-]+)/)![1];
    const person = new Client(app);
    const accepted = await person.post(`/api/invitations/${token}/accept`, { name: "New", email: "new@example.com", password: "motdepasse-new" });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().user.role).toBe("member");

    expect((await call(secret, "POST", `${M}/accounts/invitations`, { email: "boris@example.com" })).json().error).toBe("email_taken");
    expect((await call(secret, "POST", `${M}/accounts/invitations`, { email: "x@example.com", role: "admin" })).statusCode).toBe(400);
    const pending = await call(secret, "POST", `${M}/accounts/invitations`, { email: "later@example.com" });
    expect((await call(secret, "GET", `${M}/accounts/invitations`)).json().invitations.map((i: { email: string }) => i.email)).toEqual(["later@example.com"]);
    expect((await call(secret, "DELETE", `${M}/accounts/invitations/${pending.json().id}`)).statusCode).toBe(204);
    expect((await call(secret, "GET", `${M}/accounts/invitations`)).json().invitations).toEqual([]);
  });
});

describe("direct account creation", () => {
  const path = `${M}/accounts`;
  const input = { name: "  Noor  ", email: "  Noor@Example.com  " };

  it("creates an unlinked member whose first password must come through email recovery", async () => {
    const { secret, key } = await issue({ kind: "instance" }, ["accounts:write"]);
    await admin.put("/api/admin/mail", SMTP);
    const response = await call(secret, "POST", path, { ...input, locale: "fr" }, { "idempotency-key": "create-noor" });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.cookies).toEqual([]);
    const { account } = response.json();
    expect(response.json()).toEqual({
      account: { id: expect.any(String), createdAt: expect.any(String), role: "member", disabled: false },
      activation: "password_reset",
    });
    const user = app.db.select().from(users).where(eq(users.id, account.id)).get();
    expect(user).toMatchObject({ name: "Noor", email: "noor@example.com", locale: "fr", emailVerified: false, ssoSubject: null, scimExternalId: null });
    expect(app.db.select().from(sessions).where(eq(sessions.userId, account.id)).all()).toEqual([]);
    expect(app.db.select().from(passwordResets).all()).toEqual([]);
    expect(mails).toEqual([]);

    const receipt = app.db.select().from(machineIdempotency).where(eq(machineIdempotency.keyId, key.id)).get();
    expect(JSON.parse(receipt!.responseBody!)).toEqual(response.json());
    const line = app.db.select().from(machineAudit).where(eq(machineAudit.event, "account.created")).get();
    expect(line).toMatchObject({ keyId: key.id, scopeKind: "instance", targetId: account.id, status: 201, details: { role: "member" } });
    const activity = app.db.select().from(auditEvents).where(eq(auditEvents.targetId, account.id)).get();
    expect(activity).toMatchObject({ action: "account.created", actorId: null, targetLabel: null, details: { machineKeyId: key.id, role: "member" } });
    expect(JSON.stringify({ line, activity, receipt })).not.toContain("noor@example.com");

    const owner = new Client(app);
    const credentials = { email: "noor@example.com", password: "my-synthetic-password" };
    expect((await owner.post("/api/auth/login", credentials)).statusCode).toBe(401);
    expect((await owner.post("/api/auth/reset", { token: "invalid-reset-token", password: credentials.password })).statusCode).toBe(404);
    expect((await owner.post("/api/auth/forgot", { email: credentials.email })).json()).toEqual({ ok: true });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe(credentials.email);
    const token = /\/reset\/([\w-]+)/.exec(mails[0]!.text)![1]!;
    const reset = await owner.post("/api/auth/reset", { token, password: credentials.password });
    expect(reset.statusCode, reset.body).toBe(200);
    expect(reset.cookies).toEqual([]);
    expect((await owner.post("/api/auth/reset", { token, password: "another-synthetic-password" })).statusCode).toBe(404);
    const session = await owner.post("/api/auth/login", credentials);
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json().user).toMatchObject({ id: account.id, role: "member", emailVerified: false });
    expect((await owner.get("/api/admin/users")).statusCode).toBe(403);
    const starterSpace = await owner.personalWorkspace();
    expect((await owner.get("/api/workspaces")).json().workspaces).toEqual([expect.objectContaining({ id: starterSpace, role: "owner" })]);
    expect(
      app.db
        .select({ kind: workspaces.kind, role: workspaceMembers.role })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(eq(workspaceMembers.userId, account.id))
        .all(),
    ).toEqual(
      expect.arrayContaining([
        { kind: "account", role: "owner" },
        { kind: "shared", role: "owner" },
      ]),
    );
    const device = await signInDevice(new Client(app), owner);
    expect((await call(device.access_token, "GET", "/api/mobile/v1/sessions/current")).statusCode).toBe(200);
  });

  it("requires the instance account-write grant even when the caller can sign in as an administrator", async () => {
    const readOnly = await issue({ kind: "instance" }, ["accounts:read"]);
    const team = await issue({ kind: "team", id: await makeTeam("Scoped") }, ["members:write"]);
    const account = await issue({ kind: "account", id: await admin.id() }, ["policy:read"]);
    const device = await signInDevice(new Client(app), admin);
    expect((await call(null, "POST", path, input)).statusCode).toBe(401);
    expect((await admin.post(path, input)).statusCode).toBe(401);
    expect((await call(await personalToken(false), "POST", path, input)).statusCode).toBe(401);
    expect((await call(device.access_token, "POST", path, input)).json().error).toBe("mobile_route_not_allowed");
    expect((await call(readOnly.secret, "POST", path, input)).json().error).toBe("machine_action_not_allowed");
    expect((await call(team.secret, "POST", path, input)).statusCode).toBe(404);
    expect((await call(account.secret, "POST", path, input)).statusCode).toBe(404);
    expect(app.db.select().from(users).all()).toHaveLength(1);
  });

  it("validates the input and preserves existing accounts, including disabled and unverified members", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:write"]);
    await admin.put("/api/admin/mail", SMTP);
    const existing = await inviteUser(app, admin, { email: "existing@example.com", name: "Existing", password: "existing-test-password" });
    const id = await existing.id();
    // Include a legacy mixed-case address so the case-sensitive unique index alone would not protect it.
    app.db.update(users).set({ disabled: true, email: "Existing@Example.com" }).where(eq(users.id, id)).run();
    const before = app.db.select().from(users).all();
    for (const extra of [
      { name: " " },
      { email: "invalid" },
      { locale: "unsupported" },
      { role: "admin" },
      { role: "guest" },
      { emailVerified: true },
      { ssoSubject: "synthetic-subject" },
      { scimExternalId: "synthetic-id" },
      { password: "synthetic-request-password" },
      { "arbitrary-key-value": true },
    ]) {
      const response = await call(secret, "POST", path, { ...input, ...extra });
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toMatch(/synthetic-request-password|arbitrary-key-value/);
    }
    for (const email of ["  Existing@EXAMPLE.Com  ", "Boris@example.com"]) {
      const response = await call(secret, "POST", path, { ...input, email });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("email_taken");
    }
    expect(app.db.select().from(users).all()).toEqual(before);
  });

  it("keeps an addressed invitation available for the intended recipient", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:write"]);
    await admin.put("/api/admin/mail", SMTP);
    const invitation = await call(secret, "POST", `${path}/invitations`, { email: "noor@example.com" });
    expect(invitation.statusCode).toBe(201);
    const response = await call(secret, "POST", path, input);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("invitation_pending");
    expect(mails).toHaveLength(1);
    const token = /\/invite\/([\w-]+)/.exec(mails[0]!.text)![1]!;
    const owner = new Client(app);
    const accepted = await owner.post(`/api/invitations/${token}/accept`, {
      name: "Noor",
      email: "noor@example.com",
      password: "my-synthetic-password",
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().user).toMatchObject({ role: "member", emailVerified: true });
  });

  it("refuses new writes without a recovery path and replays committed writes even after mail is disabled", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:write"]);
    const headers = { "idempotency-key": "retry-noor" };
    const create = () => call(secret, "POST", path, input, headers);
    expect((await create()).json().error).toBe("mail_unavailable");
    expect((await admin.put("/api/admin/mail", SMTP)).statusCode).toBe(200);
    const sso = await admin.put("/api/admin/sso", {
      label: "Fixture",
      issuer: "https://idp.example.test",
      clientId: "fixture-client",
      clientSecret: "synthetic-client-secret",
      passwordLogin: false,
    });
    expect(sso.statusCode, sso.body).toBe(200);
    expect((await create()).json().error).toBe("sso_only");
    expect(app.db.select().from(users).all()).toHaveLength(1);
    expect(app.db.select().from(machineIdempotency).all()).toEqual([]);
    expect((await admin.delete("/api/admin/sso")).statusCode).toBe(200);
    const created = await create();
    expect(created.statusCode, created.body).toBe(201);
    await admin.delete("/api/admin/mail");
    const replay = await create();
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toBe(created.body);
    expect((await call(secret, "POST", path, { ...input, name: "Different" }, headers)).json().error).toBe("idempotency_key_reused");
    expect(mails).toEqual([]);
  });

  it("serializes concurrent claims and rolls back account, spaces and audit if a receipt fails", async () => {
    const { secret } = await issue({ kind: "instance" }, ["accounts:write"]);
    const other = await issue({ kind: "instance" }, ["accounts:write"], "Second console");
    await admin.put("/api/admin/mail", SMTP);
    const headers = { "idempotency-key": "claim-noor" };
    const create = () => call(secret, "POST", path, input, headers);
    const initialSpaces = app.db.select().from(workspaces).all();
    app.db.run(sql`CREATE TRIGGER fail_account_receipt BEFORE INSERT ON machine_idempotency BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`);
    const failed = await create();
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toBe("internal");
    expect(app.db.select().from(users).all()).toHaveLength(1);
    expect(app.db.select().from(workspaces).all()).toEqual(initialSpaces);
    expect(app.db.select().from(machineIdempotency).all()).toEqual([]);
    expect(app.db.select().from(machineAudit).where(eq(machineAudit.event, "account.created")).all()).toEqual([]);
    expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "account.created")).all()).toHaveLength(1); // First administrator only.
    app.db.run(sql`DROP TRIGGER fail_account_receipt`);

    const twins = await Promise.all([create(), create()]);
    expect(twins.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(twins[0]!.body).toBe(twins[1]!.body);
    expect(twins.filter((r) => r.headers["idempotent-replayed"] === "true")).toHaveLength(1);
    const concurrent = await Promise.all([
      call(secret, "POST", path, { name: "Second", email: "second@example.com" }),
      call(other.secret, "POST", path, { name: "Second", email: "SECOND@example.com" }),
    ]);
    expect(concurrent.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(concurrent.find((r) => r.statusCode === 409)!.json().error).toBe("email_taken");
    expect(app.db.select().from(users).all()).toHaveLength(3);
    expect(app.db.select().from(workspaces).all()).toHaveLength(initialSpaces.length + 4);
    expect(app.db.select().from(machineAudit).where(eq(machineAudit.event, "account.created")).all()).toHaveLength(2);
    expect(app.db.select().from(machineAudit).where(eq(machineAudit.event, "account.created.replayed")).all()).toHaveLength(1);
    expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "account.created")).all()).toHaveLength(3);
    expect(mails).toEqual([]);
  });
});

describe("teams", () => {
  it("are created and their members and invitations managed, owners and guests excepted", async () => {
    const adminId = await admin.id();
    const mia = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const miaId = await mia.id();
    const team = await makeTeam("Alpha", adminId);
    const { secret } = await issue({ kind: "team", id: team }, ["members:read", "members:write"], "Team Alpha");

    const added = await call(secret, "PUT", `${M}/teams/${team}/members/${miaId}`, { role: "member" });
    expect(added.statusCode, added.body).toBe(201);
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/${miaId}`, { role: "admin" })).statusCode).toBe(200);
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/${miaId}`, { role: "owner" })).statusCode).toBe(400);
    const members = (await call(secret, "GET", `${M}/teams/${team}/members`)).json().members;
    expect(members.map((m: { accountId: string; role: string }) => [m.accountId, m.role])).toEqual([
      [adminId, "owner"],
      [miaId, "admin"],
    ]);
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/${adminId}`, { role: "member" })).json().error).toBe("team_owner_protected");
    expect((await call(secret, "DELETE", `${M}/teams/${team}/members/${adminId}`)).statusCode).toBe(409);
    expect((await call(secret, "DELETE", `${M}/teams/${team}/members/${miaId}`)).statusCode).toBe(204);
    expect((await call(secret, "DELETE", `${M}/teams/${team}/members/${miaId}`)).statusCode).toBe(404);
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/nobody`, { role: "member" })).statusCode).toBe(404);

    const invite = await call(
      secret,
      "POST",
      `${M}/teams/${team}/invitations`,
      { email: "member@example.com", role: "member" },
      { "idempotency-key": "d9e5-invite" },
    );
    expect(invite.statusCode, invite.body).toBe(201);
    expect(invite.json()).toMatchObject({ status: "pending", email: "member@example.com", role: "member" });
    const same = await call(secret, "POST", `${M}/teams/${team}/invitations`, { email: "MEMBER@example.com", role: "admin" });
    expect(same.statusCode).toBe(200);
    expect(same.json().id).toBe(invite.json().id);
    expect((await call(secret, "GET", `${M}/teams/${team}/invitations`)).json().invitations).toHaveLength(1);
    expect((await call(secret, "DELETE", `${M}/teams/${team}/invitations/${invite.json().id}`)).statusCode).toBe(204);
    expect((await call(secret, "GET", `${M}/teams/${team}/invitations`)).json().invitations).toEqual([]);

    // A team key can't create teams, and another team's members are out of its reach.
    expect((await call(secret, "POST", `${M}/teams`, { name: "Mine" })).statusCode).toBe(404);
    const beta = await makeTeam("Beta");
    expect((await call(secret, "PUT", `${M}/teams/${beta}/members/${miaId}`, { role: "member" })).statusCode).toBe(404);
  });

  it("refuse guests and disabled accounts as members", async () => {
    const { secret } = await issue({ kind: "instance" }, ALL);
    const team = await makeTeam("Alpha");
    const mia = await inviteUser(app, admin, { name: "Mia", email: "mia@example.com", password: "motdepasse-mia" });
    const miaId = await mia.id();
    await call(secret, "POST", `${M}/accounts/${miaId}/disable`);
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/${miaId}`, { role: "member" })).json().error).toBe("account_disabled");
    app.db.update(users).set({ role: "guest", disabled: false }).where(eq(users.id, miaId)).run();
    expect((await call(secret, "PUT", `${M}/teams/${team}/members/${miaId}`, { role: "member" })).json().error).toBe("guest_not_allowed");
  });
});
