import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// Lost replies and key reuse against the real relay and server.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { pushCrypto, relayTransport as serverRelayTransport } from "../../../server/src/mobile/push/relay.ts";
import { setupEnrolled, clientHeader } from "../../../push-relay/test/enrollment-support.ts";
import { asCommit, asProof, Enrollment, needsReplacementKey } from "../../src/notifications/enrollment";
import { apnsEnrollmentPayloadSchema, PUSH_SIGNATURE_HEADER } from "../../src/notifications/contract";
import { relayTransport } from "../../src/notifications/relay";
import { pushStore } from "../../src/notifications/store";

import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const origin = "https://nibloft.example.test";
const relayOrigin = "https://relay.example.test";
const prefix = "/api/mobile/v1/push";
const route = { environment: "sandbox", topic: "dev.nibloft.ipad" };
const categories = ["comment_reply", "mention", "reminder_due"];
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

async function world() {
  const h = await setupEnrolled();
  h.advance(Math.floor((Date.now() - h.now()) / 1000));
  const serverTransport = serverRelayTransport(h.relay.origin);
  const app = await makeApp(
    undefined,
    { APP_URL: origin, MOBILE_PUSH_RELAY_ORIGIN: relayOrigin },
    {
      mobilePushTransport: (path, request) => serverTransport(path, { ...request, headers: { ...request.headers, [clientHeader]: "198.51.100.20" } }),
    },
  );
  const wire = async (request) => {
    const url = new URL(request.url);
    const response = await fetch(h.relay.origin + url.pathname, {
      method: request.method,
      headers: { ...request.headers, [clientHeader]: "198.51.100.30" },
      body: request.body ?? undefined,
      redirect: "manual",
    });
    const body = await response.text();
    return { status: response.status, headers: Object.fromEntries(response.headers), body };
  };
  const relay = relayTransport(relayOrigin, wire);
  const dir = await mkdtemp(join(tmpdir(), "push-faults-"));
  const admin = await setupAdmin(app);
  const reader = await inviteUser(app, admin, { name: "Reader", email: "reader@example.test", password: "test-reader-password" });
  const anon = new Client(app);
  await app.mobilePush.drain();
  const discovery = (await anon.get("/api/mobile/discovery")).json();
  const manager = new ReplicaManager(nodeSql, nodeFiles(dir));
  const accountId = await reader.id();
  const replica = await manager.open({ canonicalOrigin: origin, instanceId: discovery.instanceId, accountId });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const installationId = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  const crypto = {
    sign: async (encoded) => sign(null, Buffer.from(encoded, "base64url"), privateKey).toString("base64url"),
    hmac: async (secret, encoded) =>
      Buffer.from(pushCrypto.hmacSha256(Buffer.from(secret, "base64url"), Buffer.from(encoded, "base64url"))).toString("base64url"),
  };
  async function device(sessionAccess, store = pushStore(replica)) {
    const server = async (method, path, body, signature) => {
      const result = await anon.request(method, prefix + path, body, {
        ...bearer(sessionAccess),
        ...(body && { "content-type": "application/json" }),
        ...(signature && { [PUSH_SIGNATURE_HEADER]: signature }),
      });
      return { status: result.statusCode, headers: result.headers, body: result.body };
    };
    const enroll = new Enrollment({
      instanceId: discovery.instanceId,
      server: server,
      relay,
      route,
      store,
      crypto,
      now: () => h.seconds(),
      bind: async () => {},
    });
    return { server, enroll, store };
  }
  async function challengeFor(nonce) {
    const found = () =>
      h.fake.requests.find((item) => {
        if (item.headers["apns-push-type"] !== "background") return false;
        const body = JSON.parse(item.body);
        return body.installationId === installationId && body.nonce === nonce;
      });
    await h.until(() => Boolean(found()), 5000);
    return apnsEnrollmentPayloadSchema.parse(JSON.parse(found().body));
  }
  return {
    h,
    app,
    relay,
    anon,
    reader,
    installationId,
    device,
    challengeFor,
    replica,
    async close() {
      await replica.close();
      await app.close();
      app.db.$client.close();
      await removeTestTempDir(app.config.dataDir);
      await removeTestTempDir(dir);
      await h.close();
    },
  };
}

