import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { reminders } from "../../../server/src/db/schema.ts";
import { pushCrypto } from "../../../server/src/mobile/push/relay.ts";
import { asCommit, asProof, Enrollment } from "../../src/notifications/enrollment.ts";
import {
  buildApnsAlert,
  buildApnsEnrollmentChallenge,
  computeEnrollmentReceipt,
  enrollmentProofSchema,
  enrollmentStartSchema,
  PUSH_SIGNATURE_HEADER,
  PUSH_VERSION_RANGE,
  readSenderProof,
  verifyPushAction,
} from "../../src/notifications/contract.ts";
import { eventKey, listPending, presentPending, removeAccountAlerts, resolveTap } from "../../src/notifications/delivery.ts";
import { clearPushTables, deliveryLedger, pushStore } from "../../src/notifications/store.ts";
import { ReplicaManager } from "../../src/storage/manager.ts";
import { nodeFiles, nodeSql } from "../storage/node-driver.ts";

const origin = "https://nibloft.example.test";
const relayOrigin = "https://relay.example.test";
const prefix = "/api/mobile/v1/push";
const route = { environment: "sandbox", topic: "dev.nibloft.ipad" };
const categories = ["comment_reply", "mention", "reminder_due"];
const seconds = () => Math.floor(Date.now() / 1000);
const bytes = (length) => randomBytes(length).toString("base64url");
const response = (status, body) => ({ status, body: JSON.stringify(body), headers: {} });

function fakeRelay() {
  const starts = new Map();
  const grants = new Map();
  const capabilities = new Map();
  const deliveries = [];
  const revocations = [];
  return {
    deliveries,
    revocations,
    challenge: (id) => starts.get(id).challenge,
    async transport(path, request) {
      if (path === "/discovery") return response(200, PUSH_VERSION_RANGE);
      if (path === "/v1/nonce") return response(200, { nonce: bytes(32), expiresAt: seconds() + 120, relayTime: seconds() });
      const { instanceHandle, signature } = readSenderProof(request.headers);
      const body = JSON.parse(request.body);
      if (path === "/v1/enrollment/redeem") {
        expect(verifyPushAction(pushCrypto, { action: "enrollment-redeem", body: { ...body, instanceHandle } }, signature)).toBe(true);
        expect(grants.get(body.grant)).toBe(body.installationId);
        grants.delete(body.grant);
        const receipt = { instanceHandle, installationId: body.installationId, capabilityId: bytes(24), expiresAt: body.expiresAt };
        capabilities.set(receipt.capabilityId, receipt);
        return response(200, receipt);
      }
      if (path === "/v1/feedback") return response(200, { status: "active" });
      if (path === "/v1/send") {
        expect(verifyPushAction(pushCrypto, { action: "send", body: { ...body, instanceHandle } }, signature)).toBe(true);
        const eventHandle = bytes(24);
        const lease = capabilities.get(body.capabilityId);
        expect(lease.instanceHandle).toBe(instanceHandle);
        deliveries.push(
          buildApnsAlert(body.kind, { eventHandle, collapseId: bytes(32), acceptedAt: seconds() }, { ...route, installationId: lease.installationId }).payload,
        );
        return response(202, { status: "accepted", eventHandle });
      }
      if (path === "/v1/installation/revoke/sender") {
        expect(verifyPushAction(pushCrypto, { action: "sender-revoke", body }, signature)).toBe(true);
        revocations.push(body.installationId);
        for (const [id, lease] of capabilities) if (lease.installationId === body.installationId) capabilities.delete(id);
        return response(200, { status: "revoked" });
      }
      throw new Error("Unexpected fake relay route");
    },
    async appRequest(_method, path, text, signature) {
      if (path === "/v1/nonce") return this.transport(path);
      if (path === "/v1/enrollment/start") {
        const start = enrollmentStartSchema.parse(JSON.parse(text));
        expect(verifyPushAction(pushCrypto, { action: "enrollment-start", body: start }, signature)).toBe(true);
        const challenge = buildApnsEnrollmentChallenge(start.target, start.installationId, start.nonce, bytes(32)).payload;
        starts.set(start.installationId, { start, challenge });
        return response(202, { nonce: start.nonce, expiresAt: seconds() + 120 });
      }
      if (path === "/v1/enrollment/proof") {
        const proof = enrollmentProofSchema.parse(JSON.parse(text));
        const { start, challenge } = starts.get(proof.installationId);
        expect(verifyPushAction(pushCrypto, { action: "enrollment-proof", body: proof }, signature)).toBe(true);
        expect(proof.nonce).toBe(challenge.nonce);
        expect(proof.receipt).toBe(computeEnrollmentReceipt(pushCrypto, challenge.secret, start));
        const grant = bytes(32);
        grants.set(grant, proof.installationId);
        return response(200, { nonce: proof.nonce, grant, expiresAt: seconds() + 120 });
      }
      throw new Error("Unexpected app relay route");
    },
  };
}

