import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import Database from "better-sqlite3";
import * as contract from "@nibloft/mobile-push-contract";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  CAPABILITY_TTL_SECONDS,
  DELIVERY_TTL_SECONDS,
  MIN_LEASE_SECONDS,
  enrollmentRedeemSchema,
  feedbackRequestSchema,
  installationRevokeSchema,
  PUSH_INSTANCE_HEADER,
  PUSH_SIGNATURE_HEADER,
  PUSH_VERSION_RANGE,
  pushSigningBytes,
  readSenderProof,
  sendRequestSchema,
  verifyPushAction,
  type CapabilityReceipt,
  type PushAlertKind,
  type RegistrationCommit,
  type RegistrationIntent,
} from "@nibloft/mobile-push-contract";
import { afterEach, expect, it, vi } from "vitest";
import { reminders } from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { fullBackupZip } from "../src/backups.js";
import { hashToken } from "../src/auth/tokens.js";
import { syncMentions } from "../src/mentions.js";
import { openDb } from "../src/db/index.js";
import { createRelayClient, loadPushSigner, pushCrypto, relayTransport, type RelayTransport } from "../src/mobile/push/relay.js";
import { enqueueDuePushReminder } from "../src/mobile/push/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const origin = "https://nibloft.example.test";
const relayOrigin = "https://relay.example.test";
const pushPath = "/api/mobile/v1/push";
const registration = "/registration";
const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
const leaseSeconds = CAPABILITY_TTL_SECONDS - 12 * 60 * 60;
const relayResponse = (status: number, body: object) => ({ status, body: JSON.stringify(body) });
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
    app.db.$client.close();
    removeTestTempDirSync(app.config.dataDir);
  }
});

class StubRelay {
  receipts = new Map<string, CapabilityReceipt>();
  dedupe = new Map<string, string>();
  sends: { raw: string; instance: string }[] = [];
  revokes: { instanceHandle: string; installationId: string }[] = [];
  invalid = new Set<string>();
  unknown = new Set<string>();
  relaySeconds = seconds;
  sendResult?: (send: ReturnType<typeof sendRequestSchema.parse>) => ReturnType<typeof relayResponse> | undefined;
  discoveryDown = false;
  feedbackResult?: () => ReturnType<typeof relayResponse>;
  revokeDown = false;
  enforceClock = false;
  sendFailure?: () => ReturnType<typeof relayResponse> | Promise<ReturnType<typeof relayResponse>>;
  redeemFailure?: (receipt: CapabilityReceipt) => ReturnType<typeof relayResponse> | Promise<ReturnType<typeof relayResponse>>;
  issueReceipt?: (receipt: CapabilityReceipt) => CapabilityReceipt;
  version = PUSH_VERSION_RANGE as { minContractVersion: number; contractVersion: number };
  calls: string[] = [];
  errors: unknown[] = [];

  fail(status: number, reason: string, extra: object = {}) {
    return relayResponse(status, { status: reason, relayTime: this.relaySeconds(), ...extra });
  }

  transport: RelayTransport = async (path, req) => {
    this.calls.push(path);
    expect(req.signal).toBeInstanceOf(AbortSignal);
    if (path === "/discovery") return this.discoveryDown ? relayResponse(503, {}) : relayResponse(200, this.version);
    if (path === "/v1/nonce") return relayResponse(200, { nonce: random(32), expiresAt: seconds() + 120, relayTime: seconds() });
    try {
      const sender = readSenderProof(req.headers)!;
      expect(Object.keys(req.headers).sort()).toEqual(["accept", "content-type", PUSH_INSTANCE_HEADER, PUSH_SIGNATURE_HEADER].sort());
      const instanceHandle = sender.instanceHandle;
      const body: unknown = JSON.parse(req.body!);
      if (path === "/v1/enrollment/redeem") {
        const redeem = enrollmentRedeemSchema.parse(body);
        expect(verifyPushAction(pushCrypto, { action: "enrollment-redeem", body: { ...redeem, instanceHandle } }, sender.signature)).toBe(true);
        const duration = redeem.expiresAt - this.relaySeconds();
        if (this.enforceClock && (duration < MIN_LEASE_SECONDS || duration > CAPABILITY_TTL_SECONDS)) return this.fail(400, "time_out_of_window");
        const receipt = { instanceHandle, installationId: redeem.installationId, capabilityId: random(24), expiresAt: redeem.expiresAt };
        if (this.redeemFailure) return this.redeemFailure(receipt);
        this.receipts.set(receipt.capabilityId, receipt);
        return relayResponse(200, this.issueReceipt?.(receipt) ?? receipt);
      }
      if (path === "/v1/installation/revoke/sender") {
        const revoke = installationRevokeSchema.parse(body);
        expect(revoke.instanceHandle).toBe(instanceHandle);
        expect(verifyPushAction(pushCrypto, { action: "sender-revoke", body: revoke }, sender.signature)).toBe(true);
        this.revokes.push({ instanceHandle, installationId: revoke.installationId });
        if (this.revokeDown) return relayResponse(503, {});
        return relayResponse(200, { status: "revoked" });
      }
      if (path === "/v1/feedback") {
        const feedback = feedbackRequestSchema.parse(body);
        expect(verifyPushAction(pushCrypto, { action: "feedback", body: { ...feedback, instanceHandle } }, sender.signature)).toBe(true);
        if (this.feedbackResult) return this.feedbackResult();
        if (this.invalid.has(feedback.capabilityId)) return this.fail(410, "token_invalid");
        if (this.unknown.has(feedback.capabilityId)) return this.fail(404, "capability_unknown");
        return relayResponse(200, { status: "active" });
      }
      const alert = sendRequestSchema.parse(body);
      this.sends.push({ raw: req.body!, instance: instanceHandle });
      const receipt = this.receipts.get(alert.capabilityId);
      expect(receipt?.instanceHandle).toBe(instanceHandle);
      expect(verifyPushAction(pushCrypto, { action: "send", body: { ...alert, instanceHandle } }, sender.signature)).toBe(true);
      if (this.unknown.has(alert.capabilityId)) return this.fail(404, "capability_unknown");
      if (this.invalid.has(alert.capabilityId)) return this.fail(410, "token_invalid");
      const custom = this.sendResult?.(alert);
      if (custom) return custom;
      const duration = alert.expiresAt - this.relaySeconds();
      if (this.enforceClock && (duration <= 0 || duration > DELIVERY_TTL_SECONDS)) return this.fail(400, "time_out_of_window");
      const key = `${instanceHandle}:${receipt!.installationId}:${alert.idempotencyKey}`;
      const previous = this.dedupe.get(key);
      const eventHandle = previous ?? random(24);
      this.dedupe.set(key, eventHandle);
      if (this.sendFailure) return this.sendFailure();
      return relayResponse(previous ? 200 : 202, { status: previous ? "deduplicated" : "accepted", eventHandle });
    } catch (error) {
      this.errors.push(error);
      throw error;
    }
  };
}

async function instance(relay?: StubRelay, extra: Parameters<typeof makeApp>[2] = {}, issuer = origin) {
  const app = await makeApp(
    undefined,
    { APP_URL: issuer, ...(relay ? { MOBILE_PUSH_RELAY_ORIGIN: relayOrigin } : {}) },
    {
      mobilePushTransport: relay?.transport,
      ...extra,
    },
  );
  apps.push(app);
  const admin = await setupAdmin(app);
  await app.mobilePush.drain();
  return { app, admin, anon: new Client(app), sql: app.db.$client };
}

function install() {
  const keys = generateKeyPairSync("ed25519");
  const installationId = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  return {
    installationId,
    signature: (body: RegistrationCommit) => sign(null, pushSigningBytes({ action: "registration-commit", body }), keys.privateKey).toString("base64url"),
  };
}
type Install = ReturnType<typeof install>;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

