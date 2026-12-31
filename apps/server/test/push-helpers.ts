/** A server with a stand-in for the push relay, and an iPad that signs in and registers with it. */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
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
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pushCrypto, type RelayTransport } from "../src/mobile/push/relay.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

export const origin = "https://nibloft.example.test";
export const relayOrigin = "https://relay.example.test";
export const pushPath = "/api/mobile/v1/push";
export const registration = "/registration";
export const random = (bytes: number) => randomBytes(bytes).toString("base64url");
export const seconds = () => Math.floor(Date.now() / 1000);
export const leaseSeconds = CAPABILITY_TTL_SECONDS - 12 * 60 * 60;
export const relayResponse = (status: number, body: object) => ({ status, body: JSON.stringify(body) });
export const apps: FastifyInstance[] = [];

/** After each test. */
export async function closeInstances() {
  for (const app of apps.splice(0)) {
    await app.close();
    app.db.$client.close();
    removeTestTempDirSync(app.config.dataDir);
  }
}

export class StubRelay {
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

export async function instance(relay?: StubRelay, extra: Parameters<typeof makeApp>[2] = {}, issuer = origin) {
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

export function install() {
  const keys = generateKeyPairSync("ed25519");
  const installationId = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  return {
    installationId,
    signature: (body: RegistrationCommit) => sign(null, pushSigningBytes({ action: "registration-commit", body }), keys.privateKey).toString("base64url"),
  };
}
export type Install = ReturnType<typeof install>;

export function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

export async function device(app: FastifyInstance, browser: Client, keys = install()) {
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
    pending: () => call("POST", "/pending?v=2", body),
    resolve: (eventHandle: string) => call("POST", "/resolve?v=2", { ...body, eventHandle }),
    remove: () => call("DELETE", registration, body),
    state: () => call("GET", registration + "?v=2"),
  };
}
export type Device = Awaited<ReturnType<typeof device>>;

export async function enroll(app: FastifyInstance, d: Device, kinds: PushAlertKind[]) {
  const intent = ok(await d.prepare()) as RegistrationIntent;
  const commit = d.makeCommit(intent);
  expect(ok(await d.submit(commit), 202)).toEqual({ status: "pending" });
  ok(await d.categories(kinds));
  await app.mobilePush.drain();
  const receipt = ok(await d.submit(commit)) as CapabilityReceipt;
  return { intent, commit, receipt };
}
