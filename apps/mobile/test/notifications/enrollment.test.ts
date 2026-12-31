import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHmac, createPrivateKey, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import vectors from "../../../../packages/mobile-push-contract/test/fixtures/ed25519.json";
import { planPushMaintenance, type ApnsEnrollmentPayload, type ApnsRoute } from "../../src/notifications/contract";
import { asCommit, asProof, Enrollment, type EnrollmentDeps, type StateStore } from "../../src/notifications/enrollment";
import type { WireResponse } from "../../src/connection/http";
import type { PushRequest } from "../../src/notifications/protocol";
import { clearPushTables, deliveryLedger, pushStore } from "../../src/notifications/store";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const { messages, now } = fixtures;
const target = { ...messages.start.target, environment: "production" } as const;
const route: ApnsRoute = { environment: target.environment, topic: target.topic };
const token = target.deviceToken;
const tokenHash = "fingerprint";
const response = (status: number, body: unknown, seconds?: number): WireResponse => ({
  status,
  body: JSON.stringify(body),
  headers: seconds === undefined ? {} : { "retry-after": String(seconds) },
});
const stop: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of stop.splice(0).reverse()) await cleanup();
});

const testCrypto = {
  async hmac(key: string, bytes: string) {
    return createHmac("sha256", Buffer.from(key, "base64url")).update(Buffer.from(bytes, "base64url")).digest("base64url");
  },
  async sign(bytes: string) {
    const material = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(vectors.seeds.app, "hex")]);
    return sign(null, Buffer.from(bytes, "base64url"), createPrivateKey({ key: material, format: "der", type: "pkcs8" })).toString("base64url");
  },
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-push-"));
  stop.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const identity = { canonicalOrigin: "https://nibloft.example.test", instanceId: messages.intent.instanceId, accountId: "owner" };
  let replica = await manager.open(identity);
  stop.push(() => replica.close());
  let store: StateStore = pushStore(replica);
  let clock = now;
  const server = vi.fn<PushRequest>(async (_method, path) => (path.endsWith("/prepare") ? response(200, messages.intent) : response(200, messages.capability)));
  const relay = vi.fn<PushRequest>(async (_method, path) => {
    switch (path) {
      case "/v1/nonce":
        return response(200, messages.nonceIssued);
      case "/v1/enrollment/start":
        return response(202, messages.started);
      default:
        return response(200, messages.grant);
    }
  });
  const bind = vi.fn<EnrollmentDeps["bind"]>(async () => undefined);
  const controller = () => new Enrollment({ store, server, relay, crypto: testCrypto, instanceId: identity.instanceId, route, now: () => clock, bind });
  const read = () => store.read();
  await store.write({ categories: ["mention", "reminder_due"], installationId: messages.prepare.installationId, sessionId: "test-session" });
  return {
    get store() {
      return store;
    },
    get replica() {
      return replica;
    },
    controller,
    read,
    server,
    relay,
    bind,
    tick: (seconds: number) => {
      clock += seconds;
    },
    restart: async () => {
      await replica.close();
      replica = await manager.open(identity);
      store = pushStore(replica);
    },
    prepare: async () => controller().prepare(await read()),
    start: async () => controller().start(await read(), token, tokenHash),
    challenge: async (challenge = messages.challenge as ApnsEnrollmentPayload) => controller().receiveChallenge(await read(), challenge, token, tokenHash),
    proof: async () => controller().proof(asProof(await read())!),
    commit: async () => controller().commit(asCommit(await read())!),
  };
}

