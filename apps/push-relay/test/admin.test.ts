import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CAPABILITY_TTL_SECONDS, TERMINAL_STATE_TTL_SECONDS } from "@nibloft/mobile-push-contract";
import { relayRequest, setupEnrolled, type EnrollmentHarness } from "./enrollment-support.js";
import { credentials, instanceKey, opaque } from "./support.js";

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

it("keeps revoked instance keys across an operator policy backup and a fresh relay database", async () => {
  const relay = (h = await setupEnrolled());
  const blocked = await relay.enroll();
  const alias = instanceKey();
  const id = relay.relay.enrollment.quota(blocked.server.instanceHandle)!.serverId;
  expect((await relay.admin(`/servers/${id}/instances`, "PUT", { instanceHandle: alias.instanceHandle })).code).toBe(200);
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  const backup = join(relay.dir, "restored-revocations.json");
  copyFileSync(relay.config.revocationsPath!, backup);
  expect(new Set(JSON.parse(readFileSync(backup, "utf8")))).toEqual(new Set([blocked.server.instanceHandle, alias.instanceHandle]));
  relay.config.revocationsPath = backup;
  await relay.freshDatabase();
  expect((await relay.admin("/servers")).data.servers).toHaveLength(0);
  expect((await relay.send(blocked.server, blocked.capability)).data.status).toBe("capability_unknown");
  const start = await relay.startBody(blocked.server, blocked.app, blocked.body.target);
  expect((await relay.start(start, blocked.app)).data.status).toBe("enrollment_rejected");
  const aliasApp = instanceKey();
  expect((await relay.start(await relay.startBody(alias, aliasApp), aliasApp)).data.status).toBe("enrollment_rejected");

  // Even a matching unspent grant in restored state cannot bypass the configured policy.
  const { enrollment, store } = relay.relay;
  const grant = opaque(32);
  const expiresAt = relay.seconds() + 120;
  store.transaction(() => {
    enrollment.saveAttempt({ start, secret: opaque(32), expiresAt, consumed: false });
    enrollment.saveGrant(enrollment.attempt(start.installationId, start.nonce)!, opaque(32), grant, expiresAt);
  });
  expect(
    (
      await relay.redeem(blocked.server, {
        installationId: start.installationId,
        grant,
        expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS,
      })
    ).data.status,
  ).toBe("enrollment_rejected");
  const good = await relay.enroll();
  expect((await relay.send(good.server, good.capability)).data.status).toBe("accepted");
});

it("enforces durable revocation even when SQLite rolls back after the policy update", async () => {
  const relay = (h = await setupEnrolled());
  const blocked = await relay.enroll();
  const id = relay.relay.enrollment.quota(blocked.server.instanceHandle)!.serverId;
  await relay.send(blocked.server, blocked.capability);
  const db = relay.relay.store.db;
  db.exec(`
    CREATE TABLE test_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE test_child (id INTEGER REFERENCES test_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER test_fail_commit AFTER UPDATE OF state ON enrollment_server WHEN new.state = 'revoked'
    BEGIN INSERT INTO test_child VALUES (1); END;
  `);
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(503);
  expect(db.prepare("SELECT state FROM enrollment_server WHERE id = ?").get(id)?.state).toBe("active");
  expect(relay.relay.store.sizes("alert").pending).toBe(1);
  expect((await relay.send(blocked.server, blocked.capability)).data.status).toBe("capability_revoked");
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect(relay.fake.requests.some((r) => r.headers["apns-push-type"] === "alert")).toBe(false);
});

it("prunes the idle default group after setup grace and keeps the revoked group", async () => {
  const relay = (h = await setupEnrolled());
  const blocked = await relay.enroll();
  const id = relay.relay.enrollment.quota(blocked.server.instanceHandle)!.serverId;
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  const setup = await relay.admin("/servers", "PUT", { instanceHandle: instanceKey().instanceHandle });
  expect(setup.code).toBe(200);
  relay.relay.service.cleanup();
  expect((await relay.admin("/servers")).data.servers).toHaveLength(2);
  relay.advance(TERMINAL_STATE_TTL_SECONDS + 1);
  relay.relay.service.cleanup();
  expect((await relay.admin("/servers")).data.servers).toMatchObject([{ id, state: "revoked" }]);
  expect((await relay.start(await relay.startBody(blocked.server, blocked.app), blocked.app)).data.status).toBe("enrollment_rejected");
});

