import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { connect } from "node:http2";
import { setTimeout as wait } from "node:timers/promises";
import {
  pushSigningBytes,
  type ApnsRoute,
  type FeedbackRequest,
  type PendingEnrollment,
  type PushSigningInput,
  type SendRequest,
} from "@nibloft/mobile-push-contract";
import { Delivery, RelayStore, type AttemptRef, type Capability, type EnrollmentDelivery, type InvalidToken } from "../src/delivery/index.js";
import type { RelayLog } from "../src/delivery/metrics.js";
import { fakeApns } from "./fake-apns.js";

export const testRoute = { topic: "dev.nibloft.ipad", environment: "sandbox" } as const;
export const EPOCH = 1_800_000_000_000;
export const opaque = (bytes: number) => randomBytes(bytes).toString("base64url");
export const providerKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
export const credentials = (route: ApnsRoute = testRoute) => ({
  ...route,
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  privateKey: providerKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

export class MemoryEnrollment implements EnrollmentDelivery {
  readonly capabilities = new Map<string, Capability>();
  readonly attempts = new Map<string, PendingEnrollment>();
  readonly invalid: InvalidToken[] = [];

  readCapability(instanceHandle: string, capabilityId: string) {
    return this.capabilities.get(`${instanceHandle}/${capabilityId}`);
  }

  setCapability(capability: Capability) {
    this.capabilities.set(`${capability.instanceHandle}/${capability.capabilityId}`, capability);
  }

  readAttempt(ref: AttemptRef) {
    return this.attempts.get(`${ref.instanceHandle}/${ref.installationId}/${ref.nonce}`);
  }

  setAttempt(attempt: PendingEnrollment) {
    const { instanceHandle, installationId, nonce } = attempt.start;
    this.attempts.set(`${instanceHandle}/${installationId}/${nonce}`, attempt);
  }

  retireInvalidToken(feedback: InvalidToken): boolean {
    const capability = this.readCapability(feedback.instanceHandle, feedback.capabilityId);
    if (capability?.state !== "active") return false;
    this.invalid.push(feedback);
    this.setCapability({ ...capability, state: "token_invalid", target: undefined });
    return true;
  }
}

export function instanceKey() {
  const pair = generateKeyPairSync("ed25519");
  return { instanceHandle: rawPublicKey(pair.publicKey), privateKey: pair.privateKey };
}
type Instance = ReturnType<typeof instanceKey>;

function rawPublicKey(key: KeyObject) {
  return key.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
}

export function signFor(instance: Instance, input: PushSigningInput) {
  return { instanceHandle: instance.instanceHandle, signature: sign(null, pushSigningBytes(input), instance.privateKey).toString("base64url") };
}

export function signedSend(capability: Capability, signer: Instance, now: number, fields: Partial<SendRequest> = {}) {
  const body: SendRequest = {
    capabilityId: capability.capabilityId,
    idempotencyKey: opaque(16),
    kind: "reminder_due",
    expiresAt: now + 300,
    ...fields,
  };
  const proof = signFor(signer, { action: "send", body: { ...body, instanceHandle: signer.instanceHandle } });
  return { body, proof };
}

export function addCapability(
  enrollment: MemoryEnrollment,
  instance: Instance,
  now: number,
  options: { route?: ApnsRoute; token?: string; installation?: string; leaseSeconds?: number } = {},
) {
  const capability: Capability = {
    capabilityId: opaque(24),
    installationId: options.installation ?? instanceKey().instanceHandle,
    instanceHandle: instance.instanceHandle,
    registeredAt: now,
    expiresAt: now + (options.leaseSeconds ?? 7 * 86400),
    state: "active",
    target: { ...(options.route ?? testRoute), deviceToken: options.token ?? opaque(32) },
  };
  enrollment.setCapability(capability);
  return capability;
}

export type TestOptions = Partial<ConstructorParameters<typeof Delivery>[0]> & {
  remoteStreams?: number;
  path?: string;
  realClock?: boolean;
};

export async function setup(options: TestOptions = {}) {
  let virtualNow = EPOCH;
  let elapsed = 0;
  const now = options.realClock ? Date.now : () => virtualNow;
  const seconds = () => Math.floor(now() / 1000);
  const fake = await fakeApns(options.remoteStreams, now);
  const origins: string[] = [];
  const logs: RelayLog[] = [];
  const submissions: { body: string; at: number }[] = [];
  const enrollment = new MemoryEnrollment();
  const collapseKey = randomBytes(32);
  const budgetKey = randomBytes(32);
  const buildDelivery = (store: RelayStore) =>
    new Delivery({
      store,
      enrollment,
      routes: [credentials()],
      collapseKey,
      budgetKey,
      now,
      random: () => 0,
      timeoutMs: 1000,
      monotonic: options.realClock ? () => performance.now() : () => elapsed,
      log: (record) => logs.push(record),
      connect: (_route, origin, settings) => {
        origins.push(origin);
        const session = connect(fake.origin, settings);
        const request = session.request.bind(session);
        session.request = (headers, options) => {
          const at = now();
          const stream = request(headers, options);
          const end = stream.end.bind(stream) as (...args: unknown[]) => typeof stream;
          stream.end = ((...args: unknown[]) => {
            if (typeof args[0] === "string") submissions.push({ body: args[0], at });
            return end(...args);
          }) as typeof stream.end;
          return stream;
        };
        return session;
      },
      ...options,
    });
  let store = new RelayStore(options.path ?? ":memory:");
  let delivery = buildDelivery(store);
  const instance = instanceKey();
  return {
    fake,
    enrollment,
    logs,
    instance,
    origins,
    submissions,
    now,
    seconds,
    get store() {
      return store;
    },
    get delivery() {
      return delivery;
    },
    advance(ms: number) {
      virtualNow += ms;
      elapsed += Math.max(0, ms);
    },
    capability(forInstance = instance, options?: Parameters<typeof addCapability>[3]) {
      return addCapability(enrollment, forInstance, seconds(), options);
    },
    send(capability: Capability, fields: Partial<SendRequest> = {}, signer = instance) {
      const { body, proof } = signedSend(capability, signer, seconds(), fields);
      return { result: delivery.submitSend(body, proof), body, proof };
    },
    feedback(capability: Capability, signer = instance) {
      const body: FeedbackRequest = { capabilityId: capability.capabilityId, validUntil: seconds() + 60 };
      return delivery.feedback(body, signFor(signer, { action: "feedback", body: { ...body, instanceHandle: signer.instanceHandle } }));
    },
    challenge(capability: Capability, ttl = 120) {
      const attempt: PendingEnrollment = {
        start: {
          instanceHandle: capability.instanceHandle,
          installationId: capability.installationId,
          nonce: opaque(32),
          target: capability.target!,
          replaces: null,
        },
        secret: opaque(32),
        consumed: false,
        expiresAt: seconds() + ttl,
      };
      enrollment.setAttempt(attempt);
      return { result: delivery.enqueueChallenge(attempt, capability.instanceHandle), attempt };
    },
    revoke(capability: Capability) {
      store.transaction(() => {
        enrollment.setCapability({ ...capability, state: "capability_revoked", target: undefined });
        delivery.cancelCapability(capability);
        delivery.cancelChallenges(capability);
      });
    },
    async until(condition: () => boolean, timeout = 2500) {
      const end = Date.now() + timeout;
      while (!condition()) {
        if (Date.now() >= end) throw new Error("Timed out waiting for relay");
        delivery.tick();
        await wait(2);
      }
    },
    async spin(ms = 20) {
      const end = Date.now() + ms;
      do {
        delivery.tick();
        await wait(2);
      } while (Date.now() < end);
    },
    async reopen() {
      await delivery.stop();
      store.close();
      store = new RelayStore(options.path!);
      delivery = buildDelivery(store);
    },
    async close() {
      await delivery.stop();
      store.close();
      await fake.close();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof setup>>;