async function device(app: FastifyInstance, browser: Client, keys = install()) {
  const anon = new Client(app);
  const token = await signInDevice(anon, browser, {}, app.config.appUrl);
  const auth = bearer(token.access_token);
  const call = (method: string, route: string, payload?: unknown, headers: Record<string, string> = {}) =>
    anon.request(method, pushPath + route, payload, { ...auth, ...headers });
  const body = { installationId: keys.installationId };
  const makeCommit = (intent: RegistrationIntent) => {
    const { instanceHandle, installationId, instanceId, intentId } = intent;
    return { instanceHandle, installationId, instanceId, intentId, grant: random(32) };
  };
  return {
    keys,
    body,
    call,
    token,
    auth,
    makeCommit,
    prepare: () => call("POST", registration + "/prepare", body),
    submit: (commit: RegistrationCommit, signer: Install = keys) =>
      call("POST", registration + "/commit", commit, { [PUSH_SIGNATURE_HEADER]: signer.signature(commit) }),
    categories: (categories: PushAlertKind[]) => call("PATCH", registration, { ...body, categories }),
    pending: () => call("POST", "/pending", body),
    resolve: (eventHandle: string) => call("POST", "/resolve", { ...body, eventHandle }),
    remove: () => call("DELETE", registration, body),
    state: () => call("GET", registration),
  };
}
type Device = Awaited<ReturnType<typeof device>>;

async function enroll(app: FastifyInstance, d: Device, kinds: PushAlertKind[]) {
  const intent = ok(await d.prepare()) as RegistrationIntent;
  const commit = d.makeCommit(intent);
  expect(ok(await d.submit(commit), 202)).toEqual({ status: "pending" });
  ok(await d.categories(kinds));
  await app.mobilePush.drain();
  const receipt = ok(await d.submit(commit)) as CapabilityReceipt;
  return { intent, commit, receipt };
}

async function reader(fixture: Awaited<ReturnType<typeof instance>>) {
  const { app, admin } = fixture;
  const browser = await inviteUser(app, admin, { name: "Reader Person", email: "private-name@example.test", password: "reader-password" });
  const userId = await browser.id();
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Confidential page title");
  const share = () => admin.put(`/api/pages/${pageId}/shares`, { userId, role: "commenter" });
  ok(await share());
  const mention = async () => ok(await admin.post(`/api/pages/${pageId}/comments`, { body: `Confidential comment text <@${userId}>` })).thread;
  return { browser, userId, pageId, mention, share, revokeShare: () => admin.delete(`/api/pages/${pageId}/shares/${userId}`) };
}

function insertReminder(app: FastifyInstance, userId: string, pageId: string) {
  const r = {
    id: randomUUID(),
    mentionId: randomUUID(),
    userId,
    pageId,
    remindAt: new Date(Date.now() - 1_000),
    date: "2026-01-01",
    text: "Confidential reminder text",
  };
  app.db.insert(reminders).values(r).run();
  return r;
}

it("enrols separate instances and installs, requires category consent and sends only the signed wire fields", async () => {
  const relay = new StubRelay();
  const first = await instance(relay);
  const second = await instance(relay);
  const r = await reader(first);
  const other = await reader(second);
  const a = await device(first.app, r.browser);
  const b = await device(first.app, r.browser);
  const c = await device(second.app, other.browser);
  const off = await device(first.app, r.browser);
  const ea = await enroll(first.app, a, ["mention"]);
  const eb = await enroll(first.app, b, ["reminder_due"]);
  const ec = await enroll(second.app, c, ["mention"]);
  expect(ec.receipt.instanceHandle).not.toBe(ea.receipt.instanceHandle);
  expect(ec.intent.instanceId).not.toBe(ea.intent.instanceId);
  expect((await first.anon.get("/api/mobile/discovery")).json().operations.push).toEqual({ registration: true, contractVersion: 1, relayOrigin });
  expect(ok(await off.state())).toEqual({ status: "unregistered", categories: [], available: true });
  const thread = await r.mention();
  await r.mention(); // A second queued mention has a pending item but no second banner.
  await other.mention();
  const due = insertReminder(first.app, r.userId, r.pageId);
  await first.app.notifier.tick();
  // A refused category must never take a slot, even if the worker would filter it again.
  expect(first.sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(3);
  await first.app.mobilePush.drain();
  await second.app.mobilePush.drain();
  expect(relay.errors).toEqual([]);
  expect(relay.sends.map(({ raw }) => JSON.parse(raw).kind)).toEqual(["reminder_due", "mention", "mention"]);
  const expected = [
    [eb.receipt, "reminder_due"],
    [ea.receipt, "mention"],
    [ec.receipt, "mention"],
  ] as const;
  for (const [index, { raw, instance }] of relay.sends.entries()) {
    const [lease, kind] = expected[index]!;
    const parsed = sendRequestSchema.parse(JSON.parse(raw));
    expect(raw).toBe(JSON.stringify({ capabilityId: lease.capabilityId, idempotencyKey: parsed.idempotencyKey, kind, expiresAt: parsed.expiresAt }));
    expect(instance).toBe(lease.instanceHandle);
    for (const secret of [
      r.userId,
      r.pageId,
      thread.id,
      thread.comments[0].id,
      a.keys.installationId,
      due.id,
      "Confidential",
      "Reader Person",
      "private-name@",
    ]) {
      expect(raw).not.toContain(secret);
    }
  }
  const pending = ok(await a.pending()).events;
  expect(pending).toHaveLength(2);
  expect(pending[0].eventHandle).toBeNull();
  const eventHandle = pending[1].eventHandle;
  expect(ok(await a.resolve(eventHandle))).toMatchObject({
    kind: "mention",
    destination: { pageId: r.pageId, threadId: thread.id, commentId: thread.comments[0].id },
  });
  expect(ok(await b.pending()).events).toMatchObject([{ kind: "reminder_due", destination: { reminderId: due.id } }]);
  expect((await b.call("POST", "/resolve", { ...a.body, eventHandle })).statusCode).toBe(404);
  expect((await c.resolve(eventHandle)).statusCode).toBe(404);
  expect((await off.pending()).statusCode).toBe(404);
  ok(await a.categories([]));
  expect(ok(await a.pending()).events).toEqual([]);
  expect((await a.resolve(eventHandle)).statusCode).toBe(404);
  ok(await a.remove(), 204);
  await first.app.mobilePush.drain();
  expect(relay.revokes).toContainEqual({ instanceHandle: ea.receipt.instanceHandle, installationId: a.keys.installationId });
  expect(ok(await a.state()).status).toBe("unregistered");
}, 60_000);

it("checks install ownership, signatures, raw duplicate members, intent expiry and exact receipt replay", async () => {
  const { app, admin } = await instance(new StubRelay());
  const a = await device(app, admin);
  const b = await device(app, admin, a.keys);
  const headers = { "content-type": "application/json" };
  const bad = await a.call(
    "POST",
    registration + "/prepare",
    `{"installationId":"${a.keys.installationId}","installationId":"${a.keys.installationId}"}`,
    headers,
  );
  expect(bad.statusCode).toBe(400);
  expect(bad.headers["cache-control"]).toBe("no-store");
  expect((await a.call("POST", registration + "/prepare", { ...a.body, deviceToken: "secret" })).statusCode).toBe(400);
  expect((await a.call("POST", registration + "/prepare", JSON.stringify({ ...a.body, over: "x".repeat(2050) }), headers)).statusCode).toBe(413);
  const expired = a.makeCommit(ok(await a.prepare()));
  expect((await b.prepare()).statusCode).toBe(404);
  expect((await b.submit(expired)).statusCode).toBe(404);
  app.db.$client.prepare("UPDATE mobile_push_installations SET intent_until = ?").run(seconds());
  expect((await a.submit(expired)).statusCode).toBe(404);
  const current = a.makeCommit(ok(await a.prepare()));
  expect((await a.submit(current, install())).statusCode).toBe(404);
  expect((await a.submit({ ...current, instanceId: "a".repeat(32) })).statusCode).toBe(404);
  ok(await a.submit(current), 202);
  expect((await a.submit({ ...current, grant: random(32) })).statusCode).toBe(404);
  await app.mobilePush.drain();
  const receipt = ok(await a.submit(current));
  expect(ok(await a.submit(current))).toEqual(receipt);
  expect((await a.submit(current, install())).statusCode).toBe(404);
  expect((await b.submit(current)).statusCode).toBe(404);
  ok(await b.remove(), 204);
  expect(ok(await a.state()).status).toBe("active");
});

it("enqueues durably, deduplicates a repeated reminder and retries identical bytes after an ambiguous relay response", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["reminder_due"]);
  const now = new Date();
  const due = insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick(now);
  enqueueDuePushReminder(app.db, due, now);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(1);
  relay.sendFailure = () => relayResponse(503, { status: "unavailable" });
  await app.mobilePush.drain(+now);
  expect(relay.sends).toHaveLength(1);
  await app.mobilePush.drain(+now + 1_000);
  expect(relay.sends).toHaveLength(1);
  relay.sendFailure = undefined;
  await app.mobilePush.drain(+now + 2_000);
  expect(relay.sends).toHaveLength(2);
  expect(relay.sends[0]).toEqual(relay.sends[1]);
  expect(relay.dedupe.size).toBe(1);
  expect(ok(await d.pending()).events[0].eventHandle).toBe([...relay.dedupe.values()][0]);
  enqueueDuePushReminder(app.db, due, now);
  await app.mobilePush.drain(+now + 3_000);
  expect(relay.sends).toHaveLength(2);
});

