import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DELIVERY_TTL_SECONDS, deriveCollapseId } from "@nibloft/mobile-push-contract";
import { createRelayHttpServer } from "../src/http.js";
import { Delivery, RelayStore } from "../src/delivery/index.js";
import { nodePushCrypto } from "../src/delivery/crypto.js";
import { credentials, instanceKey, opaque, providerKey, setup, signedSend, testRoute, type Harness, type TestOptions } from "./support.js";
import type { FakeRequest } from "./fake-apns.js";

const resources: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of resources.splice(0).reverse()) await close();
});

async function harness(options?: TestOptions) {
  const h = await setup(options);
  resources.push(() => h.close());
  return h;
}

function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-relay-test-"));
  resources.push(() => removeTestTempDirSync(dir));
  return join(dir, "queue.sqlite");
}

function delivered(h: Harness, count: number) {
  return h.until(() => h.logs.filter(({ outcome }) => outcome === "delivered").length >= count);
}

function eventOf(request: FakeRequest): string {
  return JSON.parse(request.body).eventHandle;
}

describe("relay admission and lifecycle", () => {
  it("durably queues, retains handles across restart, and deduplicates across rotation within the deadline", async () => {
    const h = await harness({ path: databasePath() });
    const capability = h.capability();
    const send = h.send(capability);
    expect(send.result.status).toBe("accepted");
    await h.reopen();
    expect(h.delivery.submitSend(send.body, send.proof)).toMatchObject({ ...send.result, status: "deduplicated" });
    await delivered(h, 1);
    await h.reopen();
    await h.spin();
    expect(h.fake.requests).toHaveLength(1);
    h.revoke(capability);
    const rotated = h.capability(h.instance, { installation: capability.installationId });
    const same = h.send(rotated, { ...send.body, capabilityId: rotated.capabilityId });
    expect(same.result).toMatchObject({ ...send.result, status: "deduplicated" });
    expect(h.send(rotated, { idempotencyKey: send.body.idempotencyKey, kind: "mention", expiresAt: send.body.expiresAt }).result.status).toBe(
      "idempotency_conflict",
    );
    const another = h.capability();
    expect(h.send(another, { idempotencyKey: send.body.idempotencyKey }).result.status).toBe("accepted");
    await delivered(h, 2);
    h.advance(300_000);
    expect(h.delivery.submitSend(same.body, same.proof).status).toBe("time_out_of_window");
    const reused = h.send(rotated, { idempotencyKey: send.body.idempotencyKey });
    expect(reused.result.status).toBe("accepted");
    expect(reused.result).not.toEqual(send.result);
  });

  it("refuses a full queue with 429 and records neither a handle nor rate use for the refused event", async () => {
    const h = await harness({ limits: { pendingAlert: 1, acceptedAlert: 3 } });
    const capability = h.capability();
    const one = h.send(capability);
    const full = h.send(capability);
    expect(full.result).toEqual({ status: "rate_limited", retryAfterSeconds: 300, relayTime: h.seconds() });
    expect(h.delivery.submitSend(one.body, one.proof).status).toBe("deduplicated");
    expect(h.store.sizes("alert")).toEqual({ records: 1, pending: 1 });
    expect(h.store.db.prepare("SELECT total FROM delivery_usage_count WHERE space = 'admitAlert'").get()?.total).toBe(4);
    await delivered(h, 1);
    h.advance(1000);
    expect(h.send(capability, { idempotencyKey: full.body.idempotencyKey }).result.status).toBe("accepted");
    await delivered(h, 2);
    expect(h.send(capability).result.status).toBe("rate_limited");
  });

  it("expires at the earlier of the lease and sender deadline, retaining dedupe records until the sender deadline", async () => {
    const h = await harness();
    const nearLeaseEnd = h.capability(h.instance, { leaseSeconds: 2 });
    expect(h.send(nearLeaseEnd).result.status).toBe("accepted");
    expect(h.send(h.capability(), { expiresAt: h.seconds() + 1 }).result.status).toBe("accepted");
    h.advance(2000);
    await h.spin();
    expect(h.fake.requests).toHaveLength(0);
    expect(h.store.sizes("alert")).toEqual({ records: 1, pending: 0 });
    expect(h.logs.filter(({ outcome }) => outcome === "expired")).toHaveLength(2);
    h.advance(300_000);
    h.delivery.tick();
    expect(h.store.sizes("alert").records).toBe(0);
  });

  it("keeps the contract's APNs expiration for a send handed off near the lease end", async () => {
    const h = await harness();
    const short = h.capability(h.instance, { leaseSeconds: 2 });
    const acceptedAt = h.seconds();
    expect(h.send(short, { expiresAt: acceptedAt + 1 }).result.status).toBe("accepted");
    await delivered(h, 1);
    expect(h.fake.requests[0].headers["apns-expiration"]).toBe(String(acceptedAt + DELIVERY_TTL_SECONDS));
  });

  it("cancels a revoked capability and its pending challenge without affecting another installation", async () => {
    const h = await harness();
    const capability = h.capability();
    const first = h.send(capability);
    expect(h.challenge(capability).result.status).toBe("queued");
    expect(h.send(h.capability()).result.status).toBe("accepted");
    h.revoke(capability);
    expect(h.delivery.submitSend(first.body, first.proof).status).toBe("capability_revoked");
    await delivered(h, 1);
    expect(h.fake.requests.map((request) => JSON.parse(request.body).installationId)).not.toContain(capability.installationId);
    expect(h.store.sizes("challenge").records).toBe(0);
  });

  it("discards a retry when the revoke was processed while the first stream was already at APNs", async () => {
    const h = await harness({ timeoutMs: 65 });
    h.fake.script(() => ({ kind: "hang" }));
    const cap = h.capability();
    expect(h.send(cap).result.status).toBe("accepted");
    await h.until(() => h.fake.requests.length === 1);
    h.revoke(cap);
    await h.spin(100);
    h.advance(1000);
    await h.spin();
    expect(h.fake.requests).toHaveLength(1);
    expect(h.store.sizes("alert").pending).toBe(0);
  });

  it("shares rolling admission scopes across two SQLite connections and isolates kinds", async () => {
    const path = databasePath();
    const collapseKey = Buffer.alloc(32, 1);
    const budgetKey = Buffer.alloc(32, 2);
    const h = await harness({ path, collapseKey, budgetKey });
    const store = new RelayStore(path);
    resources.push(() => store.close());
    const replica = new Delivery({
      store,
      enrollment: h.enrollment,
      routes: [credentials()],
      now: h.now,
      collapseKey,
      budgetKey,
    });
    resources.push(() => replica.stop());
    const capability = h.capability();
    for (let count = 0; count < 7; count++) {
      const { body, proof } = signedSend(capability, h.instance, h.seconds());
      expect((count % 2 ? replica : h.delivery).submitSend(body, proof).status).toBe(count < 6 ? "accepted" : "rate_limited");
    }
    const mention = signedSend(capability, h.instance, h.seconds(), { kind: "mention" });
    expect(replica.submitSend(mention.body, mention.proof).status).toBe("accepted");
    expect(h.store.sizes("alert").records).toBe(7);
  });

  it("checks total token and token-per-instance budgets across installations and scopes by route", async () => {
    const production = { ...testRoute, environment: "production" } as const;
    const h = await harness({ routes: [credentials(), credentials(production)] });
    const token = opaque(32);
    const main = Array.from({ length: 4 }, () => h.capability(h.instance, { token }));
    let accepted = 0;
    for (const cap of main) for (let n = 0; n < 6; n++) if (h.send(cap).result.status === "accepted") accepted++;
    expect(accepted).toBe(20);
    const otherInstance = instanceKey();
    const other = Array.from({ length: 2 }, () => h.capability(otherInstance, { token }));
    for (const cap of other) for (let n = 0; n < 6; n++) if (h.send(cap, {}, otherInstance).result.status === "accepted") accepted++;
    expect(accepted).toBe(30);
    expect(h.send(h.capability(h.instance, { token, route: production })).result.status).toBe("accepted");
  });

  it("enforces the instance minute budget across unrelated tokens", { timeout: 30_000 }, async () => {
    const h = await harness();
    for (let index = 0; index < 101; index++) {
      const cap = h.capability();
      for (let count = 0; count < 6; count++) {
        expect(h.send(cap).result.status).toBe(index < 100 ? "accepted" : "rate_limited");
      }
    }
  });

  it("uses the HTTP contract, strict body parser, no-store, bounded input and Retry-After", async () => {
    const h = await harness({ limits: { pendingAlert: 1 } });
    const server = createRelayHttpServer(h.delivery);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    resources.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    const origin = `http://127.0.0.1:${address.port}`;
    const cap = h.capability();
    const { body, proof } = h.send(cap);
    const headers = { "nibloft-push-instance": proof.instanceHandle, "nibloft-push-signature": proof.signature };
    const post = (body: string) => fetch(`${origin}/v1/send`, { method: "POST", headers, body });
    expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ healthy: true });
    expect(await (await fetch(`${origin}/discovery`)).json()).toEqual({ contractVersion: 2, minContractVersion: 1 });
    const duplicate = await post(JSON.stringify(body));
    expect(duplicate.status).toBe(200);
    expect(duplicate.headers.get("cache-control")).toBe("no-store");
    await duplicate.json();
    const conflicted = h.send(cap);
    const limited = await fetch(`${origin}/v1/send`, {
      method: "POST",
      body: JSON.stringify(conflicted.body),
      headers: { ...headers, "nibloft-push-signature": conflicted.proof.signature },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("300");
    await limited.json();
    for (const invalid of ['{"a":1,"a":2}', "x".repeat(4096)]) {
      const response = await post(invalid);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ status: "payload_rejected" });
    }
  });
});

