import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import { ACTIONS_BY_SCOPE as serverScopes, MACHINE_ACTIONS as serverActions } from "../../server/src/machine/actions";
import { machineBackupJobs, teams } from "../../server/src/db/schema";
import { makeApp, setupAdmin } from "../../server/test/helpers";
import { ACTIONS_BY_SCOPE, MACHINE_ACTIONS, MachineKeysError, WRITE_ACTIONS, createMachineKeysClient } from "../src/machine-keys/client";
import { createMachineKeysController } from "../src/machine-keys/controller";
import { SECRET, createFakeServer, makeEntry, makeKey, person, secretFor, wire } from "./machineKeysHarness";

const client = (server: ReturnType<typeof createFakeServer>) => createMachineKeysClient(server.fetch);
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as MachineKeysError;
  }
  throw new Error("Expected a failure");
};

describe("machine key client: the HTTP contract", () => {
  it("lists keys and accepts only active accounts or explicitly flagged pending members", async () => {
    const server = createFakeServer({
      keys: [makeKey("a"), makeKey("b", { status: "revoked", revokedAt: "2026-12-01T00:00:00.000Z" })],
      users: [
        person("ada", "Ada"),
        person("pending", "Pending", { disabled: true, pendingActivation: true }),
        person("disabled", "Disabled", { disabled: true, provisioningState: "staged" }),
        person("fake", "Fake", { disabled: true, pendingActivation: "true" }),
        person("guest", "Guest", { role: "guest", disabled: true, pendingActivation: true }),
      ],
    });
    expect((await client(server).list()).map((k) => k.id)).toEqual(["a", "b"]);
    expect(await client(server).accounts()).toEqual([
      { id: "ada", name: "Ada", email: "ada@example.test" },
      { id: "pending", name: "Pending", email: "pending@example.test", pendingActivation: true },
    ]);
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/admin/machine-keys", "GET /api/admin/users"]);
  });

  it("issues with exactly { name, scope, actions, expiresInDays } and answers the secret once", async () => {
    const server = createFakeServer();
    const result = await client(server).issue({
      name: "Directory sync",
      scope: { kind: "team", id: "team_a" },
      actions: ["members:read", "audit:read"],
      expiresInDays: 90,
    });
    expect(server.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/admin/machine-keys",
      body: { name: "Directory sync", scope: { kind: "team", id: "team_a" }, actions: ["members:read", "audit:read"], expiresInDays: 90 },
    });
    expect(result.secret).toBe(secretFor(1));
    expect(result.key).toMatchObject({ name: "Directory sync", scope: { kind: "team", id: "team_a" }, status: "active" });
    // The list never carries a secret: only a prefix.
    expect(JSON.stringify(await client(server).list())).not.toContain(result.secret);
  });

  it("sends an explicit null for a key that never expires, and no scope id for the instance", async () => {
    const server = createFakeServer();
    await client(server).issue({ name: "All", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: null });
    expect(server.calls[0]!.body).toEqual({ name: "All", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: null });
  });

  it("rotates with overlapMinutes and expiresInDays, revokes with DELETE, and reads one key's activity with its cursor", async () => {
    const server = createFakeServer({ keys: [makeKey("a"), makeKey("b")], audit: Array.from({ length: 5 }, (_, i) => makeEntry(i + 1, "a")) });
    const c = client(server);
    await c.rotate("a", { overlapMinutes: 15, expiresInDays: 30 });
    expect(server.calls[0]).toMatchObject({ method: "POST", path: "/api/admin/machine-keys/a/rotate", body: { overlapMinutes: 15, expiresInDays: 30 } });
    await c.revoke("b");
    expect(server.calls[1]).toMatchObject({ method: "DELETE", path: "/api/admin/machine-keys/b" });
    const first = await c.audit("a", { limit: 3 });
    expect(first.entries).toHaveLength(3);
    expect(first.next).toBe("3");
    const second = await c.audit("a", { limit: 3, before: first.next });
    expect(second.entries).toHaveLength(2);
    expect(second.next).toBeNull();
    expect(server.calls[2]!.search).toBe("?keyId=a&limit=3");
    expect(server.calls[3]!.search).toBe("?keyId=a&limit=3&before=3");
  });

  it("escapes a key id in the path", async () => {
    const server = createFakeServer();
    await failure(client(server).revoke("a/../../users"));
    expect(server.calls[0]!.path).toBe("/api/admin/machine-keys/a%2F..%2F..%2Fusers");
  });

  it("lists the same actions per scope as the server (docs/API.md), and marks the writes", () => {
    expect(MACHINE_ACTIONS).toEqual(serverActions);
    expect(ACTIONS_BY_SCOPE).toEqual(serverScopes);
    expect([...WRITE_ACTIONS].sort()).toEqual(
      MACHINE_ACTIONS.filter((a) => a.endsWith(":write") || a === "accounts:identity-confirm" || a === "backup:run" || a === "scoped-backups:run").sort(),
    );
  });

  it("issues, rotates and revokes an exact staged key, and refreshes the picker after a cancellation race", async () => {
    const mailSender = vi.fn(async () => {});
    const app = await makeApp(undefined, {}, { mailSender });
    try {
      const admin = await setupAdmin(app);
      const browser = createMachineKeysClient(async (path, init) => {
        const res = await admin.request(init.method ?? "GET", path, init.body, { ...Object.fromEntries(new Headers(init.headers)), origin: app.config.appUrl });
        return new Response(res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
      });
      const mail = await admin.put("/api/admin/mail", {
        provider: "smtp", from: "nibloft@example.test", smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "" },
      });
      expect(mail.statusCode).toBe(200);
      const writer = await browser.issue({ name: "Account staging", scope: { kind: "instance" }, actions: ["accounts:write"], expiresInDays: 90 });
      const staged = await app.inject({
        method: "POST",
        url: "/api/machine/v1/accounts/staged",
        headers: { authorization: `Bearer ${writer.secret}`, "idempotency-key": "stage-for-picker" },
        payload: { name: "Alex", email: "alex@example.test" },
      });
      expect(staged.statusCode).toBe(201);
      const id: string = staged.json().account.id;
      const scope = { kind: "account", id } as const;
      const controller = createMachineKeysController({ client: browser, copy: async () => true });
      await controller.load();
      expect(controller.getState().accounts).toContainEqual({ id, name: "Alex", email: "alex@example.test", pendingActivation: true });

      function selectAccount(name: string) {
        controller.openForm();
        controller.setScope("account");
        controller.setName(name);
        controller.setAccountId(id);
      }

      selectAccount("Policy");
      controller.toggleAction("policy:read", true);
      controller.toggleAction("policy:write", true);
      await controller.submitIssue();
      const policy = controller.getState().issued!;
      expect(policy.key).toMatchObject({ scope, actions: ["policy:read", "policy:write"] });
      await controller.copySecret();
      controller.dismissSecret();

      selectAccount("Identity");
      controller.toggleAction("accounts:identity-check", true);
      await controller.submitIssue();
      const identity = controller.getState().issued!;
      expect(identity.key).toMatchObject({ scope, actions: ["accounts:identity-check"] });
      await controller.copySecret();
      controller.dismissSecret();
      controller.openRotate(identity.key.id);
      controller.setOverlap(0);
      await controller.submitRotate();
      const rotated = controller.getState().issued!;
      expect(rotated.key).toMatchObject({ scope, actions: ["accounts:identity-check"], rotatedFrom: identity.key.id });
      const discover = (secret: string) => app.inject({ url: "/api/machine/v1/instance", headers: { authorization: `Bearer ${secret}` } });
      expect((await discover(rotated.secret)).json().key).toMatchObject({ id: rotated.key.id, scope, actions: ["accounts:identity-check"] });
      expect((await discover(identity.secret)).statusCode).toBe(401);
      await controller.copySecret();
      controller.dismissSecret();
      controller.askRevoke(rotated.key.id);
      expect((await discover(rotated.secret)).statusCode).toBe(200);
      await controller.confirmRevoke();
      expect((await discover(rotated.secret)).statusCode).toBe(401);
      const list = JSON.stringify(controller.getState().keys);
      for (const { secret } of [policy, identity, rotated]) expect(list).not.toContain(secret);

      selectAccount("Stale selection");
      controller.toggleAction("accounts:identity-check", true);
      expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
      await controller.submitIssue();
      expect(controller.getState().issued).toBeNull();
      expect(controller.getState().form).toMatchObject({ accountId: "", actions: [], error: t("machineKeys.error.target") });
      expect(controller.getState().accounts.some((account) => account.id === id)).toBe(false);
      expect(mailSender).not.toHaveBeenCalled();
    } finally {
      await app.close();
      app.db.$client.close();
      await rm(app.config.dataDir, { recursive: true, force: true });
    }
  });

  it("issues and refreshes exact-team group keys and a separate instance key for an inference provider", async () => {
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      app.db.insert(teams).values([{ id: "red", name: "Red" }, { id: "blue", name: "Blue" }]).run();
      const browser = createMachineKeysClient(async (path, init) => {
        const res = await admin.request(init.method ?? "GET", path, init.body, { ...Object.fromEntries(new Headers(init.headers)), origin: app.config.appUrl });
        return new Response(res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
      });
      const groupActions = ["groups:read", "groups:write"] as const;
      const group = await browser.issue({ name: "Team groups", scope: { kind: "team", id: "red" }, actions: [...groupActions], expiresInDays: 90 });
      const provider = await browser.issue({ name: "Inference provider", scope: { kind: "instance" }, actions: ["ai:verify-actor"], expiresInDays: 90 });
      const list = await browser.list();
      expect(list).toHaveLength(2);
      expect(list).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: group.key.id, scope: { kind: "team", id: "red" }, actions: [...groupActions] }),
        expect.objectContaining({ id: provider.key.id, scope: { kind: "instance", id: null }, actions: ["ai:verify-actor"] }),
      ]));
      expect(JSON.stringify(list).includes(group.secret) || JSON.stringify(list).includes(provider.secret)).toBe(false);
      const readGroups = (teamId: string, token: string) =>
        app.inject({ url: `/api/machine/v1/teams/${teamId}/groups`, headers: { authorization: `Bearer ${token}` } });
      const read = await readGroups("red", group.secret);
      expect(read.statusCode).toBe(200);
      const created = await app.inject({
        method: "POST",
        url: "/api/machine/v1/teams/red/groups",
        payload: { name: "Readers" },
        headers: { authorization: `Bearer ${group.secret}`, "if-match": String(read.headers.etag) },
      });
      expect(created.statusCode).toBe(201);
      expect((await readGroups("blue", group.secret)).statusCode).toBe(404);
      expect((await readGroups("red", provider.secret)).statusCode).toBe(404);
      await expect(browser.issue({ name: "Too broad", scope: { kind: "instance" }, actions: ["groups:read"], expiresInDays: 90 })).rejects.toMatchObject({ status: 400 });
      await expect(browser.issue({ name: "Wrong scope", scope: { kind: "team", id: "red" }, actions: ["ai:verify-actor"], expiresInDays: 90 })).rejects.toMatchObject({ status: 400 });
      await browser.revoke(provider.key.id);
      expect(await browser.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: provider.key.id, status: "revoked" }),
        expect.objectContaining({ id: group.key.id, status: "active" }),
      ]));
      expect((await readGroups("red", group.secret)).json().groups).toEqual([expect.objectContaining({ name: "Readers" })]);
    } finally {
      await app.close();
      app.db.$client.close();
    }
  });

  it("issues and rotates an exact-team key that matches waiting requests, and changes no other key", async () => {
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      app.db.insert(teams).values([{ id: "red", name: "Red" }, { id: "blue", name: "Blue" }]).run();
      const browser = createMachineKeysClient(async (path, init) => {
        const res = await admin.request(init.method ?? "GET", path, init.body, { ...Object.fromEntries(new Headers(init.headers)), origin: app.config.appUrl });
        return new Response(res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
      });
      const scope = { kind: "team", id: "red" } as const;
      const roster = await browser.issue({ name: "Roster", scope, actions: ["members:read"], expiresInDays: 90 });
      const matcher = await browser.issue({ name: "Matcher", scope, actions: ["members:read", "members:match"], expiresInDays: 90 });
      const capacity = (teamId: string, token: string, view = "?view=overlaps") =>
        app.inject({ url: `/api/machine/v1/teams/${teamId}/member-capacity${view}`, headers: { authorization: `Bearer ${token}` } });
      const renewedRoster = await browser.rotate(roster.key.id, { overlapMinutes: 60, expiresInDays: 90 });
      const renewedMatcher = await browser.rotate(matcher.key.id, { overlapMinutes: 60, expiresInDays: 90 });
      for (const { secret } of [roster, renewedRoster]) {
        expect((await capacity("red", secret)).statusCode).toBe(403);
        expect((await capacity("red", secret, "")).json()).not.toHaveProperty("overlaps");
      }
      for (const { secret } of [matcher, renewedMatcher]) {
        expect((await capacity("red", secret)).json().overlaps).toEqual({ sameAccount: [], unresolved: [] });
        expect((await capacity("blue", secret)).statusCode).toBe(404);
      }
      const listed = new Map((await browser.list()).map((key) => [key.id, key.actions]));
      expect(listed.get(renewedRoster.key.id)).toEqual(["members:read"]);
      expect(listed.get(renewedMatcher.key.id)).toEqual(["members:read", "members:match"]);
      for (const refused of [{ kind: "instance" }, { kind: "account", id: await admin.id() }] as const) {
        const issuing = browser.issue({ name: "Wrong scope", scope: refused, actions: ["members:match"], expiresInDays: 90 });
        await expect(issuing).rejects.toMatchObject({ status: 400 });
      }
    } finally {
      await app.close();
      app.db.$client.close();
    }
  });

  it("keeps backup submission and status separate and scoped, with only status metadata visible", async () => {
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      const accountId = await admin.id();
      app.db.insert(teams).values([{ id: "red", name: "Red" }, { id: "blue", name: "Blue" }]).run();
      const browser = createMachineKeysClient(async (path, init) => {
        const res = await admin.request(init.method ?? "GET", path, init.body, { ...Object.fromEntries(new Headers(init.headers)), origin: app.config.appUrl });
        return new Response(res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
      });
      const scope = { kind: "team", id: "red" } as const;
      const runner = await browser.issue({ name: "Backup runner", scope, actions: ["backup:run"], expiresInDays: 90 });
      const reader = await browser.issue({ name: "Backup monitor", scope, actions: ["backup:read"], expiresInDays: 90 });
      const instance = await browser.issue({ name: "Instance monitor", scope: { kind: "instance" }, actions: ["backup:read"], expiresInDays: 90 });
      const account = await browser.issue({
        name: "Account backup runner",
        scope: { kind: "account", id: accountId },
        actions: ["backup:run"],
        expiresInDays: 90,
      });

      // Start with a completed fixture job so no destination or actual backup is needed.
      const id = randomUUID();
      const timestamp = new Date("2026-12-01T10:00:00Z");
      const destination = "fixture-private-destination";
      const archive = "fixture-private-archive-metadata";
      const generation = randomUUID();
      app.db
        .insert(machineBackupJobs)
        .values({
          id,
          scopeKind: scope.kind,
          scopeId: scope.id,
          keyId: runner.key.id,
          incarnation: "fixture",
          referenceHash: "fixture-reference-hash",
          requestHash: "fixture-request-hash",
          destination,
          generation,
          operation: "capture",
          state: "succeeded",
          verification: { archive },
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      const collection = "/api/machine/v1/teams/red/backups";
      const read = (secret: string, url = collection) => app.inject({ url: `${url}/${id}`, headers: { authorization: `Bearer ${secret}` } });
      const submit = (secret: string, url = collection) =>
        app.inject({
          method: "POST",
          url,
          payload: { operation: "capture", destination, generation },
          headers: { authorization: `Bearer ${secret}`, "idempotency-key": "fixture-new-job" },
        });

      expect((await submit(reader.secret)).json().error).toBe("machine_action_not_allowed");
      expect((await read(runner.secret)).json().error).toBe("machine_action_not_allowed");
      expect((await submit(runner.secret)).json().error).toBe("backup_unavailable");
      expect((await submit(account.secret, `/api/machine/v1/accounts/${accountId}/backups`)).json().error).toBe("backup_unavailable");
      expect((await submit(account.secret)).statusCode).toBe(404);
      expect((await read(instance.secret)).statusCode).toBe(404);
      expect((await read(reader.secret, "/api/machine/v1/teams/blue/backups")).statusCode).toBe(404);
      const status = await read(reader.secret);
      expect(status.statusCode).toBe(200);
      expect(status.headers["cache-control"]).toBe("no-store");
      expect(status.json()).toEqual({
        id,
        operation: "capture",
        state: "succeeded",
        reason: null,
        captureId: id,
        requestedAt: timestamp.toISOString(),
        updatedAt: timestamp.toISOString(),
        evidence: { kind: "capture_verified", verifiedAt: timestamp.toISOString() },
      });

      const revoked = await browser.revoke(runner.key.id);
      expect(revoked.status).toBe("revoked");
      expect((await submit(runner.secret)).statusCode).toBe(401);
      expect((await read(reader.secret)).statusCode).toBe(200);
      const list = await browser.list();
      expect(list).toHaveLength(4);
      for (const { key } of [runner, reader, instance, account]) {
        expect(list).toContainEqual(expect.objectContaining({ id: key.id, scope: key.scope, actions: key.actions }));
      }
      expect(runner.key.actions).toEqual(["backup:run"]);
      expect(reader.key.actions).toEqual(["backup:read"]);
      const audit = await browser.audit(reader.key.id);
      expect(audit.entries).toContainEqual(expect.objectContaining({ action: "backup:read", target: { type: "backup_job", id } }));
      const output = JSON.stringify({ list, audit, revoked, status: status.json() });
      for (const hidden of [runner.secret, reader.secret, instance.secret, account.secret, destination, archive, generation, "fixture-reference-hash"]) {
        expect(output).not.toContain(hidden);
      }
    } finally {
      await app.close();
      app.db.$client.close();
      await rm(app.config.dataDir, { recursive: true, force: true });
    }
  });
});