it("drops delivery at expiry and on definitive rejection, and honors relay backoff", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["reminder_due"]);
  const now = Date.now();
  const due = async () => {
    insertReminder(app, r.userId, r.pageId);
    await app.notifier.tick(new Date(now));
  };
  await due();
  relay.sendFailure = () => relay.fail(400, "payload_rejected");
  await app.mobilePush.drain(now);
  await app.mobilePush.drain(now + 4_000);
  expect(relay.sends).toHaveLength(1);
  await due();
  relay.sendFailure = () => relay.fail(429, "rate_limited", { retryAfterSeconds: 30 });
  await app.mobilePush.drain(now + 5_000);
  await app.mobilePush.drain(now + 34_000);
  expect(relay.sends).toHaveLength(2);
  relay.sendFailure = undefined;
  await app.mobilePush.drain(now + 35_000);
  expect(relay.sends).toHaveLength(3);
  await due();
  await app.mobilePush.drain(now + 300_000);
  expect(relay.sends).toHaveLength(3);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE retry_at IS NOT NULL").pluck().get()).toBe(0);
  expect(ok(await d.pending()).events).toHaveLength(3);
  await app.mobilePush.drain(now + 86_400_000);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
});

it("rechecks live audience before sending and uses the same opaque 404 for wrong account, lost access and deleted destinations", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, admin, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  const attacker = await device(app, admin);
  sql.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(r.userId);
  await enroll(app, d, ["mention", "reminder_due"]);
  const thread = await r.mention();
  await app.mobilePush.drain();
  const eventHandle = ok(await d.pending()).events[0].eventHandle;
  const missing = await d.resolve(random(24));
  expect((await attacker.call("POST", "/resolve", { ...d.body, eventHandle })).body).toBe(missing.body);
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick();
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE retry_at IS NOT NULL").pluck().get()).toBe(1);
  ok(await r.revokeShare());
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(1);
  expect((await d.resolve(eventHandle)).body).toBe(missing.body);
  expect(ok(await d.pending()).events).toEqual([]);
  ok(await r.share());
  expect(ok(await d.resolve(eventHandle)).destination.threadId).toBe(thread.id);
  ok(await admin.delete(`/api/comments/${thread.comments[0].id}`));
  expect((await d.resolve(eventHandle)).body).toBe(missing.body);
});

it("renews and rotates the exact capability, verifies receipt binding, and retires an unknown or expired lease", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  const first = await enroll(app, d, ["reminder_due"]);
  const active = ok(await d.state());
  expect(active.renewAt).toBeLessThan(first.receipt.expiresAt);
  expect(first.receipt.expiresAt - seconds()).toBeGreaterThan(leaseSeconds - 5);
  sql.prepare("UPDATE mobile_push_installations SET lease_until = ?").run(seconds());
  expect(ok(await d.state()).status).toBe("lapsed");
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick();
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(0);
  expect(ok(await d.pending()).events).toHaveLength(1);
  expect((await d.submit(first.commit)).statusCode).toBe(404);
  const next = await enroll(app, d, ["reminder_due"]);
  expect(next.receipt.instanceHandle).toBe(first.receipt.instanceHandle);
  expect(next.receipt.capabilityId).not.toBe(first.receipt.capabilityId);
  expect((await d.submit(first.commit)).statusCode).toBe(404);
  relay.unknown.add(next.receipt.capabilityId);
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick();
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(1);
  expect(ok(await d.state())).toMatchObject({ status: "stale", receipt: null });
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick();
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(1);
  const commit = d.makeCommit(ok(await d.prepare()));
  ok(await d.submit(commit), 202);
  relay.issueReceipt = (receipt) => ({ ...receipt, installationId: install().installationId });
  await app.mobilePush.drain();
  expect(ok(await d.state()).status).toBe("stale");
  ok(await d.submit(commit), 202);
});

it("uses feedback to remove an invalid target and cancels pending work immediately", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  const { receipt } = await enroll(app, d, ["mention"]);
  await r.mention();
  const now = Date.now();
  await app.mobilePush.drain(now);
  const eventHandle = ok(await d.pending()).events[0].eventHandle;
  relay.invalid.add(receipt.capabilityId);
  await app.mobilePush.drain(now + 31_000);
  expect(relay.calls).toContain("/v1/feedback");
  expect(ok(await d.state()).status).toBe("unregistered");
  expect((await d.resolve(eventHandle)).statusCode).toBe(404);
  await r.mention();
  await app.mobilePush.drain(now + 32_000);
  expect(relay.sends).toHaveLength(1);
  expect(relay.revokes).toContainEqual({ instanceHandle: receipt.instanceHandle, installationId: d.keys.installationId });
});

it.each(["revoke", "sign-out", "expire", "disable", "delete"])("%s closes registration and queues signed revoke", async (operation) => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  const { receipt } = await enroll(app, d, ["mention"]);
  await r.mention();
  const sessionId = sql.prepare("SELECT session_id FROM mobile_push_installations").pluck().get();
  if (operation === "revoke") ok(await new Client(app).request("DELETE", `${PATH}/${sessionId}`, undefined, d.auth), 204);
  if (operation === "sign-out") ok(await new Client(app).post("/api/oauth/revoke", { token: d.token.refresh_token }));
  if (operation === "expire") sql.prepare("UPDATE mobile_device_sessions SET absolute_expires_at = ? WHERE id = ?").run(Date.now(), sessionId);
  if (operation === "disable") {
    sql.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(r.userId);
    sql.prepare("UPDATE users SET disabled = 0 WHERE id = ?").run(r.userId);
  }
  if (operation === "delete") sql.prepare("DELETE FROM users WHERE id = ?").run(r.userId);
  await app.mobilePush.drain();
  expect(relay.revokes).toEqual([{ instanceHandle: receipt.instanceHandle, installationId: d.keys.installationId }]);
  expect(relay.sends).toEqual([]);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
  if (operation === "disable") expect(ok(await d.state()).status).toBe("unregistered");
  else expect((await d.resolve(random(24))).statusCode).toBe(401);
  if (operation === "delete") expect(sql.prepare("SELECT user_id FROM mobile_push_installations").pluck().get()).toBeNull();
});

