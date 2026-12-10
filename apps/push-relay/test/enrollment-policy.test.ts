import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, fstatSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITY_TTL_SECONDS, TERMINAL_STATE_TTL_SECONDS } from "@nibloft/mobile-push-contract";
import { afterEach, expect, it, vi } from "vitest";
import { ApnsPool } from "../src/delivery/apns.js";
import { setupEnrolled, type EnrollmentHarness } from "./enrollment-support.js";
import { instanceKey, opaque, testRoute } from "./support.js";

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function batch<T>(count: number, work: (i: number) => Promise<T>, width = 30) {
  const out: T[] = [];
  for (let i = 0; i < count; i += width) {
    out.push(...(await Promise.all(Array.from({ length: Math.min(width, count - i) }, (_, j) => work(i + j)))));
  }
  return out;
}

it("V1: many verified throwaway starts against one target leave first enrolment and token changes available", async () => {
  const relay = (h = await setupEnrolled());
  const victim = await relay.enroll();
  relay.advance(3600);
  const target = { ...testRoute, deviceToken: opaque(32) };
  const nonce = await relay.nonce();
  const codes = await batch(600, async (i) => {
    const app = instanceKey();
    const body = { instanceHandle: instanceKey().instanceHandle, installationId: app.instanceHandle, nonce, target, replaces: null };
    return (await relay.start(body, app, `203.0.113.${Math.floor(i / 30) + 1}`)).code;
  });
  expect(codes.filter((code) => code === 202)).toHaveLength(3);
  expect(codes.filter((code) => code === 429)).toHaveLength(597);
  const fresh = await relay.enroll(instanceKey(), instanceKey(), undefined, null, "198.51.100.150");
  const rotated = await relay.enroll(victim.server, victim.app, { ...testRoute, deviceToken: opaque(32) }, victim.capability.capabilityId, "198.51.100.151");
  expect((await relay.feedback(fresh.server, fresh.capability)).data.status).toBe("active");
  expect(rotated.capability.capabilityId).not.toBe(victim.capability.capabilityId);
}, 60_000);

it("V2: distributed signed revokes of unknown pairs leave another source able to revoke", async () => {
  const relay = (h = await setupEnrolled());
  const nonce = await relay.nonce();
  const server = instanceKey();
  const revoke = (i: number) => {
    const app = instanceKey();
    const body = { instanceHandle: server.instanceHandle, installationId: app.instanceHandle, nonce };
    return relay.signed(
      relay.relay.origin,
      "/v1/installation/revoke/app",
      app,
      {
        action: "app-revoke",
        body,
      },
      `203.0.113.${Math.floor(i / 30) + 1}`,
    );
  };
  const results = await batch(600, revoke);
  expect(results.filter((result) => result.data.status === "revoked")).toHaveLength(600);
  expect((await revoke(600)).data.status).toBe("revoked");
}, 60_000);

it("V3: cleanup keeps a suspended server after its last lease and marker expire", async () => {
  const relay = (h = await setupEnrolled());
  const owner = await relay.enroll();
  const id = relay.relay.enrollment.quota(owner.server.instanceHandle)!.serverId;
  expect((await relay.admin(`/servers/${id}/suspend`, "POST")).code).toBe(200);
  relay.advance(CAPABILITY_TTL_SECONDS + TERMINAL_STATE_TTL_SECONDS + 1);
  relay.relay.service.cleanup();
  expect((await relay.admin("/servers")).data.servers).toMatchObject([{ id, state: "suspended" }]);
  expect((await relay.start(await relay.startBody(owner.server, owner.app), owner.app)).data.status).toBe("rate_limited");
});

it("V3: cleanup keeps an idle active group with a quota override or assigned instance", async () => {
  const relay = (h = await setupEnrolled());
  const withQuota = instanceKey();
  const withAssignment = instanceKey();
  const member = instanceKey();
  const quotaId = (await relay.admin("/servers", "PUT", { instanceHandle: withQuota.instanceHandle })).data.id;
  const assignedId = (await relay.admin("/servers", "PUT", { instanceHandle: withAssignment.instanceHandle })).data.id;
  expect((await relay.admin(`/servers/${quotaId}/quota`, "PUT", { pendingAlert: 5, acceptedAlert: 10 })).code).toBe(200);
  expect((await relay.admin(`/servers/${assignedId}/instances`, "PUT", { instanceHandle: member.instanceHandle })).code).toBe(200);
  relay.advance(301);
  relay.relay.service.cleanup();
  expect(relay.relay.enrollment.quota(withQuota.instanceHandle)).toEqual({ serverId: quotaId, share: { pendingAlert: 5, acceptedAlert: 10 } });
  expect(relay.relay.enrollment.quota(member.instanceHandle)?.serverId).toBe(assignedId);
});

