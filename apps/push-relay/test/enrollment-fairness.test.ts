import { afterEach, expect, it } from "vitest";
import { clientHeader, closeHttp, listen, relayRequest, setupEnrolled, source, type EnrollmentHarness } from "./enrollment-support.js";
import { createEnrollmentRoute, createRelayHttpServer } from "../src/http.js";
import { instanceKey, opaque } from "./support.js";

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
});

it("charges throwaway starts to source addresses, leaving the named server's share and renewal reserve intact", async () => {
  const relay = (h = await setupEnrolled({ limits: { challengeRecords: 6 }, share: { challengeRecords: 2 }, challengeRenewalReserve: 2 }));
  const a = await relay.enroll();
  relay.advance(3600);
  const flood = async (address: string) => {
    const throwaway = instanceKey();
    return relay.start(await relay.startBody(a.server, throwaway, undefined, null, address), throwaway, address);
  };
  expect((await flood("198.51.100.40")).code).toBe(202);
  expect((await flood("198.51.100.40")).code).toBe(202);
  expect((await flood("198.51.100.40")).code).toBe(429);
  expect((await flood("198.51.100.41")).code).toBe(202);
  const real = await relay.enroll(a.server, instanceKey(), undefined, null, source);
  expect(real.capability.instanceHandle).toBe(a.capability.instanceHandle);
  expect(relay.relay.store.sizes("challenge").records).toBe(4);
  expect((await flood("198.51.100.42")).code).toBe(429);
  const renewed = await relay.enroll(a.server, a.app, a.body.target, a.capability.capabilityId);
  expect(renewed.capability.capabilityId).not.toBe(a.capability.capabilityId);
  expect(relay.relay.store.sizes("challenge").records).toBe(5);
});

it("spends the shared source allowance before signature verification and uses elapsed relay time after wall correction", async () => {
  const relay = (h = await setupEnrolled());
  const app = instanceKey();
  const wrongKey = instanceKey();
  const server = instanceKey();
  const request = await relay.startBody(server, app);
  for (let i = 0; i < 30; i++) expect((await relay.start(request, wrongKey)).data.status).toBe("enrollment_rejected");
  const limited = await relay.start(request, wrongKey);
  expect(limited).toMatchObject({ code: 429, data: { status: "rate_limited", retryAfterSeconds: 60, relayTime: relay.seconds() } });
  expect(limited.headers.get("retry-after")).toBe("60");
  expect((await relay.start(request, app, "198.51.100.12")).code).toBe(202);
  relay.advance(-60);
  expect((await relay.start({ ...request, nonce: opaque(32) }, app)).data.status).toBe("nonce_invalid");
  relay.advance(59);
  expect((await relay.start(request, app)).code).toBe(429);
  relay.advance(1);
  expect((await relay.start(request, app)).code).toBe(202);
});

it("honors a sanitized single forwarding header only from a listed peer and pools IPv6 clients by /64", async () => {
  const relay = (h = await setupEnrolled());
  const noTrust = createRelayHttpServer(relay.relay.delivery, createEnrollmentRoute(relay.relay.service, relay.relay.delivery), {
    trustedProxy: { addresses: ["192.0.2.1"], header: clientHeader },
  });
  const direct = await listen(noTrust);
  const nonce = (address?: string, origin = relay.relay.origin) =>
    relayRequest(origin, "/v1/nonce", "GET", undefined, address ? { [clientHeader]: address } : undefined);
  try {
    expect((await nonce()).code).toBe(400);
    expect((await nonce("198.51.100.1, 198.51.100.2")).code).toBe(400);
    for (let i = 0; i < 60; i++) expect((await nonce(`198.51.100.${i + 1}`, direct)).code).toBe(200);
    expect((await nonce("198.51.100.100", direct)).code).toBe(429);
    for (let i = 1; i <= 60; i++) expect((await nonce(`2001:0db8:0:1::${i.toString(16)}`)).code).toBe(200);
    expect((await nonce("2001:db8:0:1:ff::ffff")).code).toBe(429);
    expect((await nonce("2001:db8:0:2::1")).code).toBe(200);
    expect((await nonce("198.51.100.100")).code).toBe(200);
  } finally {
    await closeHttp(noTrust);
  }
});

it("applies verified installation control across addresses and never charges a wrong signature to it", async () => {
  const relay = (h = await setupEnrolled());
  const server = instanceKey();
  const app = instanceKey();
  const request = await relay.startBody(server, app);
  for (let i = 0; i < 12; i++) expect((await relay.start(request, instanceKey(), "198.51.100.71")).data.status).toBe("enrollment_rejected");
  for (let i = 0; i < 12; i++) expect((await relay.start(request, app, "198.51.100.72")).code).toBe(202);
  const blocked = await relay.start(request, app, "198.51.100.73");
  expect(blocked.code).toBe(429);
  expect(blocked.headers.get("retry-after")).toBe("60");
  relay.advance(60);
  expect((await relay.start(request, app)).code).toBe(202);
});