describe("machine key client: privileged calls are never cached, replayed or queued", () => {
  it("sends every call once, with no-store, the session cookie only, no referrer and no Idempotency-Key", async () => {
    const server = createFakeServer({ keys: [makeKey("a")] });
    const c = client(server);
    await c.list();
    await c.issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 });
    await c.rotate("a", { overlapMinutes: 60, expiresInDays: 90 });
    await c.revoke("a");
    await c.audit("a");
    expect(server.calls).toHaveLength(5);
    for (const call of server.calls) {
      expect(call.init).toMatchObject({ cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" });
      expect(Object.keys(call.headers)).not.toContain("idempotency-key");
      expect(call.headers.authorization).toBeUndefined();
      expect(call.path.startsWith("/api/admin/")).toBe(true);
    }
  });

  it("never puts a secret in a URL, a header or a later request", async () => {
    const server = createFakeServer({ keys: [makeKey("a")] });
    const c = client(server);
    const { secret } = await c.issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 });
    await c.list();
    await c.audit("a");
    expect(secret).toMatch(/^nmk_/);
    expect(wire(server)).not.toContain(secret);
  });

  it("does not retry a failed write: one call, then a failure that says the outcome is unknown", async () => {
    // A proxy's answer for a server that is down has no error code of the server's own.
    for (const bad of ["network", { status: 503, body: {} }, { status: 502, body: {} }, { status: 504, body: {} }] as const) {
      const server = createFakeServer();
      server.failOnce("POST /api/admin/machine-keys", bad);
      const error = await failure(client(server).issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }));
      expect(server.count("POST /api/admin/machine-keys")).toBe(1);
      expect(error).toMatchObject({ outcomeUnknown: true, message: t("machineKeys.error.unknownOutcome") });
      expect(server.keys()).toHaveLength(0);
    }
  });

  it("treats a lost read as plain offline, not as an unknown write", async () => {
    const server = createFakeServer();
    server.failOnce("GET /api/admin/machine-keys", "network");
    expect(await failure(client(server).list())).toMatchObject({ outcomeUnknown: false, message: t("offline.unavailable") });
  });

  it("refuses an answer the service worker served from its offline copy", async () => {
    const send = vi.fn(
      async () => new Response(JSON.stringify({ keys: [makeKey("a")] }), { headers: { "content-type": "application/json", "x-nibloft-offline": "1" } }),
    );
    expect(await failure(createMachineKeysClient(send).list())).toMatchObject({ code: "offline", message: t("offline.unavailable") });
  });

  it("does not wait on, or swallow, a cancelled request", async () => {
    const controller = new AbortController();
    const send = vi.fn(
      (_: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    const pending = failure(
      createMachineKeysClient(send).issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }, controller.signal),
    );
    controller.abort(new DOMException("Aborted", "AbortError"));
    const error = await pending;
    expect(error).not.toBeInstanceOf(MachineKeysError);
    expect(error.name).toBe("AbortError");
  });
});