it("cleanup keeps an unconfigured idle group until its setup grace expires", async () => {
  const relay = (h = await setupEnrolled());
  const key = instanceKey();
  const result = await relay.admin("/servers", "PUT", { instanceHandle: key.instanceHandle });
  const group = result.data.id;
  relay.advance(299);
  relay.relay.service.cleanup();
  expect((await relay.admin("/servers")).data.servers).toMatchObject([{ id: group }]);
  relay.advance(1);
  relay.relay.service.cleanup();
  expect((await relay.admin("/servers")).data.servers).toHaveLength(0);
});

it("V4: a broken policy fails closed and reports each cause once across HTTP and worker reads", async () => {
  const relay = (h = await setupEnrolled());
  const good = await relay.enroll();
  const { delivery, store } = relay.relay;
  await relay.until(() => store.sizes("challenge").pending === 0);
  const accepted = await relay.send(good.server, good.capability);
  expect(accepted.code).toBe(202);
  const setReadyAt = store.db.prepare("UPDATE delivery SET readyAt = ? WHERE id = ?");
  const path = relay.config.revocationsPath;
  const policyLogs = () => relay.logs.map((line) => JSON.parse(line)).filter((entry) => entry.event === "revocation_policy_unavailable");
  writeFileSync(path, "[not json\n");
  setReadyAt.run(relay.now() + 60_000, accepted.data.eventHandle);
  for (let i = 0; i < 3; i++) {
    delivery.tick();
    expect(delivery.health().healthy).toBe(false);
  }
  const prepare = vi.spyOn(ApnsPool.prototype, "prepare").mockReturnValue(false);
  try {
    setReadyAt.run(relay.now(), accepted.data.eventHandle);
    for (let i = 0; i < 3; i++) {
      delivery.tick();
      expect(delivery.health().healthy).toBe(false);
    }
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
  expect((await relay.feedback(good.server, good.capability)).code).toBe(503);
  expect((await relay.send(good.server, good.capability)).code).toBe(503);
  expect(relay.fake.requests.some((request) => request.headers["apns-push-type"] === "alert")).toBe(false);
  expect(policyLogs()).toEqual([{ event: "revocation_policy_unavailable", path, cause: "invalid JSON" }]);
  expect(relay.logs.some((line) => JSON.parse(line).outcome === "failure")).toBe(false);
  rmSync(path);
  expect((await relay.send(good.server, good.capability)).code).toBe(503);
  expect((await relay.feedback(good.server, good.capability)).code).toBe(503);
  expect(policyLogs().map((entry) => entry.cause)).toEqual(["invalid JSON", "stat: ENOENT"]);
  writeFileSync(path, "[]\n", { mode: 0o600 });
  delivery.tick();
  expect(delivery.health().healthy).toBe(true);
  expect((await relay.send(good.server, good.capability)).code).toBe(202);
  relay.advance(1);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect(relay.fake.requests.filter((request) => request.headers["apns-push-type"] === "alert")).toHaveLength(2);
});

it("keeps an empty worker unhealthy until its next successful policy read", async () => {
  const relay = (h = await setupEnrolled());
  const { delivery, store } = relay.relay;
  const path = relay.config.revocationsPath;
  expect(store.sizes("alert").pending).toBe(0);
  expect(store.sizes("challenge").pending).toBe(0);
  expect(delivery.health().healthy).toBe(true);
  rmSync(path);
  for (let i = 0; i < 3; i++) {
    delivery.tick();
    expect(delivery.health().healthy).toBe(false);
  }
  expect(relay.logs.map((line) => JSON.parse(line))).toEqual([{ event: "revocation_policy_unavailable", path, cause: "stat: ENOENT" }]);
  writeFileSync(path, "[]\n", { mode: 0o600 });
  delivery.tick();
  expect(delivery.health().healthy).toBe(true);
});

it("recovers worker health and records an in-flight invalid-token response after a policy outage", async () => {
  const relay = (h = await setupEnrolled());
  const good = await relay.enroll();
  const { delivery, enrollment, store } = relay.relay;
  await relay.until(() => store.sizes("challenge").pending === 0);
  const path = relay.config.revocationsPath;
  const readCapability = vi.spyOn(enrollment, "readCapability");
  try {
    relay.fake.script(() => {
      writeFileSync(path, "[invalid");
      return { kind: "reply", status: 410, reason: "Unregistered" };
    });
    expect((await relay.send(good.server, good.capability)).code).toBe(202);
    await relay.until(() => readCapability.mock.results.some((result) => result.type === "throw"));
    expect(delivery.health().healthy).toBe(false);
    expect(store.sizes("alert").pending).toBe(1);
    writeFileSync(path, "[]\n");
    delivery.tick();
    expect(delivery.health().healthy).toBe(true);
    await relay.until(() => store.sizes("alert").pending === 0);
    expect((await relay.feedback(good.server, good.capability)).data.status).toBe("token_invalid");
  } finally {
    readCapability.mockRestore();
  }
});

it("expired tombstones, capabilities and attempts all use the unknown-pair address budget", async () => {
  const relay = (h = await setupEnrolled());
  const expiredCapability = await relay.enroll();
  const revokedPair = { server: instanceKey(), app: instanceKey() };
  expect((await relay.revoke(revokedPair.server, revokedPair.app, "app-revoke")).data.status).toBe("revoked");
  const expiredAttempt = { server: instanceKey(), app: instanceKey() };
  expect((await relay.start(await relay.startBody(expiredAttempt.server, expiredAttempt.app), expiredAttempt.app)).code).toBe(202);
  relay.advance(CAPABILITY_TTL_SECONDS + TERMINAL_STATE_TTL_SECONDS + 1);

  // Keep the stale rows visible to the lookup as if retention had not reached them yet.
  const cleanup = vi.spyOn(relay.relay.enrollment, "clean").mockImplementation(() => {});
  try {
    const address = "198.51.100.220";
    const throwaway = instanceKey();
    const junk = await relay.startBody(instanceKey(), throwaway, undefined, null, address);
    const wrongSigner = instanceKey();
    for (let i = 0; i < 30; i++) expect((await relay.start(junk, wrongSigner, address)).code).toBe(409);
    for (const { server, app } of [revokedPair, expiredCapability, expiredAttempt]) {
      const body = { instanceHandle: server.instanceHandle, installationId: app.instanceHandle, nonce: junk.nonce };
      const result = await relay.signed(relay.relay.origin, "/v1/installation/revoke/app", app, { action: "app-revoke", body }, address);
      expect(result).toMatchObject({ code: 429, data: { status: "rate_limited", retryAfterSeconds: 60 } });
    }
  } finally {
    cleanup.mockRestore();
  }
});

function startWithConfig(relay: EnrollmentHarness, role: string, revocationsPath?: string) {
  const configPath = join(relay.dir, "startup.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      port: 8080,
      databasePath: relay.relay.path,
      revocationsPath,
      routes: [],
      budgetKey: Buffer.from(relay.config.budgetKey).toString("base64url"),
      collapseKey: Buffer.from(relay.config.collapseKey).toString("base64url"),
    }),
    { mode: 0o600 },
  );
  return spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
    env: { ...process.env, PUSH_RELAY_CONFIG: configPath, PUSH_RELAY_ROLE: role },
    encoding: "utf8",
    timeout: 8000,
  });
}