it("keeps unavailable and incompatible relays out of discovery and never contacts a relay without configuration", async () => {
  const unused = new StubRelay();
  const dark = await instance(undefined, { mobilePushTransport: unused.transport });
  const d = await device(dark.app, dark.admin);
  expect((await dark.anon.get("/api/mobile/discovery")).json().operations.push).toBeUndefined();
  expect(ok(await d.prepare(), 503)).toEqual({ status: "unavailable" });
  expect(unused.calls).toEqual([]);
  const relay = new StubRelay();
  relay.version = { minContractVersion: 2, contractVersion: 2 };
  const future = await instance(relay);
  const other = await device(future.app, future.admin);
  expect((await future.anon.get("/api/mobile/discovery")).json().operations.push).toBeUndefined();
  expect(ok(await other.prepare(), 503)).toEqual({ status: "unavailable" });
  expect(relay.calls).toEqual(["/discovery"]);
});

it("enforces the registration and retained queue bounds while preserving space for reminders", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql, admin } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["mention", "reminder_due"]);
  const now = Date.now();
  const bindings = sql.prepare<[], string>("SELECT binding FROM mobile_push_sender").pluck().get();
  const seedInstall = sql.prepare("INSERT INTO mobile_push_installations (installation_id, user_id, binding, state) VALUES (?, ?, ?, 'stale')");
  const seedUser = sql.prepare("INSERT INTO users (id, name, email, password_hash) VALUES (?, 'Fixture', ?, 'fixture')");
  const count = (where = "", ...params: string[]) =>
    sql
      .prepare(`SELECT count(*) FROM mobile_push_events ${where}`)
      .pluck()
      .get(...params);
  const seedEvent = sql.prepare(`
    INSERT INTO mobile_push_events (installation_id, user_id, source_id, source_version, kind, created_at, expires_at, retry_at)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?)
  `);
  const created = Math.floor(now / 1000);
  sql.transaction(() => {
    for (let i = 0; i < 80; i++) {
      seedEvent.run(d.keys.installationId, r.userId, String(i), "comment_reply", created, created + 300, created);
      seedEvent.run(d.keys.installationId, r.userId, String(i), "reminder_due", created, created + 300, created);
    }
  })();
  expect(count("WHERE user_id = ? AND kind = 'comment_reply'", r.userId)).toBe(64);
  expect(count("WHERE user_id = ? AND kind = 'reminder_due'", r.userId)).toBe(64);
  // A full comment lane can't interrupt the browser's own notification record.
  await r.mention();
  expect(ok(await r.browser.get("/api/comments/notifications")).notifications).toHaveLength(1);
  expect(count("WHERE user_id = ?", r.userId)).toBe(128);

  sql.transaction(() => {
    for (let i = 0; i < 80; i++) {
      const account = `volume-user-${i}`;
      const installation = `volume-install-${i}`;
      seedUser.run(account, `${account}@example.test`);
      seedInstall.run(installation, account, bindings);
      for (let event = 0; event < 64; event++) {
        seedEvent.run(installation, account, String(event), "comment_reply", created, created + 300, created);
        seedEvent.run(installation, account, String(event), "reminder_due", created, created + 300, created);
      }
    }
  })();
  expect(count("WHERE kind = 'reminder_due'")).toBe(5_000);
  expect(count("WHERE kind <> 'reminder_due'")).toBe(5_000);
  expect(count()).toBe(10_000);
  assertLaneCounts(sql);
  for (let i = 0; i < 7; i++) ok(await (await device(app, r.browser)).prepare());
  const another = await device(app, r.browser);
  expect(ok(await another.prepare(), 409)).toEqual({ status: "registration_limit" });
  const global = await device(app, admin);
  sql.transaction(() => {
    for (let i = 0; i < 4_912; i++) seedInstall.run(`global-install-${i}`, null, bindings);
  })();
  expect(sql.prepare("SELECT count(*) FROM mobile_push_installations").pluck().get()).toBe(5_000);
  expect(ok(await global.prepare(), 409)).toEqual({ status: "registration_limit" });
}, 60_000);

it("completes a browser comment save and the reminder sender during an in-flight relay outage", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, admin, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["mention", "reminder_due"]);
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  relay.sendFailure = async () => {
    entered();
    await blocked;
    return relayResponse(503, { status: "unavailable" });
  };
  await r.mention();
  const worker = app.mobilePush.drain();
  try {
    await sending;
    const before = performance.now();
    const webComment = await admin.post(`/api/pages/${r.pageId}/comments`, { body: `Can you check this <@${r.userId}>?` });
    const withRelayStalled = performance.now() - before;
    ok(webComment);
    const due = insertReminder(app, r.userId, r.pageId);
    await app.notifier.tick();
    expect(sql.prepare("SELECT notified_at FROM reminders WHERE id = ?").pluck().get(due.id)).not.toBeNull();
    expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(3);
    const binding = sql.prepare<[], string>("SELECT binding FROM mobile_push_sender").pluck().get()!;
    const sample = async () => {
      const start = performance.now();
      await r.mention();
      return performance.now() - start;
    };
    const enabled: number[] = [];
    const disabled: number[] = [];
    for (let i = 0; i < 20; i++) {
      enabled.push(await sample());
      sql.prepare("DELETE FROM mobile_push_sender").run();
      disabled.push(await sample());
      sql.prepare("INSERT INTO mobile_push_sender VALUES (1, ?)").run(binding);
    }
    const median = (series: number[]) => series.sort((a, b) => a - b)[Math.floor(series.length / 2)]!;
    const on = median(enabled);
    const off = median(disabled);
    console.info(
      `Comment save ms with relay blocked. First ${withRelayStalled.toFixed(2)}, enabled median ${on.toFixed(2)}, disabled median ${off.toFixed(2)}, change ${(on - off).toFixed(2)}.`,
    );
  } finally {
    release();
    await worker;
  }
});

it("keeps a redeem pending without blocking, preserves old consent on rejection and fences a receipt after removal", async () => {
  const relay = new StubRelay();
  const { app, admin } = await instance(relay);
  const d = await device(app, admin);
  const first = await enroll(app, d, ["comment_reply"]);
  const next = d.makeCommit(ok(await d.prepare()));
  relay.redeemFailure = () => relay.fail(409, "installation_limit");
  ok(await d.submit(next), 202);
  await app.mobilePush.drain();
  expect(ok(await d.submit(next), 409).status).toBe("installation_limit");
  expect(ok(await d.state()).receipt).toEqual(first.receipt);

  const sql = app.db.$client;
  sql.prepare("UPDATE mobile_push_installations SET intent_until = 1, work_until = 1").run();
  await app.mobilePush.drain();
  let release!: (response: ReturnType<typeof relayResponse>) => void;
  let enter!: () => void;
  let pendingReceipt!: CapabilityReceipt;
  const held = new Promise<ReturnType<typeof relayResponse>>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  relay.redeemFailure = (receipt) => {
    pendingReceipt = receipt;
    enter();
    return held;
  };
  const last = d.makeCommit(ok(await d.prepare()));
  ok(await d.submit(last), 202);
  const work = app.mobilePush.drain();
  try {
    await entered;
    ok(await d.submit(last), 202);
    ok(await d.remove(), 204);
    expect(ok(await d.state()).status).toBe("unregistered");
  } finally {
    release(relayResponse(200, pendingReceipt));
    await work;
  }
  expect((await d.submit(last)).statusCode).toBe(404);
  await app.mobilePush.drain();
  expect(relay.revokes).toContainEqual({ instanceHandle: first.receipt.instanceHandle, installationId: d.keys.installationId });
});