it("requires auth on the dedicated listener and reports only coarse route diagnostics", async () => {
  const relay = (h = await setupEnrolled());
  const {
    relay: { origin, adminOrigin },
    operatorToken,
  } = relay;
  expect((await relayRequest(origin, "/health", "GET")).data).toEqual({ healthy: true });
  for (const path of ["/servers", "/metrics", "/routes/retry", "/rotation/restart"]) {
    expect(
      (
        await relayRequest(origin, path, path.includes("retry") || path.includes("restart") ? "POST" : "GET", undefined, {
          authorization: `Bearer ${operatorToken}`,
        })
      ).code,
    ).toBe(404);
  }
  expect((await relay.admin("/health", "GET", undefined, opaque(32))).code).toBe(401);
  expect((await relayRequest(adminOrigin, "/health", "GET")).code).toBe(401);
  expect((await relay.admin("/health")).data.routes[0]).toMatchObject({ topic: "dev.nibloft.ipad", environment: "sandbox" });
  expect((await relay.admin("/v1/nonce")).code).toBe(404);
  expect((await relay.admin("/rotation/restart", "POST")).code).toBe(202);
  expect(relay.rotations).toBe(1);
  expect((await relay.admin("/routes/retry", "POST", { topic: "unconfigured.topic", environment: "sandbox" })).code).toBe(404);
  relay.relay.store.transaction(() => relay.relay.store.block("sandbox/dev.nibloft.ipad", { until: relay.now() + 60_000, delay: 60_000, reason: "auth" }));
  expect((await relay.admin("/health")).code).toBe(503);
  expect((await relay.admin("/routes/retry", "POST", { topic: "dev.nibloft.ipad", environment: "sandbox" })).code).toBe(200);
  expect((await relay.admin("/health")).code).toBe(200);
});

it("groups several instance keys in one allowance and applies overrides in both directions", async () => {
  const relay = (h = await setupEnrolled({ share: { pendingAlert: 2, acceptedAlert: 3 } }));
  const a = await relay.enroll();
  const second = instanceKey();
  const b = await relay.enroll();
  const page = await relay.admin("/servers");
  const matching = page.data.servers.find(({ id }: { id: string }) => id === relay.relay.enrollment.quota(a.server.instanceHandle)?.serverId);
  expect(matching).toMatchObject({ activeInstallations: 1, instances: 1 });
  expect(matching.id).not.toBe(a.server.instanceHandle);
  const group = `/servers/${matching.id}`;
  expect((await relay.admin(group + "/instances", "PUT", { instanceHandle: second.instanceHandle })).code).toBe(200);
  const a2 = await relay.enroll(second);
  expect((await relay.admin(group + "/quota", "PUT", { pendingAlert: 1, acceptedAlert: 2 })).code).toBe(200);
  expect((await relay.send(a.server, a.capability)).code).toBe(202);
  expect((await relay.send(a2.server, a2.capability)).code).toBe(429);
  expect((await relay.send(b.server, b.capability)).code).toBe(202);
  expect((await relay.admin(group + "/quota", "PUT", { pendingAlert: 3, acceptedAlert: 4 })).code).toBe(200);
  expect((await relay.send(a2.server, a2.capability)).code).toBe(202);
  expect((await relay.send(a.server, a.capability)).code).toBe(202);
  expect((await relay.send(a2.server, a.capability)).data.status).toBe("capability_unknown");
  expect((await relay.admin("/servers")).data.servers.find(({ id }: { id: string }) => id === matching.id)).toMatchObject({
    instances: 2,
    activeInstallations: 2,
    pendingAlert: 3,
    usage: { pending: 3, records: 3 },
  });
  expect((await relay.admin(group + "/quota", "PUT", { pendingAlert: null, acceptedAlert: null })).code).toBe(200);
  expect((await relay.send(a2.server, a2.capability)).code).toBe(429);
});