it.each(["admission", "worker", "combined"])(
  "V5: %s startup requires a revocation policy path",
  async (role) => {
    const relay = (h = await setupEnrolled());
    const started = startWithConfig(relay, role);
    expect(started.status).toBe(1);
    expect(JSON.parse(started.stdout)).toMatchObject({ event: "startup_failed", cause: "revocationsPath is required for every relay role" });
  },
  20_000,
);

it("startup logs the policy path and sanitized read failure once", async () => {
  const relay = (h = await setupEnrolled());
  const path = relay.config.revocationsPath;
  writeFileSync(path, "[invalid sensitive contents]");
  const started = startWithConfig(relay, "worker", path);
  expect(started.status).toBe(1);
  expect(JSON.parse(started.stdout)).toEqual({ event: "revocation_policy_unavailable", path, cause: "invalid JSON" });
}, 20_000);

it.skipIf(process.getuid?.() === 0)("permission changes invalidate a previously readable policy snapshot", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  const path = relay.config.revocationsPath;
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("active");
  chmodSync(path, 0);
  try {
    expect((await relay.feedback(a.server, a.capability)).code).toBe(503);
    expect((await relay.feedback(a.server, a.capability)).code).toBe(503);
    const failures = relay.logs.map((line) => JSON.parse(line)).filter((entry) => entry.event === "revocation_policy_unavailable");
    expect(failures).toEqual([{ event: "revocation_policy_unavailable", path, cause: "read: EACCES" }]);
  } finally {
    chmodSync(path, 0o600);
  }
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("active");
});