it("resumes each replica checkpoint and repeats exactly the unreplied signed bytes", async () => {
  const f = await fixture();
  await f.prepare();
  expect(f.bind).toHaveBeenCalledWith(messages.intent.instanceHandle, messages.intent.installationId);
  await f.restart();
  f.relay.mockImplementationOnce(async () => response(200, messages.nonceIssued)).mockRejectedValueOnce(new Error("lost reply"));
  await expect(f.start()).rejects.toThrow("lost reply");
  const lostStart = f.relay.mock.calls.at(-1);
  await f.restart();
  await f.start();
  expect(f.relay.mock.calls.at(-1)).toEqual(lostStart);
  expect((await f.read()).attempt).toMatchObject({ step: "start", accepted: true });
  expect(JSON.stringify(await f.read())).not.toContain(token);
  await f.restart();
  expect(await f.challenge()).toBe(true);
  await f.restart();
  f.relay.mockRejectedValueOnce(new Error("lost proof response"));
  await expect(f.proof()).rejects.toThrow("lost proof response");
  const lostProof = f.relay.mock.calls.at(-1);
  await f.restart();
  await f.proof();
  expect(f.relay.mock.calls.at(-1)).toEqual(lostProof);
  expect(JSON.parse(lostProof![2]!)).toEqual(messages.proof);
  f.server.mockResolvedValueOnce(response(202, { status: "pending" }, 2)).mockRejectedValueOnce(new Error("lost commit response"));
  await f.restart();
  await f.commit();
  const original = f.server.mock.calls.at(-1);
  expect(JSON.parse(original![2]!)).toEqual(messages.commit);
  expect((await f.read()).retryAt).toBe(now + 2);
  await f.restart();
  await expect(f.commit()).rejects.toThrow("lost commit response");
  await f.restart();
  await f.commit();
  expect(f.server.mock.calls.slice(-3)).toEqual([original, original, original]);
  expect(await f.read()).toMatchObject({
    receipt: messages.capability,
    tokenHash,
    status: "active",
    lastCommit: { body: original![2], signature: original![3] },
  });
  expect((await f.read()).attempt).toBeUndefined();
});

it("requires the exact pending installation, nonce, token and challenge window", async () => {
  const f = await fixture();
  expect(await f.challenge()).toBe(false);
  await f.prepare();
  await f.start();
  expect(await f.challenge({ ...messages.challenge, installationId: messages.intent.instanceHandle } as ApnsEnrollmentPayload)).toBe(false);
  expect(await f.challenge({ ...messages.challenge, nonce: messages.grant.grant } as ApnsEnrollmentPayload)).toBe(false);
  expect(await f.controller().receiveChallenge(await f.read(), messages.challenge as ApnsEnrollmentPayload, token, "rotated")).toBe(false);
  f.tick(120);
  expect(await f.challenge()).toBe(false);
  expect((await f.read()).attempt?.step).toBe("start");
});

it.each(["installationId", "instanceId", "instanceHandle"] as const)("rejects an intent with a different pinned %s", async (field) => {
  const f = await fixture();
  const old = await f.read();
  const altered = { ...messages.intent, [field]: field === "instanceId" ? "1".repeat(32) : messages.intent.instanceHandle };
  if (field === "instanceHandle") await f.store.write({ ...old, sender: messages.intent.installationId });
  f.server.mockResolvedValueOnce(response(200, altered));
  await f.prepare();
  expect(f.bind).not.toHaveBeenCalled();
  expect((await f.read()).status).toBe(field === "instanceHandle" ? "consentAgain" : "setupFailed");
});

it.each([
  [400, { error: "invalid_input" }, "setupFailed"],
  [401, { error: "session_expired" }, undefined],
  [404, { error: "missing" }, undefined],
  [409, { status: "registration_limit" }, "deviceLimit"],
  [413, { error: "payload_too_large" }, "setupFailed"],
  [429, { error: "too_many_requests" }, undefined],
  [503, { status: "unavailable" }, "serverUnavailable"],
] as const)("maps server prepare %s and observes Retry-After", async (status, body, expected) => {
  const f = await fixture();
  f.server.mockResolvedValueOnce(response(status, body, 81));
  await f.prepare();
  const state = await f.read();
  expect(state.status).toBe(expected);
  expect(state.intent).toBeUndefined();
  if (status === 404) expect(state.recovery).toBe("refused");
  if (status === 429 || status === 503) expect(state.retryAt).toBe(now + 81);
});

it.each([
  ["nonce_invalid", 409],
  ["attempt_spent", 409],
  ["capability_mismatch", 409],
  ["route_unavailable", 409],
  ["enrollment_rejected", 409],
  ["rate_limited", 429],
  ["time_out_of_window", 400],
] as const)("handles relay %s without inventing a receipt", async (code, status) => {
  const f = await fixture();
  await f.prepare();
  f.relay
    .mockResolvedValueOnce(response(200, messages.nonceIssued))
    .mockResolvedValueOnce(response(status, { status: code, relayTime: now, ...(status === 429 && { retryAfterSeconds: 100 }) }));
  await f.start();
  const state = await f.read();
  expect(state.receipt).toBeUndefined();
  if (code === "route_unavailable") expect(state.status).toBe("versionUnavailable");
  if (code === "enrollment_rejected" || code === "capability_mismatch") expect(state.recovery).toBe("refused");
  if (code === "rate_limited") expect(state.retryAt).toBe(now + 100);
  if (code === "nonce_invalid" || code === "attempt_spent") expect(state.retryAt).toBe(now + 31);
  if (code === "time_out_of_window") expect(state.status).toBe("setupFailed");
});