describe("machine key client: failures", () => {
  it.each([
    [401, "machineKeys.error.session"],
    [403, "machineKeys.error.forbidden"],
    [429, "machineKeys.error.tooMany"],
  ] as const)("answers %s in words", async (status, key) => {
    const server = createFakeServer();
    server.failOnce("POST /api/admin/machine-keys", { status, body: { error: "x", message: "Server text" } });
    const error = await failure(client(server).issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }));
    expect(error).toMatchObject({ status, message: t(key), outcomeUnknown: false });
  });

  it("says a team or account that is missing doesn't exist, and a key that is gone is gone", async () => {
    const server = createFakeServer({ keys: [makeKey("a", { status: "revoked", revokedAt: "2026-12-01T00:00:00.000Z" })] });
    const c = client(server);
    expect(await failure(c.issue({ name: "x", scope: { kind: "team", id: "team_missing" }, actions: ["usage:read"], expiresInDays: 30 }))).toMatchObject({
      status: 404,
      message: t("machineKeys.error.target"),
    });
    expect(await failure(c.rotate("a", { overlapMinutes: 60, expiresInDays: 90 }))).toMatchObject({ status: 404, message: t("machineKeys.error.gone") });
    expect(await failure(c.revoke("a"))).toMatchObject({ status: 404, message: t("machineKeys.error.gone") });
  });

  it("passes on the server's own validation message, and falls back to a generic one", async () => {
    const server = createFakeServer();
    // An action the scope can't hold is refused by the server, and the form never sends one: this is the contract.
    const error = await failure(client(server).issue({ name: "x", scope: { kind: "account", id: "ada" }, actions: ["accounts:write"], expiresInDays: 30 }));
    expect(error).toMatchObject({ status: 400, message: "Invalid input (actions)" });
    server.failOnce("POST /api/admin/machine-keys", { status: 400, body: { error: "invalid_input" } });
    expect(await failure(client(server).issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }))).toMatchObject({
      message: t("machineKeys.error.invalid"),
    });
  });

  it("refuses a 2xx that isn't what the contract says, and drops whatever secret it carried", async () => {
    const send = async () =>
      new Response(JSON.stringify({ key: makeKey("a"), secret: "not-a-machine-key" }), { headers: { "content-type": "application/json" } });
    const error = await failure(createMachineKeysClient(send).issue({ name: "x", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }));
    expect(error).toMatchObject({ code: "unexpected_response", outcomeUnknown: true, message: t("machineKeys.error.unexpected") });
    expect(error.message).not.toContain("not-a-machine-key");
  });

  it("never lets an error carry the request body or the secret", async () => {
    const server = createFakeServer();
    server.failOnce("POST /api/admin/machine-keys", { status: 500, body: { error: "boom" } });
    const error = await failure(client(server).issue({ name: "Very private name", scope: { kind: "instance" }, actions: ["usage:read"], expiresInDays: 30 }));
    expect(JSON.stringify({ message: error.message, code: error.code, status: error.status })).not.toMatch(/Very private name|nmk_/);
    expect(SECRET).toMatch(/^nmk_/);
  });
});