it("feedback consults the live policy even while SQLite still lists the capability as active", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("active");
  writeFileSync(relay.config.revocationsPath, JSON.stringify([a.server.instanceHandle]));
  const result = await relay.feedback(a.server, a.capability);
  expect(result).toMatchObject({ code: 410, data: { status: "capability_revoked" } });
  expect(relay.relay.store.db.prepare("SELECT state FROM enrollment_capability WHERE capabilityId = ?").get(a.capability.capabilityId)?.state).toBe("active");
});

it("startup applies a newer revocation policy to queued work in an older database", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  expect((await relay.send(a.server, a.capability)).code).toBe(202);
  const earlier = join(relay.dir, "earlier-test.sqlite");
  copyFileSync(relay.relay.path, earlier);
  const id = relay.relay.enrollment.quota(a.server.instanceHandle)!.serverId;
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  await relay.restartDatabase(earlier);
  expect(relay.relay.store.sizes("alert").pending).toBe(0);
  expect(relay.relay.enrollment.tombstone(a.server.instanceHandle, a.app.instanceHandle)).toBeDefined();
  expect(
    relay.relay.store.db.prepare("SELECT state, deviceToken FROM enrollment_capability WHERE capabilityId = ?").get(a.capability.capabilityId),
  ).toMatchObject({ state: "capability_revoked", deviceToken: null });
});

it("V6: an operator revoke preserves policy ownership and group read permissions", async () => {
  const relay = (h = await setupEnrolled());
  const path = relay.config.revocationsPath;
  chmodSync(path, 0o640);
  const before = statSync(path);
  const a = await relay.enroll();
  const id = relay.relay.enrollment.quota(a.server.instanceHandle)!.serverId;
  expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  expect(statSync(path)).toMatchObject({ mode: before.mode, uid: before.uid, gid: before.gid });
});

it("policy readers keep a complete old snapshot when the operator replaces the file", async () => {
  const relay = (h = await setupEnrolled());
  const path = relay.config.revocationsPath;
  const reader = openSync(path, "r");
  try {
    const a = await relay.enroll();
    const id = relay.relay.enrollment.quota(a.server.instanceHandle)!.serverId;
    expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
    expect(statSync(path).ino).not.toBe(fstatSync(reader).ino);
    expect(JSON.parse(readFileSync(reader, "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([a.server.instanceHandle]);
  } finally {
    closeSync(reader);
  }
});

it("removing a group from the policy and restarting permits fresh enrolment without reviving old leases", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  const b = await relay.enroll();
  for (const enrolled of [a, b]) {
    const id = relay.relay.enrollment.quota(enrolled.server.instanceHandle)!.serverId;
    expect((await relay.admin(`/servers/${id}/revoke`, "POST")).code).toBe(200);
  }
  writeFileSync(relay.config.revocationsPath, JSON.stringify([b.server.instanceHandle]));
  await relay.restartDatabase();
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("capability_revoked");
  const fresh = await relay.enroll(a.server);
  expect((await relay.feedback(a.server, fresh.capability)).data.status).toBe("active");
  expect((await relay.start(await relay.startBody(b.server, b.app), b.app)).data.status).toBe("enrollment_rejected");
});

it("V8: an exact proof retry within the grant returns the same grant; after the grant deadline it is enrollment_rejected (README step 5)", async () => {
  const relay = (h = await setupEnrolled());
  const app = instanceKey();
  const body = await relay.startBody(instanceKey(), app);
  expect((await relay.start(body, app)).code).toBe(202);
  const proof = await relay.challenge(body);
  const first = await relay.signed(relay.relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body: proof });
  expect(first.code).toBe(200);
  relay.advance(119);
  const retry = await relay.signed(relay.relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body: proof });
  expect(retry.data.grant).toBe(first.data.grant);
  relay.advance(2);
  const late = await relay.signed(relay.relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body: proof });
  expect(late.code).toBe(409);
  expect(late.data.status).toBe("enrollment_rejected");
}, 30_000);