it.each(["installation_limit", "time_out_of_window", "payload_rejected", "enrollment_rejected"] as const)(
  "applies a named commit rejection %s",
  async (code) => {
    const f = await fixture();
    await f.prepare();
    await f.start();
    await f.challenge();
    await f.proof();
    f.server.mockResolvedValueOnce(response(code === "time_out_of_window" || code === "payload_rejected" ? 400 : 409, { status: code, relayTime: now }));
    await f.commit();
    const state = await f.read();
    expect(state.attempt).toBeUndefined();
    if (code === "installation_limit") expect(state.status).toBe("installationLimit");
    else if (code === "enrollment_rejected") expect(state.recovery).toBe("refused");
    else expect(state.status).toBe("setupFailed");
  },
);

it("uses the current key and replaces value for both renewal and token change", async () => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.challenge();
  await f.proof();
  await f.commit();
  await f.prepare();
  const rotated = messages.challenge.secret;
  await f.controller().start(await f.read(), rotated, "rotated");
  const [, , body] = f.relay.mock.calls.at(-1)!;
  expect(JSON.parse(body!)).toEqual({ ...messages.start, replaces: messages.capability.capabilityId, target: { ...target, deviceToken: rotated } });
  expect(await f.challenge()).toBe(false);
  expect((await f.read()).lastRenewalAt).toBe(now);
});

it.each([401, 429, 503, 404, 200])("resolves uncertain receipt replay on %s using the definitive-absence rule", async (status) => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.challenge();
  await f.proof();
  await f.commit();
  await f.prepare();
  const lastCommit = (await f.read()).lastCommit!;
  f.relay.mockResolvedValueOnce(response(200, messages.nonceIssued)).mockResolvedValueOnce(response(409, { status: "capability_mismatch", relayTime: now }));
  await f.start();
  f.server.mockResolvedValueOnce(response(status, status === 200 ? messages.capability : {}));
  await f.commit();
  expect(f.server.mock.calls.at(-1)?.slice(2)).toEqual([lastCommit.body, lastCommit.signature]);
  const state = await f.read();
  expect(state.recovery).toBe(status === 404 || status === 200 ? "refused" : undefined);
  expect(state.attempt?.step).toBe(status === 404 || status === 200 ? undefined : "commit");
});

it("obeys shared challenge fairness, short leases, lapsed leases and recovery cooldown", () => {
  const make = (profileId: string, end?: number, override = {}) => ({
    profileId,
    instanceHandle: profileId,
    leaseExpiresAt: end,
    lastRenewalAt: undefined,
    lastRecoveryAt: undefined,
    commitRetry: undefined,
    ...override,
  });
  const profiles = [
    make("a", now - 1),
    make("b", now + 30),
    make("quiet", now + 7 * 86400),
    make("locked", undefined, { commitRetry: "pending" }),
    make("recent", undefined, { lastRenewalAt: now - 1 }),
    make("recovering", undefined, { commitRetry: "refused", lastRecoveryAt: now - 1 }),
  ];
  const plan = planPushMaintenance({ profiles, challenges: [{ at: now - 1, instanceHandle: "a" }], now });
  expect(plan.next).toEqual({ profileId: "b", action: "renew" });
  expect(plan.deferred.map(({ reason }) => reason)).toEqual(
    expect.arrayContaining(["fair_share", "commit_retry_pending", "renewed_recently", "recovery_limit"]),
  );
  expect(planPushMaintenance({ profiles, challenges: [], now }).next).toEqual({ profileId: "a", action: "renew" });
});

it("clears the replica's delivery ledger and all enrolment state", async () => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  const ledger = deliveryLedger(f.replica);
  expect(await ledger.claim("reminder_due:r1", now + 200, now)).toBe(true);
  expect(await ledger.claim("reminder_due:r1", now + 200, now)).toBe(false);
  await clearPushTables(f.replica);
  await f.restart();
  expect(await f.read()).toEqual({ categories: [], defaults: 1 });
  expect(await f.replica.read("SELECT * FROM push_deliveries")).toEqual([]);
});