describe("APNs transport and feedback", () => {
  it("uses ES256, isolates origins, refreshes JWTs, reuses sessions and sends exact contract headers", async () => {
    const production = { ...testRoute, environment: "production" } as const;
    const collapseKey = Buffer.alloc(32, 7);
    const h = await harness({ routes: [credentials(), credentials(production)], collapseKey, remoteStreams: 2 });
    h.fake.script(() => ({ kind: "reply", status: 200, delayMs: 10 }));
    const cap = h.capability();
    const accepted = h.seconds();
    const first = h.send(cap);
    const second = h.send(cap, { kind: "comment_reply" });
    expect(first.result.status).toBe("accepted");
    expect(second.result.status).toBe("accepted");
    await delivered(h, 2);
    const [reminder, reply] = h.fake.requests;
    expect(reminder.session).toBe(reply.session);
    expect(reminder.headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${Buffer.from(cap.target!.deviceToken, "base64url").toString("hex")}`,
      "apns-topic": testRoute.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(accepted + 300),
      "apns-collapse-id": deriveCollapseId(nodePushCrypto, collapseKey, {
        instanceHandle: cap.instanceHandle,
        installationId: cap.installationId,
        idempotencyKey: first.body.idempotencyKey,
      }),
    });
    expect(reply.headers["apns-priority"]).toBe("5");
    expect(JSON.parse(reminder.body)).toEqual({
      aps: { alert: { "loc-key": "PUSH_REMINDER_DUE" }, "thread-id": cap.installationId, sound: "default" },
      installationId: cap.installationId,
      eventHandle: first.result.status === "accepted" && first.result.eventHandle,
    });
    const jwt = reminder.headers.authorization!.slice("bearer ".length);
    expect(reply.headers.authorization).toBe(reminder.headers.authorization);
    const [head, claims, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "ES256", kid: credentials().keyId });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ iss: credentials().teamId, iat: accepted });
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.${claims}`),
        {
          key: providerKey.publicKey,
          dsaEncoding: "ieee-p1363",
        },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    h.advance(45 * 60_000);
    h.send(cap, { kind: "mention" });
    h.send(h.capability(h.instance, { route: production }));
    await delivered(h, 4);
    expect(h.origins).toEqual(["https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
    const refreshed = h.fake.requests.find((row) => row.session === reminder.session && row !== reminder && row !== reply);
    expect(refreshed).toBeDefined();
    expect(refreshed!.headers.authorization).not.toBe(reminder.headers.authorization);
  });

  it("takes the kinds of version 2, each with its own fixed text and nothing else", async () => {
    const h = await harness();
    const cap = h.capability();
    for (const kind of ["assigned", "watched"] as const) expect(h.send(cap, { kind }).result.status).toBe("accepted");
    await delivered(h, 2);
    const bodies = h.fake.requests.map(({ body }) => JSON.parse(body));
    expect(bodies.map(({ aps }) => aps.alert["loc-key"]).sort()).toEqual(["PUSH_ASSIGNED", "PUSH_WATCHED"]);
    for (const body of bodies)
      expect(body).toEqual({
        aps: { alert: { "loc-key": expect.any(String) }, "thread-id": cap.installationId, sound: "default" },
        installationId: cap.installationId,
        eventHandle: expect.any(String),
      });
    expect(h.fake.requests.map(({ headers }) => headers["apns-priority"])).toEqual(["5", "5"]);
  });

  it("retries 5xx promptly on a fresh connection, then backs off and keeps both APNs identifiers stable", async () => {
    const h = await harness();
    h.fake.script(() => (h.fake.requests.length < 3 ? { kind: "reply", status: 503, reason: "ServiceUnavailable" } : { kind: "reply", status: 200 }));
    expect(h.send(h.capability()).result.status).toBe("accepted");
    await h.until(() => h.logs.filter(({ outcome }) => outcome === "retried").length === 1);
    h.advance(49);
    await h.spin();
    expect(h.fake.requests).toHaveLength(1);
    h.advance(1);
    await h.until(() => h.logs.filter(({ outcome }) => outcome === "retried").length === 2);
    h.advance(499);
    await h.spin();
    expect(h.fake.requests).toHaveLength(2);
    h.advance(1);
    await delivered(h, 1);
    expect(new Set(h.fake.requests.map(({ session }) => session)).size).toBe(3);
    for (const key of ["apns-id", "apns-collapse-id"]) expect(new Set(h.fake.requests.map(({ headers }) => headers[key])).size).toBe(1);
    expect(new Set(h.fake.requests.map(eventOf)).size).toBe(1);
  });

  it("replaces an idle HTTP/2 session before retrying the affected event", async () => {
    const h = await harness();
    h.fake.script(() => (h.fake.requests.length === 1 ? { kind: "reply", status: 400, reason: "IdleTimeout" } : { kind: "reply", status: 200 }));
    h.send(h.capability());
    await h.until(() => h.logs.some(({ outcome }) => outcome === "retried"));
    h.advance(500);
    await delivered(h, 1);
    expect(h.fake.requests[1].session).not.toBe(h.fake.requests[0].session);
  });

  it("applies Retry-After only to the throttled token and preserves its queued events", async () => {
    const h = await harness({ limits: { alertStreams: 1 } });
    const cap = h.capability();
    const good = h.capability();
    const tokenPath = `/3/device/${Buffer.from(cap.target!.deviceToken, "base64url").toString("hex")}`;
    h.fake.script((request) =>
      request.headers[":path"] === tokenPath && h.fake.requests.length === 1
        ? { kind: "reply", status: 429, reason: "TooManyRequests", retryAfter: "4" }
        : { kind: "reply", status: 200 },
    );
    h.send(cap, { expiresAt: h.seconds() + 25 });
    h.send(cap, { expiresAt: h.seconds() + 30 });
    h.send(good);
    await delivered(h, 1);
    expect(h.fake.requests).toHaveLength(2);
    h.advance(3999);
    await h.spin();
    expect(h.fake.requests).toHaveLength(2);
    h.advance(1);
    await delivered(h, 3);
    expect(h.fake.requests.slice(2).every(({ headers }) => headers[":path"] === tokenPath)).toBe(true);
  });

  it.each(["Unregistered", "ExpiredToken", "BadDeviceToken", "DeviceTokenNotForTopic"])("reports %s for the exact capability generation", async (reason) => {
    const h = await harness({ routes: [{ ...credentials(), confirmTokenErrors: true }] });
    const cap = h.capability();
    const other = h.capability(h.instance, { token: cap.target!.deviceToken });
    h.fake.script(() => ({ kind: "reply", status: ["Unregistered", "ExpiredToken"].includes(reason) ? 410 : 400, reason, timestamp: h.now() }));
    h.send(cap);
    await h.until(() => h.enrollment.invalid.length > 0);
    expect(h.feedback(cap).status).toBe("token_invalid");
    expect(h.feedback(other).status).toBe("active");
    expect(h.enrollment.readCapability(cap.instanceHandle, cap.capabilityId)?.target).toBeUndefined();
  });

  it("ignores stale token invalidation and configuration-sensitive errors on an unconfirmed route", async () => {
    const h = await harness();
    h.fake.script(() =>
      h.fake.requests.length === 1
        ? { kind: "reply", status: 410, reason: "Unregistered", timestamp: h.now() - 1 }
        : { kind: "reply", status: 400, reason: "BadDeviceToken" },
    );
    const cap = h.capability();
    h.send(cap);
    h.send(cap);
    await h.until(() => h.logs.filter(({ outcome }) => outcome === "dropped").length === 2);
    expect(h.feedback(cap).status).toBe("active");
    expect(h.enrollment.invalid).toHaveLength(0);
  });

  it("blocks both pools on a rotated provider key and keeps the other environment running", async () => {
    const production = { ...testRoute, environment: "production" } as const;
    const h = await harness({ routes: [credentials(), credentials(production)] });
    h.fake.script(() => ({ kind: "reply", status: 403, reason: "UnrelatedKeyIdInToken" }));
    const sandbox = h.capability();
    h.send(sandbox);
    await h.until(() => !h.delivery.health().healthy);
    h.fake.script(() => ({ kind: "reply", status: 200 }));
    h.send(sandbox);
    h.challenge(sandbox);
    h.send(h.capability(h.instance, { route: production }));
    await delivered(h, 1);
    await h.spin();
    expect(h.fake.requests).toHaveLength(2);
    expect(h.delivery.health().routes[0].blocked).toBe("UnrelatedKeyIdInToken");
    expect(h.enrollment.invalid).toHaveLength(0);
  });

  it("caps ambiguous submissions, preserves request IDs, and retries REFUSED_STREAM without spending the cap", async () => {
    const h = await harness({ circuit: { failures: 10, initialMs: 1000, maximumMs: 900_000 } });
    h.fake.script(() => (h.fake.requests.length === 1 ? { kind: "refuse" } : { kind: "reset" }));
    h.send(h.capability());
    for (let attempts = 1; attempts <= 4; attempts++) {
      await h.until(() => h.logs.filter(({ outcome }) => outcome === "retried" || outcome === "dropped").length >= attempts);
      h.advance(5000);
    }
    await h.spin();
    expect(h.fake.requests).toHaveLength(4);
    expect(h.logs.filter(({ outcome }) => outcome === "ambiguous_retry")).toHaveLength(2);
    expect(new Set(h.fake.requests.map(({ headers }) => headers["apns-id"])).size).toBe(1);
  });

  it.each([true, false])("classifies GOAWAY with possibly processed stream = %s", async (processed) => {
    const h = await harness();
    h.fake.script(() => (h.fake.requests.length === 2 ? { kind: "goaway", processed } : { kind: "reply", status: 200 }));
    const cap = h.capability();
    h.send(cap);
    await delivered(h, 1);
    h.send(cap);
    await h.until(() => h.logs.some(({ outcome }) => outcome === "retried"));
    h.advance(1000);
    await delivered(h, 2);
    expect(h.logs.filter(({ outcome }) => outcome === "ambiguous_retry")).toHaveLength(processed ? 1 : 0);
    expect(h.fake.requests[1].headers["apns-id"]).toBe(h.fake.requests[2].headers["apns-id"]);
    expect(h.fake.requests[1].session).not.toBe(h.fake.requests[2].session);
  });

  it("times out a slow answer, retries with the same IDs and does not retry after an acknowledgement", async () => {
    const h = await harness({ timeoutMs: 80 });
    h.fake.script(() => (h.fake.requests.length === 1 ? { kind: "reply", status: 200, delayMs: 250 } : { kind: "reply", status: 200 }));
    h.send(h.capability());
    await h.until(() => h.logs.some(({ outcome }) => outcome === "ambiguous_retry"));
    h.advance(1000);
    await delivered(h, 1);
    h.advance(5000);
    await h.spin();
    expect(h.fake.requests).toHaveLength(2);
    expect(h.fake.requests[0].headers["apns-id"]).toBe(h.fake.requests[1].headers["apns-id"]);
  });
});
