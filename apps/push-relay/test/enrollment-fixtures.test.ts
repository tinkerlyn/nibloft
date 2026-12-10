import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  apnsAlertPayloadSchema,
  apnsEnrollmentPayloadSchema,
  capabilityReceiptSchema,
  enrollmentStartSchema,
  pushVersionRangeSchema,
  registrationCommitSchema,
  registrationIntentSchema,
  registrationPrepareSchema,
} from "@nibloft/mobile-push-contract";
import { afterEach, expect, it } from "vitest";
import { clientHeader, instanceHeader, relayRequest, setupEnrolled, signatureHeader, source, type EnrollmentHarness } from "./enrollment-support.js";
import { testRoute } from "./support.js";

const fixtures = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../packages/mobile-push-contract/test/fixtures/${name}.json`, import.meta.url), "utf8"));
const { messages, sendExchanges } = fixtures("messages");
const vectors = fixtures("ed25519");
const rejected: { message: string; reason: string; value: unknown }[] = fixtures("rejected");
const relayPaths: Record<string, string> = {
  start: "/v1/enrollment/start",
  proof: "/v1/enrollment/proof",
  revoke: "/v1/installation/revoke/app",
  send: "/v1/send",
};
const localFields = {
  prepare: registrationPrepareSchema,
  intent: registrationIntentSchema,
  commit: registrationCommitSchema,
  capability: capabilityReceiptSchema,
  challenge: apnsEnrollmentPayloadSchema,
  alert: apnsAlertPayloadSchema,
  discovery: pushVersionRangeSchema,
};
const fromSeed = (signer: "app" | "server") => ({
  privateKey: createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(vectors.seeds[signer], "hex")]),
    format: "der",
    type: "pkcs8",
  }),
  instanceHandle: vectors.publicKeys[signer] as string,
});

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
});

it("runs the signed start vector and complete fixture exchange with relay-minted grant and capability values", async () => {
  const relay = (h = await setupEnrolled({ nonceKey: Buffer.from(vectors.nonce.relayKey, "hex") }, { ...testRoute, environment: "production" }));
  expect((await relayRequest(relay.relay.origin, "/discovery", "GET")).data).toEqual(messages.discovery);
  expect((await relayRequest(relay.relay.origin, "/v1/nonce", "GET", undefined, { [clientHeader]: source })).data).toEqual(messages.nonceIssued);
  const started = await relayRequest(relay.relay.origin, "/v1/enrollment/start", "POST", messages.start, {
    [signatureHeader]: vectors.vectors["enrollment-start"].signature,
    [clientHeader]: source,
  });
  expect(started).toMatchObject({ code: 202, data: messages.started });
  const start = enrollmentStartSchema.parse(messages.start);
  const app = fromSeed("app");
  const server = fromSeed("server");
  const { grant } = await relay.prove(start, app);
  const issued = await relay.redeem(server, { ...messages.redeem, grant });
  expect(issued.code).toBe(200);
  const cap = capabilityReceiptSchema.parse(issued.data);
  expect(cap).toMatchObject({ ...messages.capability, capabilityId: cap.capabilityId });
  const send = { ...messages.send, capabilityId: cap.capabilityId };
  const accepted = await relay.send(server, cap, send);
  expect(accepted.data.status).toBe("accepted");
  expect((await relay.send(server, cap, send)).data).toEqual({ status: "deduplicated", eventHandle: accepted.data.eventHandle });
  const conflict = await relay.send(server, cap, { ...send, expiresAt: sendExchanges[2].request.expiresAt });
  expect(conflict.code).toBe(409);
  expect((await relay.feedback(server, cap, messages.feedback.validUntil)).data.status).toBe("active");
  await relay.until(() => relay.fake.requests.length === 2);
  expect(JSON.parse(relay.fake.requests[1].body)).toEqual({ ...messages.alert, eventHandle: accepted.data.eventHandle });
  const revoked = await relayRequest(relay.relay.origin, "/v1/installation/revoke/sender", "POST", messages.revoke, {
    [signatureHeader]: vectors.vectors["sender-revoke"].signature,
    [instanceHeader]: server.instanceHandle,
    [clientHeader]: source,
  });
  expect(revoked.data).toEqual(messages.revoked);
});

it("refuses all rejected fixtures at their receiving parser, through HTTP for relay requests", async () => {
  const relay = (h = await setupEnrolled());
  for (const { message, value, reason } of rejected) {
    if (relayPaths[message]) {
      const result = await relayRequest(relay.relay.origin, relayPaths[message], "POST", value, { [clientHeader]: source });
      expect(result.code, reason).toBe(400);
      expect(result.data.status, reason).toBe("payload_rejected");
    } else {
      expect(localFields[message as keyof typeof localFields].safeParse(value).success, reason).toBe(false);
    }
  }
});