it("keeps the send identity and signing key across restarts without sharing a cloned database's key", async () => {
  const relay = new StubRelay();
  const original = await makeApp(undefined, { APP_URL: origin, MOBILE_PUSH_RELAY_ORIGIN: relayOrigin });
  const config = original.config;
  await original.close();
  original.db.$client.close();
  const file = path.join(config.dataDir, "push-restart.db");
  let app = await buildApp({ db: openDb(file), config, mobilePushTransport: relay.transport });
  apps.push(app);
  const admin = await setupAdmin(app);
  await app.mobilePush.drain();
  const d = await device(app, admin);
  const { receipt, intent } = await enroll(app, d, ["reminder_due"]);
  const page = await admin.createPage(await admin.personalWorkspace(), "Private scheduled page");
  const now = Date.now();
  insertReminder(app, await admin.id(), page);
  await app.notifier.tick(new Date(now));
  relay.sendFailure = () => relayResponse(503, { status: "unavailable" });
  await app.mobilePush.drain(now);
  expect(relay.sends).toHaveLength(1);
  await app.close();
  app.db.$client.close();
  apps.pop();

  app = await buildApp({ db: openDb(file), config, mobilePushTransport: relay.transport });
  apps.push(app);
  await app.ready();
  relay.sendFailure = undefined;
  await app.mobilePush.drain(now + 3_000);
  expect(relay.sends).toHaveLength(2);
  expect(relay.sends[0]).toEqual(relay.sends[1]);
  const persisted = await loadPushSigner(config.dataDir, config.appUrl, intent.instanceId);
  expect(persisted.instanceHandle).toBe(receipt.instanceHandle);
  const keyName = readdirSync(config.dataDir).find((name) => name.startsWith(".mobile-push-"))!;
  expect(statSync(path.join(config.dataDir, keyName)).mode & 0o777).toBe(0o600);
  expect(readFileSync(path.join(config.dataDir, keyName), "utf8")).toContain("BEGIN PRIVATE KEY");
  const clone = await loadPushSigner(path.join(config.dataDir, "independent-clone"), config.appUrl, intent.instanceId);
  expect(clone.instanceHandle).not.toBe(persisted.instanceHandle);
});

it("uses the S11 reply audience and excludes the author even when both devices opted in", async () => {
  const fixture = await instance(new StubRelay());
  const { app, admin } = fixture;
  const r = await reader(fixture);
  const author = await device(app, admin);
  const recipient = await device(app, r.browser);
  await enroll(app, author, ["comment_reply"]);
  await enroll(app, recipient, ["comment_reply"]);
  const thread = ok(await r.browser.post(`/api/pages/${r.pageId}/comments`, { body: "First comment" })).thread;
  const reply = ok(await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: "Reply" })).thread.comments[1];
  await app.mobilePush.drain();
  expect(ok(await author.pending()).events).toEqual([]);
  expect(ok(await recipient.pending()).events).toEqual([
    {
      kind: "comment_reply",
      eventHandle: expect.any(String),
      occurredAt: expect.any(Number),
      destination: { pageId: r.pageId, threadId: thread.id, commentId: reply.id },
    },
  ]);
});

it("uses an abort deadline and refuses redirects and malformed or oversize relay replies", async () => {
  const accept = createRelayClient(async (_path, request) => {
    expect(request.signal.aborted).toBe(false);
    return relayResponse(302, PUSH_VERSION_RANGE);
  });
  expect(await accept("/discovery")).toBeUndefined();
  const malformed = createRelayClient(async () => ({ status: 200, body: '{"contractVersion":1,"contractVersion":1,"minContractVersion":1}' }));
  expect(await malformed("/discovery")).toBeUndefined();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      expect(String(input)).toBe(relayOrigin + "/discovery");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response("x".repeat(2050), { status: 200 });
    };
    expect(await relayTransport(relayOrigin)("/discovery", { headers: {}, signal: AbortSignal.timeout(3_000) })).toEqual({ status: 200, body: "" });
  } finally {
    globalThis.fetch = original;
  }
});

type Sqlite = FastifyInstance["db"]["$client"];
function assertLaneCounts(sql: Sqlite) {
  expect(sql.prepare("SELECT * FROM mobile_push_lane_counts ORDER BY lane").all()).toEqual(
    sql
      .prepare(
        `
    SELECT lane, count(CASE WHEN e.retry_at IS NOT NULL THEN 1 END) AS unsent,
      count(CASE WHEN e.id IS NOT NULL AND e.retry_at IS NULL THEN 1 END) AS settled
    FROM (SELECT 0 AS lane UNION ALL SELECT 1) lanes
    LEFT JOIN mobile_push_events e ON (e.kind = 'reminder_due') = lane GROUP BY lane ORDER BY lane
  `,
      )
      .all(),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function logs() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).trim().split("\n")) lines.push(JSON.parse(line));
      callback();
    },
  });
  return { logger: { level: "info", stream }, lines };
}

it.each([-300, -30, -2, 2, 30, 300])("delivers with server-minus-relay clock skew of %i seconds", async (skew) => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const d = await device(app, admin);
  await enroll(app, d, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Clock");
  const userId = await admin.id();
  insertReminder(app, userId, pageId);
  await app.notifier.tick();
  const now = Date.now() + 8_000;
  const localTime = Math.floor(now / 1000);
  relay.relaySeconds = () => localTime - skew;
  relay.enforceClock = true;
  await app.mobilePush.drain(now);
  const messages = relay.sends.map(({ raw }) => sendRequestSchema.parse(JSON.parse(raw)));
  expect(messages[0]?.expiresAt).toBe(localTime + 240);
  expect(ok(await d.pending()).events).toMatchObject([{ eventHandle: expect.any(String) }]);
  if (Math.abs(skew) === 300) {
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({ ...messages[0], expiresAt: localTime - skew + 240 });
    expect(sql.prepare("SELECT clock_corrected FROM mobile_push_events").pluck().get()).toBe(1);
  } else expect(messages).toHaveLength(1);
});

it.each([-12 * 3600, 12 * 3600])("requests a 6.5-day lease with %i seconds of skew", async (skew) => {
  const relay = new StubRelay();
  const { app, admin } = await instance(relay);
  const d = await device(app, admin);
  const commit = d.makeCommit(ok(await d.prepare()));
  ok(await d.submit(commit), 202);
  const now = Date.now();
  const localTime = Math.floor(now / 1000);
  relay.enforceClock = true;
  relay.relaySeconds = () => localTime - skew;
  await app.mobilePush.drain(now);
  expect(ok(await d.submit(commit)).expiresAt).toBe(localTime + leaseSeconds);
});