it("enrols two accounts, presents and resolves replies, mentions and reminders, then cleans up after loss of access and sign-out", async () => {
  const fake = fakeRelay();
  const app = await makeApp(undefined, { APP_URL: origin, MOBILE_PUSH_RELAY_ORIGIN: relayOrigin }, { mobilePushTransport: fake.transport.bind(fake) });
  const dir = await mkdtemp(join(tmpdir(), "nibloft-real-push-"));
  const closes = [];
  try {
    const admin = await setupAdmin(app);
    const reader = await inviteUser(app, admin, { name: "Reader", email: "reader@example.test", password: "test-reader-password" });
    const another = await inviteUser(app, admin, { name: "Another", email: "another@example.test", password: "test-another-password" });
    const anon = new Client(app);
    await app.mobilePush.drain();
    const discovery = (await anon.get("/api/mobile/discovery")).json();
    expect(discovery.operations.push.relayOrigin).toBe(relayOrigin);
    const manager = new ReplicaManager(nodeSql, nodeFiles(dir));
    const token = bytes(32);
    const osAlerts = new Map();
    const scheduled = new Set();
    const center = {
      schedule: async (id, title, body, due) => {
        if (due) scheduled.add(id);
        else osAlerts.set(id, { id, title, body });
      },
      scheduled: async () => [...scheduled],
      delivered: async () => [...osAlerts.values()],
      removeDelivered: async (ids) => {
        for (const id of ids) osAlerts.delete(id);
      },
      removeScheduled: async (ids) => {
        for (const id of ids) scheduled.delete(id);
      },
    };

    async function install(browser) {
      const session = await signInDevice(anon, browser, {}, origin);
      const auth = bearer(session.access_token);
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const installationId = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
      const accountId = await browser.id();
      const partition = accountId;
      const replica = await manager.open({ canonicalOrigin: origin, instanceId: discovery.instanceId, accountId });
      closes.push(() => replica.close());
      const store = pushStore(replica);
      await store.write({ categories, installationId });
      const request = async (method, path, body, signature) => {
        const result = await anon.request(method, prefix + path, body, {
          ...auth,
          ...(body && { "content-type": "application/json" }),
          ...(signature && { [PUSH_SIGNATURE_HEADER]: signature }),
        });
        return { status: result.statusCode, headers: result.headers, body: result.body };
      };
      const crypto = {
        sign: async (encoded) => sign(null, Buffer.from(encoded, "base64url"), privateKey).toString("base64url"),
        hmac: async (secret, encoded) =>
          Buffer.from(pushCrypto.hmacSha256(Buffer.from(secret, "base64url"), Buffer.from(encoded, "base64url"))).toString("base64url"),
      };
      const enroll = new Enrollment({
        instanceId: discovery.instanceId,
        server: request,
        relay: fake.appRequest.bind(fake),
        route,
        store,
        crypto,
        now: seconds,
        bind: async () => {},
      });
      await enroll.prepare(await store.read());
      expect((await request("PATCH", "/registration", JSON.stringify({ installationId, categories }))).status).toBe(200);
      await enroll.start(await store.read(), token, "shared-token");
      expect(await enroll.receiveChallenge(await store.read(), fake.challenge(installationId), token, "shared-token")).toBe(true);
      await enroll.proof(asProof(await store.read()));
      await enroll.commit(asCommit(await store.read()));
      await app.mobilePush.drain();
      await enroll.commit(asCommit(await store.read()));
      expect((await store.read()).status).toBe("active");
      let live = true;
      return {
        session,
        accountId,
        partition,
        request,
        store,
        replica,
        installationId,
        categories,
        server: request,
        live: () => live,
        end: () => {
          live = false;
        },
        ...deliveryLedger(replica),
        copy: async (event) => ({ title: event.kind, body: "A locally saved title" }),
      };
    }

    const a = await install(reader);
    const b = await install(another);
    expect(a.installationId).not.toBe(b.installationId);
    const pageId = await admin.createPage(await admin.personalWorkspace(), "Confidential page");
    expect((await admin.put(`/api/pages/${pageId}/shares`, { userId: a.accountId, role: "commenter" })).statusCode).toBe(200);
    const thread = (await reader.post(`/api/pages/${pageId}/comments`, { body: "Original comment" })).json().thread;
    expect((await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: "A private reply" })).statusCode).toBe(200);
    expect((await admin.post(`/api/pages/${pageId}/comments`, { body: `A private mention <@${a.accountId}>` })).statusCode).toBe(200);
    const reminder = {
      id: randomUUID(),
      mentionId: randomUUID(),
      userId: a.accountId,
      pageId,
      remindAt: new Date(Date.now() - 1000),
      date: "2026-01-01",
      text: "A private reminder",
    };
    app.db.insert(reminders).values(reminder).run();
    await app.notifier.tick();
    await app.mobilePush.drain();
    const events = await listPending(a);
    expect(events.map(({ kind }) => kind).sort()).toEqual(categories);
    expect(await listPending(b)).toEqual([]);
    expect(fake.deliveries).toHaveLength(3);
    expect(fake.deliveries.every(({ installationId }) => installationId === a.installationId)).toBe(true);
    expect(await presentPending(center, a, events, seconds())).toBe(true);
    expect(await presentPending(center, a, events, seconds())).toBe(false);
    expect(osAlerts.size).toBe(3);
    for (const { eventHandle, destination } of events) {
      expect(eventHandle).toBeTruthy();
      expect(await resolveTap(a, eventHandle, () => true)).toEqual({ destination });
      expect(await resolveTap(b, eventHandle, () => true)).toEqual({ failure: "missing" });
      expect((await b.request("POST", "/resolve", JSON.stringify({ installationId: a.installationId, eventHandle }))).status).toBe(404);
    }
    expect((await admin.delete(`/api/pages/${pageId}/shares/${a.accountId}`)).statusCode).toBe(200);
    for (const { eventHandle } of events) expect(await resolveTap(a, eventHandle, () => true)).toEqual({ failure: "missing" });
    expect(await listPending(a)).toEqual([]);
    expect((await a.request("DELETE", "/registration", JSON.stringify({ installationId: a.installationId }))).status).toBe(204);
    await app.mobilePush.drain();
    expect(fake.revocations).toContain(a.installationId);
    expect((await anon.post("/api/oauth/revoke", { token: a.session.refresh_token })).statusCode).toBe(200);
    expect((await a.request("POST", "/pending", JSON.stringify({ installationId: a.installationId }))).status).toBe(401);
    a.end();
    await removeAccountAlerts(center, a.partition, a.installationId);
    await clearPushTables(a.replica);
    expect(osAlerts.size).toBe(0);
    expect(scheduled.size).toBe(0);
    expect(await a.store.read()).toEqual({ categories: [], defaults: 1 });
    expect(await a.replica.read("SELECT * FROM push_deliveries")).toEqual([]);
    expect(new Set(events.map(eventKey)).size).toBe(3);
    expect((await b.store.read()).status).toBe("active");
  } finally {
    for (const close of closes.reverse()) await close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
    await removeTestTempDir(dir);
  }
}, 60_000);