it("lost proof reply (relay granted): what the journal does next", async () => {
  const w = await world();
  try {
    const session = await signInDevice(w.anon, w.reader, {}, origin);
    const { enroll, store, server } = await w.device(session.access_token);
    await store.write({ categories: [...categories], installationId: w.installationId, sessionId: "s" });
    await enroll.prepare(await store.read());
    await server("PATCH", "/registration", JSON.stringify({ installationId: w.installationId, categories }));
    const token = randomBytes(32).toString("base64url");
    await enroll.start(await store.read(), token, hashOf(token));
    const started = await store.read();
    const challenge = await w.challengeFor(started.attempt.nonce);
    expect(await enroll.receiveChallenge(started, challenge, token, hashOf(token))).toBe(true);
    const proofState = asProof(await store.read());
    // The relay processes the proof but the reply never reaches the device:
    const lost = await w.relay("POST", "/v1/enrollment/proof", proofState.attempt.signed.body, proofState.attempt.signed.signature);
    expect(lost.status).toBe(200);
    // Relaunch: the journal resends the same proof.
    await enroll.proof(asProof(await store.read()));
    const after = await store.read();
    expect(after.attempt?.step).toBe("commit");
    await enroll.commit(asCommit(after));
    await w.app.mobilePush.drain();
    await enroll.commit(asCommit({ ...(await store.read()), retryAt: undefined }));
    expect((await store.read()).status).toBe("active");
  } finally {
    await w.close();
  }
}, 120_000);

it("lost commit reply (server redeemed): the exact signed retry recovers the receipt", async () => {
  const w = await world();
  try {
    const session = await signInDevice(w.anon, w.reader, {}, origin);
    const { enroll, store, server } = await w.device(session.access_token);
    await store.write({ categories: [...categories], installationId: w.installationId, sessionId: "s" });
    await enroll.prepare(await store.read());
    const token = randomBytes(32).toString("base64url");
    await enroll.start(await store.read(), token, hashOf(token));
    const started = await store.read();
    const challenge = await w.challengeFor(started.attempt.nonce);
    await enroll.receiveChallenge(started, challenge, token, hashOf(token));
    await enroll.proof(asProof(await store.read()));
    const commit = asCommit(await store.read());
    expect((await server("POST", "/registration/commit", commit.attempt.signed.body, commit.attempt.signed.signature)).status).toBe(202);
    await w.app.mobilePush.drain();
    const lost = await server("POST", "/registration/commit", commit.attempt.signed.body, commit.attempt.signed.signature);
    expect(lost.status).toBe(200);
    await enroll.commit(asCommit(await store.read()));
    const after = await store.read();
    expect(after.status).toBe("active");
  } finally {
    await w.close();
  }
}, 120_000);

it("a surviving Keychain key reused by a new session after the old one was retired", async () => {
  const w = await world();
  try {
    const one = await signInDevice(w.anon, w.reader, {}, origin);
    const first = await w.device(one.access_token);
    await first.store.write({ categories: [...categories], installationId: w.installationId, sessionId: "one" });
    await first.enroll.prepare(await first.store.read());
    expect((await first.store.read()).sender).toBeTruthy();
    // Replica lost (reinstall) but the ThisDeviceOnly Keychain key survives; new sign-in => new session.
    const two = await signInDevice(w.anon, w.reader, {}, origin);
    const fresh = { categories: [...categories], installationId: w.installationId, sessionId: "two", status: "finishing" };
    let saved = fresh;
    const store = { read: async () => saved, write: async (s) => void (saved = s) };
    const second = await w.device(two.access_token, store);
    await second.enroll.prepare(fresh);
    expect(saved.sender).toBeUndefined();
    expect(needsReplacementKey(saved)).toBe(true);
    const freshKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
    await second.enroll.prepare({ ...fresh, installationId: freshKey });
    expect(saved.intent).toMatchObject({ installationId: freshKey });
    expect(saved.sender).toBeTruthy();
  } finally {
    await w.close();
  }
}, 120_000);

it("a start whose reply was lost is resent with the same nonce after relaunch", async () => {
  const w = await world();
  try {
    const session = await signInDevice(w.anon, w.reader, {}, origin);
    const { enroll, store } = await w.device(session.access_token);
    await store.write({ categories: [...categories], installationId: w.installationId, sessionId: "s" });
    await enroll.prepare(await store.read());
    const token = randomBytes(32).toString("base64url");
    // Simulate: journal written with sentAt, relay accepted, reply lost.
    await enroll.start(await store.read(), token, hashOf(token));
    const s1 = await store.read();
    expect(s1.attempt).toMatchObject({ step: "start", accepted: true });
    // Roll the journal back to the crash checkpoint.
    await store.write({ ...s1, attempt: { ...s1.attempt, accepted: undefined } });
    await enroll.start(await store.read(), token, hashOf(token));
    const s2 = await store.read();
    expect(s2.attempt).toMatchObject({ step: "start", nonce: s1.attempt.nonce, accepted: true });
  } finally {
    await w.close();
  }
}, 120_000);