it("corrects a rejected deadline once and limits the clock warning to one redacted line per hour", async () => {
  const relay = new StubRelay();
  const capture = logs();
  const { app, admin } = await instance(relay, { logger: capture.logger });
  const d = await device(app, admin);
  await enroll(app, d, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Clock");
  const userId = await admin.id();
  insertReminder(app, userId, pageId);
  insertReminder(app, userId, pageId);
  await app.notifier.tick();
  const now = Date.now();
  relay.relaySeconds = () => Math.floor(now / 1_000) - 300;
  relay.sendResult = () => relay.fail(400, "time_out_of_window");
  await app.mobilePush.drain(now);
  await app.mobilePush.drain(now + 4_000);
  expect(relay.sends).toHaveLength(4);
  const warnings = capture.lines.filter((line) => line.msg === "Native push relay clock differs from the server.");
  expect(warnings).toHaveLength(1);
  const { level, time, pid, hostname, ...fields } = warnings[0]!;
  expect([level, time, pid, hostname]).toHaveLength(4);
  expect(fields).toEqual({ msg: "Native push relay clock differs from the server.", differenceSeconds: 300 });
});

it("keeps lane counts through actual sends, expiry, opt-out, revocation and database backup", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["mention", "reminder_due"]);
  const now = Date.now();
  await r.mention();
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick(new Date(now));
  assertLaneCounts(sql);
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(2);
  assertLaneCounts(sql);
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick(new Date(now + 1_000));
  assertLaneCounts(sql);
  await app.mobilePush.drain(now + 301_000);
  expect(relay.sends).toHaveLength(2);
  assertLaneCounts(sql);
  insertReminder(app, r.userId, r.pageId);
  await app.notifier.tick(new Date(now + 302_000));
  ok(await d.categories(["mention"]));
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE kind = 'reminder_due'").pluck().get()).toBe(0);
  assertLaneCounts(sql);

  const snapshot = await fullBackupZip(app);
  try {
    const file = readdirSync(app.config.dataDir).find((name) => name.startsWith(".backup-"))!;
    const copy = new Database(path.join(app.config.dataDir, file), { readonly: true });
    try {
      for (const table of ["mobile_push_events", "mobile_push_installations", "mobile_push_sender"]) {
        expect(copy.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
      }
      assertLaneCounts(copy);
    } finally {
      copy.close();
    }
  } finally {
    snapshot.stream.destroy();
    snapshot.cleanup();
  }

  ok(await d.remove(), 204);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
  assertLaneCounts(sql);
});

it("keeps delivering after a busy account has 64 settled events and prunes the oldest history", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["mention"]);
  const now = seconds();
  const seed = sql.prepare(`
    INSERT INTO mobile_push_events (installation_id, user_id, source_id, source_version, kind, created_at, expires_at, accepted_at)
    VALUES (?, ?, ?, 0, 'mention', ?, ?, ?)
  `);
  for (let i = 0; i < 129; i++) seed.run(d.keys.installationId, r.userId, String(i), now - 1_000 + i, now - 700 + i, now - 500 + i);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(128);
  expect(sql.prepare("SELECT source_id FROM mobile_push_events ORDER BY id LIMIT 1").pluck().get()).toBe("1");
  await r.mention();
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(1);
  expect((await d.pending()).json().events).toMatchObject([{ eventHandle: expect.any(String) }]);
  assertLaneCounts(sql);
});

it("uses the web audience for direct and group page mentions and suppresses authors, inaccessible members and trashed pages", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, admin, sql } = fixture;
  const r = await reader(fixture);
  const denied = await inviteUser(app, admin, { name: "Denied", email: "denied@example.test", password: "denied-password" });
  const deniedId = await denied.id();
  const authorId = await admin.id();
  const matched = await device(app, r.browser);
  const excluded = await device(app, denied);
  const author = await device(app, admin);
  for (const d of [matched, excluded, author]) await enroll(app, d, ["mention"]);
  const group = ok(await admin.post("/api/admin/groups", { name: "Fixture group" })).group.id;
  for (const userId of [r.userId, deniedId, authorId]) ok(await admin.put(`/api/admin/groups/${group}/members`, { userId }));
  const mention = (target: { userId: string } | { groupId: string }) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "userMention", attrs: { id: randomUUID(), by: authorId, ...target } }] }],
  });

  await syncMentions(app, r.pageId, mention({ userId: r.userId }));
  await app.mobilePush.drain();
  const direct = ok(await matched.pending()).events[0];
  expect(ok(await matched.resolve(direct.eventHandle))).toMatchObject({ kind: "mention", destination: { pageId: r.pageId, mentionId: expect.any(String) } });
  // Make the first alert old enough for a distinct group alert in the same category.
  sql.prepare("UPDATE mobile_push_events SET accepted_at = ?").run(seconds() - 61);
  await syncMentions(app, r.pageId, mention({ groupId: group }));
  await app.mobilePush.drain();
  const web = ok(await r.browser.get("/api/comments/notifications")).notifications;
  const pending = ok(await matched.pending()).events;
  expect(web.map((n: { id: string }) => n.id).sort()).toEqual(pending.map((n: { destination: { mentionId: string } }) => n.destination.mentionId).sort());
  expect(pending).toHaveLength(2);
  expect(relay.sends).toHaveLength(2);
  expect(ok(await excluded.pending()).events).toEqual([]);
  expect(ok(await author.pending()).events).toEqual([]);
  expect(ok(await denied.get("/api/comments/notifications")).notifications).toEqual([]);
  ok(await admin.delete(`/api/pages/${r.pageId}`));
  await syncMentions(app, r.pageId, mention({ groupId: group }));
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(2);
  expect((await matched.resolve(direct.eventHandle)).statusCode).toBe(404);
});

it("rejects a foreign-account event stored under the caller's installation (G01)", async () => {
  const fixture = await instance(new StubRelay());
  const { app, admin, sql } = fixture;
  const r = await reader(fixture);
  const own = await device(app, admin);
  const foreign = await device(app, r.browser);
  await enroll(app, own, ["mention"]);
  await enroll(app, foreign, ["mention"]);
  await r.mention();
  await app.mobilePush.drain();
  const eventHandle = ok(await foreign.pending()).events[0].eventHandle;
  sql.prepare("UPDATE mobile_push_events SET installation_id = ? WHERE event_handle = ?").run(own.keys.installationId, eventHandle);
  expect((await own.resolve(eventHandle)).body).toBe((await own.resolve(random(24))).body);
  expect(ok(await own.pending()).events).toEqual([]);
});

it("rejects a sibling installation's handle even for the same account (G31)", async () => {
  const fixture = await instance(new StubRelay());
  const { app } = fixture;
  const r = await reader(fixture);
  const a = await device(app, r.browser);
  const b = await device(app, r.browser);
  await enroll(app, a, ["mention"]);
  await enroll(app, b, ["mention"]);
  await r.mention();
  await app.mobilePush.drain();
  const eventHandle = ok(await b.pending()).events[0].eventHandle;
  ok(await b.resolve(eventHandle));
  expect((await a.resolve(eventHandle)).statusCode).toBe(404);
});

it("rechecks category consent and rejects a different account's source notification (G02, G05)", async () => {
  const fixture = await instance(new StubRelay());
  const { app, admin, sql } = fixture;
  const r = await reader(fixture);
  const other = await inviteUser(app, admin, { name: "Other", email: "other-reader@example.test", password: "other-password" });
  const otherId = await other.id();
  ok(await admin.put(`/api/pages/${r.pageId}/shares`, { userId: otherId, role: "commenter" }));
  const d = await device(app, r.browser);
  await enroll(app, d, ["mention"]);
  await admin.post(`/api/pages/${r.pageId}/comments`, { body: `<@${r.userId}> <@${otherId}>` });
  await app.mobilePush.drain();
  const eventHandle = ok(await d.pending()).events[0].eventHandle;
  sql.prepare("UPDATE mobile_push_installations SET categories = 0").run();
  expect((await d.resolve(eventHandle)).statusCode).toBe(404);
  sql.prepare("UPDATE mobile_push_installations SET categories = 4").run();
  const otherSource = sql.prepare("SELECT id FROM comment_notifications WHERE user_id = ?").pluck().get(otherId);
  sql.prepare("UPDATE mobile_push_events SET source_id = ?").run(otherSource);
  expect((await d.resolve(eventHandle)).statusCode).toBe(404);
});