it("suspends and resumes existing leases and revokes a server with its queued work atomically", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  const b = await relay.enroll();
  const id = relay.relay.enrollment.quota(a.server.instanceHandle)!.serverId;
  await relay.send(a.server, a.capability);
  relay.advance(40);
  const pending = await relay.startBody(a.server, a.app, a.body.target, a.capability.capabilityId);
  expect((await relay.start(pending, a.app)).code).toBe(202);
  expect((await relay.admin(`/servers/${id}/suspend`, "POST")).code).toBe(200);
  expect(relay.relay.store.sizes("alert").pending).toBe(0);
  expect(relay.relay.store.sizes("challenge").pending).toBe(0);
  expect((await relay.send(a.server, a.capability)).data.status).toBe("rate_limited");
  expect((await relay.feedback(a.server, a.capability)).code).toBe(429);
  expect((await relay.send(b.server, b.capability)).code).toBe(202);
  expect((await relay.admin(`/servers/${id}/resume`, "POST")).code).toBe(200);
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("active");
  const queued = await relay.send(a.server, a.capability);
  expect(queued.code).toBe(202);
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  expect((await relay.admin(`/servers/${id}/resume`, "POST")).code).toBe(409);
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("capability_revoked");
  expect((await relay.feedback(b.server, b.capability)).data.status).toBe("active");
  await relay.spin();
  expect(relay.fake.requests.some((request) => JSON.parse(request.body).eventHandle === queued.data.eventHandle)).toBe(false);
});

it("keeps raw credentials, recipient material and content out of logs, counters, health and operator replies across flows", async () => {
  const relay = (h = await setupEnrolled());
  const output: unknown[] = [];
  const first = await relay.enroll();
  const providerKey = credentials().privateKey.split("\n").slice(1, -2).join("");
  relay.secrets.add(providerKey);
  const firstSend = await relay.send(first.server, first.capability);
  expect(firstSend.code).toBe(202);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  relay.advance(3601);
  const renewed = await relay.enroll(first.server, first.app, first.body.target, first.capability.capabilityId);
  output.push(await relay.revoke(first.server, first.app, "app-revoke"));
  const recovered = await relay.enroll(first.server, instanceKey(), first.body.target);
  const firstBackupExpired = await relay.feedback(first.server, renewed.capability);
  expect(firstBackupExpired.data.status).toBe("capability_revoked");

  relay.advance(CAPABILITY_TTL_SECONDS + 1);
  const afterLapse = await relay.enroll(recovered.server, recovered.app, recovered.body.target, recovered.capability.capabilityId);
  relay.fake.script(() => ({ kind: "reply", status: 410, reason: "Unregistered" }));
  await relay.send(afterLapse.server, afterLapse.capability);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect((await relay.feedback(afterLapse.server, afterLapse.capability)).data.status).toBe("token_invalid");
  output.push(await relay.revoke(afterLapse.server, afterLapse.app, "sender-revoke"));
  const id = relay.relay.enrollment.quota(first.server.instanceHandle)!.serverId;
  const related = instanceKey().instanceHandle;
  relay.secrets.add(related);
  output.push(await relay.admin("/servers", "PUT", { instanceHandle: related }));
  output.push(await relay.admin(`/servers/${id}/instances`, "PUT", { instanceHandle: related }));
  output.push(await relay.admin(`/servers/${id}/quota`, "PUT", { pendingAlert: 2, acceptedAlert: 4 }));
  for (const command of ["suspend", "resume", "revoke"]) output.push(await relay.admin(`/servers/${id}/${command}`, "POST"));
  output.push(await relay.admin("/rotation/restart", "POST"));
  const text = "Private comment to exclude 133mb7k";
  relay.secrets.add(text);
  expect((await relayRequest(relay.relay.origin, "/v1/send", "POST", { body: text })).code).toBe(400);
  relay.secrets.add(first.server.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"));
  relay.secrets.add(first.app.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"));
  const metrics = await relay.admin("/metrics");
  expect(metrics.data.routes[0].alert.counts).toMatchObject({ delivered: 1, invalid_token: 1 });
  for (const path of ["/servers", "/health"]) output.push(await relay.admin(path));
  output.push(metrics, await relayRequest(relay.relay.origin, "/health", "GET"));
  expect(relay.logs.length).toBeGreaterThan(30);
  for (const { headers } of relay.fake.requests) {
    if (typeof headers.authorization === "string") relay.secrets.add(headers.authorization.slice("bearer ".length));
  }
  const observed = JSON.stringify({ output, logs: relay.logs });
  for (const secret of relay.secrets) expect(observed.includes(secret)).toBe(false);
});