it("re-prepares an expired intent without requesting a relay nonce", async () => {
  const f = await fixture();
  await f.prepare();
  f.tick(messages.intent.expiresAt - now);
  await f.start();
  expect(f.server).toHaveBeenCalledTimes(2);
  expect(f.relay).not.toHaveBeenCalled();
});

it.each(["token change", "deadline"] as const)("discards a pending start after %s without resending", async (reason) => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  if (reason === "deadline") f.tick(120);
  const state = await f.read();
  await f.controller().start(state, token, reason === "token change" ? "rotated" : tokenHash);
  expect(f.relay).toHaveBeenCalledTimes(2);
  const next = await f.read();
  expect(next.attempt).toBeUndefined();
  expect(next.intent).toBeUndefined();
  expect(next.retryAt).toBe(now + (reason === "deadline" ? 600 : 31));
});

it("persists the accepted start, bounded deadline, and shared budget without resending", async () => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.restart();
  await f.start();
  expect(f.relay).toHaveBeenCalledTimes(2);
  expect(await f.read()).toMatchObject({
    attempt: { step: "start", accepted: true, deadline: now + 120 },
    challenges: [{ at: now, instanceHandle: messages.intent.instanceHandle }],
  });
});

it.each([0, 121])("does not sign a nonce with a %i-second lifetime", async (lifetime) => {
  const f = await fixture();
  await f.prepare();
  f.relay.mockResolvedValueOnce(response(200, { ...messages.nonceIssued, expiresAt: messages.nonceIssued.relayTime + lifetime }));
  await f.start();
  expect(f.relay).toHaveBeenCalledTimes(1);
  expect((await f.read()).attempt).toBeUndefined();
  expect((await f.read()).retryAt).toBe(now + 30);
});

it.each([
  [200, messages.started.nonce],
  [202, messages.challenge.secret],
])("does not accept an invalid start acknowledgement (%s)", async (status, nonce) => {
  const f = await fixture();
  await f.prepare();
  f.relay.mockResolvedValueOnce(response(200, messages.nonceIssued)).mockResolvedValueOnce(response(status, { ...messages.started, nonce }));
  await f.start();
  const attempt = (await f.read()).attempt;
  expect(attempt?.step).toBe("start");
  expect(attempt?.step === "start" && attempt.accepted).toBeUndefined();
  expect((await f.read()).retryAt).toBe(now + 30);
});

it.each(["intent", "attempt"] as const)("never sends proof after its %s expires", async (deadline) => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.challenge();
  const state = asProof(await f.read())!;
  if (deadline === "intent") state.intent = { ...state.intent!, expiresAt: now };
  else state.attempt.deadline = now;
  const before = f.relay.mock.calls.length;
  await f.controller().proof(state);
  expect(f.relay).toHaveBeenCalledTimes(before);
  const next = await f.read();
  expect(next.attempt).toBeUndefined();
  expect(next.intent).toBeUndefined();
  expect(next.retryAt).toBe(now + 30);
});

it.each([
  [503, messages.grant.nonce],
  [200, messages.challenge.secret],
])("will retry proof after an invalid grant (%s)", async (status, nonce) => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.challenge();
  f.relay.mockResolvedValueOnce(response(status, { ...messages.grant, nonce }));
  await f.proof();
  expect(await f.read()).toMatchObject({ attempt: { step: "proof" }, retryAt: now + 30 });
});

it("preserves the signed commit after capability mismatch even on a named payload rejection", async () => {
  const f = await fixture();
  await f.prepare();
  await f.start();
  await f.challenge();
  await f.proof();
  await f.commit();
  await f.prepare();
  f.relay.mockResolvedValueOnce(response(200, messages.nonceIssued)).mockResolvedValueOnce(response(409, { status: "capability_mismatch", relayTime: now }));
  await f.start();
  const commit = asCommit(await f.read())!.attempt;
  f.server.mockResolvedValueOnce(response(400, { status: "payload_rejected", relayTime: now }));
  await f.commit();
  expect(await f.read()).toMatchObject({ attempt: commit, retryAt: now + 30 });
});