it("requires completed opt-in and denies a second key for a session (G06, G16)", async () => {
  const { app, admin } = await instance(new StubRelay());
  const d = await device(app, admin);
  ok(await d.prepare());
  expect((await d.pending()).statusCode).toBe(404);
  expect((await d.call("POST", "/registration/prepare", { installationId: install().installationId })).statusCode).toBe(404);
});

it("rejects a commit for a different installation before looking for a receipt (G14)", async () => {
  const { app, admin } = await instance(new StubRelay());
  const d = await device(app, admin);
  const wrong = install();
  const commit = d.makeCommit(ok(await d.prepare()));
  const lookup = vi.spyOn(contract, "decideCommitRetry");
  try {
    expect((await d.submit({ ...commit, installationId: wrong.installationId }, wrong)).statusCode).toBe(404);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
});

it("denies a newly signed replay for a different grant on the same installation (G15)", async () => {
  const { app, admin } = await instance(new StubRelay());
  const d = await device(app, admin);
  const { receipt, commit } = await enroll(app, d, ["mention"]);
  expect((await d.submit({ ...commit, grant: random(32) })).statusCode).toBe(404);
  expect(ok(await d.submit(commit))).toEqual(receipt);
});

it.each(["session", "event"] as const)("rechecks the %s deadline between selecting and submitting work (G07, G09)", async (guard) => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const a = await device(app, admin);
  const b = await device(app, admin);
  const ea = await enroll(app, a, ["reminder_due"]);
  await enroll(app, b, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Fence");
  insertReminder(app, await admin.id(), pageId);
  const before = Date.now();
  await app.notifier.tick(new Date(before));

  let now = before;
  const date = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    relay.sendResult = ({ capabilityId }) => {
      if (relay.sends.length === 1) {
        if (guard === "event") now += 300_000;
        else {
          const second = capabilityId === ea.receipt.capabilityId ? b : a;
          sql
            .prepare(
              `UPDATE mobile_device_sessions SET expires_at = 1 WHERE id = (
            SELECT session_id FROM mobile_push_installations WHERE installation_id = ?
          )`,
            )
            .run(second.keys.installationId);
        }
      }
      return relayResponse(202, { status: "accepted", eventHandle: random(24) });
    };
    await app.mobilePush.drain();
    expect(relay.sends).toHaveLength(1);
    expect(sql.prepare("SELECT sum(retry_at IS NOT NULL) FROM mobile_push_events").pluck().get()).toBe(0);
  } finally {
    date.mockRestore();
  }
});

it.each(["instanceHandle", "expiresAt"] as const)("rejects an otherwise valid receipt with mismatched %s (G11, G12)", async (field) => {
  const relay = new StubRelay();
  const { app, admin } = await instance(relay);
  const d = await device(app, admin);
  const commit = d.makeCommit(ok(await d.prepare()));
  relay.issueReceipt = (receipt) => ({ ...receipt, [field]: field === "instanceHandle" ? install().installationId : receipt.expiresAt - 1 });
  ok(await d.submit(commit), 202);
  await app.mobilePush.drain();
  expect(ok(await d.state()).status).toBe("preparing");
  ok(await d.submit(commit), 202);
});

it("rechecks device expiry after redeem returns (G13)", async () => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const d = await device(app, admin);
  const commit = d.makeCommit(ok(await d.prepare()));
  relay.redeemFailure = (receipt) => {
    sql.prepare("UPDATE mobile_device_sessions SET absolute_expires_at = 1").run();
    return relayResponse(200, receipt);
  };
  ok(await d.submit(commit), 202);
  await app.mobilePush.drain();
  expect(sql.prepare("SELECT state, capability_id FROM mobile_push_installations").get()).toEqual({ state: "removing", capability_id: null });
});

it("ignores an invalid target result for an older generation (G17)", async () => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const d = await device(app, admin);
  const { receipt } = await enroll(app, d, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Generation");
  insertReminder(app, await admin.id(), pageId);
  await app.notifier.tick();
  const now = Date.now();
  await app.mobilePush.drain(now);
  const next = random(24);
  relay.feedbackResult = () => {
    sql.prepare("UPDATE mobile_push_installations SET capability_id = ? WHERE capability_id = ?").run(next, receipt.capabilityId);
    return relay.fail(410, "token_invalid");
  };
  await app.mobilePush.drain(now + 31_000);
  expect(ok(await d.state())).toMatchObject({ status: "active", receipt: { capabilityId: next } });
  expect(relay.revokes).toEqual([]);
});

it("ignores a valid relay body sent with the wrong HTTP status (G18)", async () => {
  const body = { status: "accepted", eventHandle: random(24) };
  expect(await createRelayClient(async () => relayResponse(200, body))("/v1/send", {})).toBeUndefined();
  expect(await createRelayClient(async () => relayResponse(202, body))("/v1/send", {})).toEqual(body);
});

it("excludes revoked sessions and events from before consent at the publish trigger (G21, G22)", async () => {
  const { app, sql, admin } = await instance(new StubRelay());
  const d = await device(app, admin);
  await enroll(app, d, ["reminder_due"]);
  const userId = await admin.id();
  const publish = sql.prepare(`
    INSERT INTO mobile_push_publish (user_id, source_id, source_version, kind, event_at) VALUES (?, ?, 0, 'reminder_due', ?)
  `);
  const optIn = sql.prepare<[], number>("SELECT opted_in_at FROM mobile_push_installations").pluck().get()!;
  publish.run(userId, "old", optIn - 1);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
  // Isolate the publish guard from the separate trigger that normally erases consent on revocation.
  sql.exec("DROP TRIGGER mobile_push_revoke_session");
  sql.prepare("UPDATE mobile_device_sessions SET revoked_at = ?").run(optIn);
  publish.run(userId, "revoked", optIn + 1);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
});

it("never records a native event for an ineligible due reminder (G25)", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, sql, admin } = fixture;
  const r = await reader(fixture);
  const d = await device(app, r.browser);
  await enroll(app, d, ["reminder_due"]);
  const privatePage = await admin.createPage(await admin.personalWorkspace(), "Private");
  insertReminder(app, r.userId, privatePage);
  await app.notifier.tick();
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events").pluck().get()).toBe(0);
});

it("sets no-store even when credentials are missing and accepts only the iPad session client (G26, G30)", async () => {
  const { app, sql, admin, anon } = await instance(new StubRelay());
  const d = await device(app, admin);
  const denied = await anon.get(pushPath + registration);
  expect(denied.statusCode).toBe(401);
  expect(denied.headers["cache-control"]).toBe("no-store");
  sql.prepare("UPDATE mobile_device_sessions SET client_id = 'different-client' WHERE access_hash = ?").run(hashToken(d.token.access_token));
  expect((await d.state()).statusCode).toBe(404);
});

it("forgets previous-binding registrations when the relay origin changes (G33)", async () => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const d = await device(app, admin);
  await enroll(app, d, ["mention"]);
  await app.close();
  apps.pop();
  const restarted = await buildApp({
    db: app.db,
    config: { ...app.config, mobilePushRelayOrigin: "https://replacement.example.test" },
    mobilePushTransport: relay.transport,
  });
  apps.push(restarted);
  await restarted.ready();
  expect(sql.prepare("SELECT count(*) FROM mobile_push_installations").pluck().get()).toBe(0);
});

it("logs a generic line if push request handling fails (G34)", async () => {
  const capture = logs();
  const { app, sql, admin } = await instance(new StubRelay(), { logger: capture.logger });
  const d = await device(app, admin);
  sql.exec(`CREATE TRIGGER test_fail_push BEFORE INSERT ON mobile_push_installations
    BEGIN SELECT RAISE(ABORT, 'fixture-secret-material'); END;`);
  expect((await d.prepare()).statusCode).toBe(500);
  expect(capture.lines.some(({ msg }) => msg === "Native push request failed.")).toBe(true);
  expect(JSON.stringify(capture.lines)).not.toContain("fixture-secret-material");
});

