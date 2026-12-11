import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  CAPABILITY_TTL_SECONDS,
  apnsEnrollmentPayloadSchema,
  capabilityReceiptSchema,
  enrollmentGrantSchema,
  enrollmentProofFor,
  nonceIssuedSchema,
  type ApnsTarget,
  type ApnsRoute,
  type CapabilityReceipt,
  type EnrollmentRedeem,
  type EnrollmentStart,
  type InstallationRevoke,
  type PushSigningInput,
  type SendRequest,
} from "@nibloft/mobile-push-contract";
import { expect } from "vitest";
import { createAdminServer } from "../src/admin/http.js";
import type { RelayConfig } from "../src/config.js";
import { nodePushCrypto } from "../src/delivery/crypto.js";
import { createEnrollmentRoute, createRelayHttpServer } from "../src/http.js";
import { createEnrolledRelay } from "../src/index.js";
import { fakeApns } from "./fake-apns.js";
import { EPOCH, credentials, instanceKey, opaque, signFor, testRoute } from "./support.js";

export type SigningKey = ReturnType<typeof instanceKey>;
export const clientHeader = "x-relay-client";
export const source = "198.51.100.10";

export async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export function closeHttp(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function relayRequest(origin: string, path: string, method: string, body?: unknown, headers: HeadersInit = {}) {
  const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { code: response.status, headers: response.headers, data: await response.json() };
}

export const signatureHeader = "nibloft-push-signature";
export const instanceHeader = "nibloft-push-instance";

export function signedHeaders(signer: SigningKey, input: PushSigningInput) {
  const proof = signFor(signer, input);
  return { [signatureHeader]: proof.signature, [instanceHeader]: proof.instanceHandle };
}

export async function setupEnrolled(overrides: Partial<RelayConfig> = {}, providerRoute: ApnsRoute = testRoute) {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-enrollment-"));
  const keyPath = join(dir, "test-key.p8");
  const revocationsPath = join(dir, "revoked-instances.json");
  writeFileSync(keyPath, credentials().privateKey, { mode: 0o600 });
  writeFileSync(revocationsPath, "[]\n", { mode: 0o600 });
  const { privateKey: _privateKey, ...route } = credentials(providerRoute);
  const config: RelayConfig = {
    databasePath: join(dir, "relay.sqlite"),
    port: 1,
    collapseKey: randomBytes(32),
    budgetKey: randomBytes(32),
    nonceKey: randomBytes(32),
    revocationsPath,
    routes: [{ ...route, keyPath }],
    ingress: { trustedProxy: { addresses: ["127.0.0.1"], header: clientHeader } },
    ...overrides,
  };
  let wall = EPOCH;
  let elapsed = 0;
  let revision = 0;
  const now = () => wall;
  const seconds = () => Math.floor(now() / 1000);
  const fake = await fakeApns(16, now);
  const logs: string[] = [];
  const secrets = new Set<string>();
  const operatorToken = opaque(32);
  secrets.add(operatorToken);
  for (const key of [config.collapseKey, config.budgetKey, config.nonceKey!]) secrets.add(Buffer.from(key).toString("base64url"));
  let rotationCount = 0;

  async function boot(path: string) {
    const relay = createEnrolledRelay(
      { ...config, databasePath: path },
      {
        now,
        monotonic: () => elapsed,
        connect: (_route, _origin, settings) => connect(fake.origin, settings),
        log: (event) => logs.push(JSON.stringify(event)),
        policyLog: (event) => logs.push(JSON.stringify(event)),
      },
    );
    const counters: Record<string, number> = {};
    const publicServer = createRelayHttpServer(relay.delivery, createEnrollmentRoute(relay.service, relay.delivery), config.ingress, (event) => {
      logs.push(JSON.stringify(event));
      counters[event.route] = (counters[event.route] ?? 0) + 1;
    });
    const adminServer = createAdminServer({
      token: operatorToken,
      counters: () => counters,
      ...relay,
      restartForRotation: () => () => {
        rotationCount++;
      },
      log: (event) => logs.push(JSON.stringify(event)),
    });
    const [origin, adminOrigin] = await Promise.all([listen(publicServer), listen(adminServer)]);
    return { ...relay, origin, adminOrigin, publicServer, adminServer, path };
  }
  let relay = await boot(config.databasePath);

  async function until(condition: () => boolean, timeout = 2500) {
    const end = Date.now() + timeout;
    while (!condition()) {
      if (Date.now() >= end) throw new Error("Timed out waiting for relay");
      relay.delivery.tick();
      await wait(3);
    }
  }

  async function closeRelay() {
    await Promise.all([closeHttp(relay.publicServer), closeHttp(relay.adminServer)]);
    await relay.delivery.stop();
    relay.store.close();
  }

  function signed(origin: string, path: string, actor: SigningKey, input: PushSigningInput, address?: string) {
    const headers = signedHeaders(actor, input);
    secrets.add(actor.instanceHandle);
    secrets.add(headers[signatureHeader]);
    const body = { ...input.body };
    if (input.action === "send" || input.action === "feedback" || input.action === "enrollment-redeem") {
      Reflect.deleteProperty(body, "instanceHandle");
    }
    return relayRequest(origin, path, "POST", body, { ...headers, [clientHeader]: address ?? source });
  }

  async function nonce(address = source, origin = relay.origin) {
    const response = await relayRequest(origin, "/v1/nonce", "GET", undefined, { [clientHeader]: address });
    expect(response.code).toBe(200);
    return nonceIssuedSchema.parse(response.data).nonce;
  }

  async function startBody(server: SigningKey, app: SigningKey, target?: ApnsTarget, replaces: string | null = null, address = source) {
    const requestedTarget = target ?? { ...testRoute, deviceToken: opaque(32) };
    secrets.add(requestedTarget.deviceToken);
    secrets.add(Buffer.from(requestedTarget.deviceToken, "base64url").toString("hex"));
    const issued = await nonce(address);
    secrets.add(issued);
    return { instanceHandle: server.instanceHandle, installationId: app.instanceHandle, nonce: issued, target: requestedTarget, replaces };
  }

  async function challenge(start: EnrollmentStart) {
    const found = () =>
      fake.requests.find((item) => {
        if (item.headers["apns-push-type"] !== "background") return false;
        const body = apnsEnrollmentPayloadSchema.parse(JSON.parse(item.body));
        return (
          body.installationId === start.installationId &&
          body.nonce === start.nonce &&
          item.headers[":path"] === `/3/device/${Buffer.from(start.target.deviceToken, "base64url").toString("hex")}`
        );
      });
    await until(() => Boolean(found()));
    const payload = apnsEnrollmentPayloadSchema.parse(JSON.parse(found()!.body));
    secrets.add(payload.secret);
    return enrollmentProofFor(nodePushCrypto, payload, start)!;
  }

  async function prove(start: EnrollmentStart, app: SigningKey) {
    const body = await challenge(start);
    secrets.add(body.receipt);
    const response = await signed(relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body });
    expect(response.code).toBe(200);
    const grant = enrollmentGrantSchema.parse(response.data).grant;
    secrets.add(grant);
    return { body, grant };
  }

  async function redeem(server: SigningKey, body: EnrollmentRedeem) {
    return signed(relay.origin, "/v1/enrollment/redeem", server, {
      action: "enrollment-redeem",
      body: { ...body, instanceHandle: server.instanceHandle },
    });
  }

  function start(start: EnrollmentStart, app: SigningKey, address = source) {
    return signed(relay.origin, "/v1/enrollment/start", app, { action: "enrollment-start", body: start }, address);
  }

  async function enroll(server = instanceKey(), app = instanceKey(), target?: ApnsTarget, replaces: string | null = null, address = source) {
    const body = await startBody(server, app, target, replaces, address);
    const started = await start(body, app, address);
    expect(started.code, JSON.stringify(started.data)).toBe(202);
    const proof = await prove(body, app);
    const issued = await redeem(server, { installationId: body.installationId, grant: proof.grant, expiresAt: seconds() + CAPABILITY_TTL_SECONDS });
    expect(issued.code, JSON.stringify(issued.data)).toBe(200);
    const capability = capabilityReceiptSchema.parse(issued.data);
    secrets.add(capability.capabilityId);
    return { server, app, body, capability, proof };
  }

  async function revoke(server: SigningKey, app: SigningKey, action: "app-revoke" | "sender-revoke", instanceHandle = server.instanceHandle) {
    const body: InstallationRevoke = { instanceHandle, installationId: app.instanceHandle, nonce: await nonce() };
    return signed(relay.origin, `/v1/installation/revoke/${action === "app-revoke" ? "app" : "sender"}`, action === "app-revoke" ? app : server, {
      action,
      body,
    });
  }

  function sendBody(capability: CapabilityReceipt, override: Partial<SendRequest> = {}) {
    const body: SendRequest = {
      capabilityId: capability.capabilityId,
      expiresAt: seconds() + 300,
      idempotencyKey: opaque(16),
      kind: "mention",
      ...override,
    };
    secrets.add(body.idempotencyKey);
    return body;
  }

  async function send(server: SigningKey, capability: CapabilityReceipt, body = sendBody(capability)) {
    const result = await signed(relay.origin, "/v1/send", server, { action: "send", body: { ...body, instanceHandle: server.instanceHandle } });
    if (result.data.eventHandle) secrets.add(result.data.eventHandle);
    return result;
  }

  function feedback(server: SigningKey, capability: CapabilityReceipt, validUntil = seconds() + 60) {
    return signed(relay.origin, "/v1/feedback", server, {
      action: "feedback",
      body: { instanceHandle: server.instanceHandle, capabilityId: capability.capabilityId, validUntil },
    });
  }

  return {
    config,
    dir,
    fake,
    now,
    seconds,
    logs,
    secrets,
    operatorToken,
    nonce,
    startBody,
    signed,
    start,
    challenge,
    prove,
    redeem,
    enroll,
    sendBody,
    send,
    revoke,
    feedback,
    get relay() {
      return relay;
    },
    get rotations() {
      return rotationCount;
    },
    async spin(ms = 80) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        relay.delivery.tick();
        await wait(3);
      }
    },
    until,
    advance(seconds: number) {
      wall += seconds * 1000;
      elapsed += Math.max(0, seconds) * 1000;
    },
    async freshDatabase() {
      await closeRelay();
      config.nonceKey = randomBytes(32);
      secrets.add(Buffer.from(config.nonceKey).toString("base64url"));
      relay = await boot(join(dir, `restored-${++revision}.sqlite`));
    },
    async restartDatabase(path = relay.path) {
      await closeRelay();
      relay = await boot(path);
    },
    admin(path: string, method = "GET", body?: unknown, token = operatorToken) {
      return relayRequest(relay.adminOrigin, path, method, body, { authorization: `Bearer ${token}` });
    },
    async close() {
      await closeRelay();
      await fake.close();
      removeTestTempDirSync(dir);
    },
  };
}

export type EnrollmentHarness = Awaited<ReturnType<typeof setupEnrolled>>;