it("frees per-account slots through more than eight sign-out cycles while sender revoke is unavailable", async () => {
  const relay = new StubRelay();
  const { app, admin, sql, anon } = await instance(relay);
  relay.revokeDown = true;
  for (let i = 0; i < 10; i++) {
    const d = await device(app, admin);
    await enroll(app, d, ["mention"]);
    ok(await anon.post("/api/oauth/revoke", { token: d.token.refresh_token }));
    await app.mobilePush.drain();
  }
  expect(sql.prepare("SELECT count(*) FROM mobile_push_installations WHERE state = 'removing' AND user_id IS NULL AND session_id IS NULL").pluck().get()).toBe(
    10,
  );
  expect(relay.revokes.length).toBeGreaterThan(0);
}, 60_000);

it("finalizes a duplicate event handle with one generic warning", async () => {
  const relay = new StubRelay();
  const capture = logs();
  const { app, admin, sql } = await instance(relay, { logger: capture.logger });
  const d = await device(app, admin);
  await enroll(app, d, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Duplicate");
  const userId = await admin.id();
  insertReminder(app, userId, pageId);
  insertReminder(app, userId, pageId);
  await app.notifier.tick();
  const handle = random(24);
  relay.sendResult = () => relayResponse(202, { status: "accepted", eventHandle: handle });
  const now = Date.now();
  await app.mobilePush.drain(now);
  await app.mobilePush.drain(now + 1_000);
  expect(relay.sends).toHaveLength(2);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE retry_at IS NOT NULL").pluck().get()).toBe(0);
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE event_handle = ?").pluck().get(handle)).toBe(1);
  expect(capture.lines.filter(({ msg }) => msg === "Native push relay returned a duplicate event handle.")).toHaveLength(1);
  expect(JSON.stringify(capture.lines)).not.toContain(handle);
  assertLaneCounts(sql);
});

it("does not start a parallel pass when one send rejects and another is still awaiting the relay", async () => {
  const relay = new StubRelay();
  const { app, admin, sql } = await instance(relay);
  const d = await device(app, admin);
  await enroll(app, d, ["reminder_due"]);
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Pass");
  const userId = await admin.id();
  insertReminder(app, userId, pageId);
  insertReminder(app, userId, pageId);
  await app.notifier.tick();
  const slow = deferred<ReturnType<typeof relayResponse>>();
  const bothStarted = deferred<void>();
  const errorHandle = random(24);
  sql.exec(`CREATE TRIGGER test_fail_send BEFORE UPDATE OF event_handle ON mobile_push_events
    WHEN NEW.event_handle = '${errorHandle}' BEGIN SELECT RAISE(ABORT, 'test only'); END;`);
  relay.sendFailure = () => {
    if (relay.sends.length === 1) return relayResponse(202, { status: "accepted", eventHandle: errorHandle });
    bothStarted.resolve();
    return slow.promise;
  };
  const pass = app.mobilePush.drain();
  try {
    await bothStarted.promise;
    await new Promise<void>((done) => setImmediate(done));
    expect(app.mobilePush.drain()).toBe(pass);
    expect(relay.sends).toHaveLength(2);
  } finally {
    slow.resolve(relayResponse(202, { status: "accepted", eventHandle: random(24) }));
    await pass;
  }
});

it("signals HTTP configuration, relay outage, and recovery once per transition", async () => {
  const relay = new StubRelay();
  const capture = logs();
  await instance(relay, { logger: capture.logger }, "http://localhost:3000");
  expect(relay.calls).toEqual([]);
  expect(capture.lines.filter(({ msg }) => msg === "Native push requires an HTTPS APP_URL.")).toHaveLength(1);
  const { app, anon } = await instance(relay, { logger: capture.logger });
  const now = Date.now();
  relay.discoveryDown = true;
  await app.mobilePush.drain(now + 31_000);
  await app.mobilePush.drain(now + 62_000);
  expect((await anon.get("/api/mobile/discovery")).json().operations.push).toBeUndefined();
  relay.discoveryDown = false;
  await app.mobilePush.drain(now + 93_000);
  await app.mobilePush.drain(now + 124_000);
  expect((await anon.get("/api/mobile/discovery")).json().operations.push.registration).toBe(true);
  expect(capture.lines.filter(({ msg }) => msg === "Native push relay is unreachable.")).toHaveLength(1);
  expect(capture.lines.filter(({ msg }) => msg === "Native push relay is reachable again.")).toHaveLength(1);
});

it("delivers an unrelated mention after 100 participants settle 5,100 replies on a busy page", async () => {
  const relay = new StubRelay();
  const fixture = await instance(relay);
  const { app, admin, sql } = fixture;
  const adminId = await admin.id();
  const pageId = await admin.createPage(await admin.personalWorkspace(), "Busy");
  const thread = ok(await admin.post(`/api/pages/${pageId}/comments`, { body: "First" })).thread;
  await device(app, admin);
  const template = sql.prepare<[], Record<string, unknown>>("SELECT * FROM mobile_device_sessions LIMIT 1").get()!;
  const columns = Object.keys(template);
  const seedSession = sql.prepare(`INSERT INTO mobile_device_sessions (${columns.join(",")}) VALUES (${columns.map((col) => "@" + col).join(",")})`);
  const seed = sql.prepare(`
    INSERT INTO mobile_push_installations (installation_id, session_id, user_id, binding, categories, opted_in_at, state, capability_id, lease_until, revoke_until)
    SELECT ?, ?, ?, binding, 2, ?, 'active', ?, ?, ? FROM mobile_push_sender
  `);
  sql.transaction(() => {
    for (let i = 0; i < 100; i++) {
      const userId = `busy-${i}`;
      const sessionId = randomUUID();
      sql.prepare("INSERT INTO users (id, name, email, password_hash) VALUES (?, 'Busy', ?, 'fixture')").run(userId, `${userId}@example.test`);
      sql.prepare("INSERT INTO page_permissions (page_id, user_id, role, granted_by) VALUES (?, ?, 'commenter', ?)").run(pageId, userId, adminId);
      sql.prepare("INSERT INTO comments (id, thread_id, author_id, body) VALUES (?, ?, ?, 'Participant')").run(randomUUID(), thread.id, userId);
      seedSession.run({ ...template, user_id: userId, id: sessionId, access_hash: random(32) });
      seed.run(random(32), sessionId, userId, Date.now() - 1_000, random(24), seconds() + leaseSeconds, seconds() + leaseSeconds);
    }
  })();
  const settleReplies = sql.prepare("UPDATE mobile_push_events SET retry_at = NULL, accepted_at = ? WHERE retry_at IS NOT NULL");
  for (let reply = 0; reply < 51; reply++) {
    ok(await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: `Reply ${reply}` }));
    settleReplies.run(seconds() - 120);
  }
  expect(sql.prepare("SELECT count(*) FROM mobile_push_events WHERE kind = 'comment_reply' AND accepted_at IS NOT NULL").pluck().get()).toBe(5_100);
  assertLaneCounts(sql);
  const quiet = await reader(fixture);
  const d = await device(app, quiet.browser);
  await enroll(app, d, ["mention"]);
  await quiet.mention();
  await app.mobilePush.drain();
  expect(relay.sends).toHaveLength(1);
  expect(ok(await d.pending()).events).toMatchObject([{ kind: "mention", eventHandle: expect.any(String) }]);
  assertLaneCounts(sql);
}, 60_000);
