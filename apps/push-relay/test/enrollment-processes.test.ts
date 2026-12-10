import type { ChildProcess } from "node:child_process";
import { CAPABILITY_TTL_SECONDS, capabilityReceiptSchema, enrollmentGrantSchema, type EnrollmentStart } from "@nibloft/mobile-push-contract";
import { expect, it } from "vitest";
import { setupEnrolled } from "./enrollment-support.js";
import { advanceAdmissions, retryContention, startAdmissionReplicas, stopAdmissionReplicas } from "./enrollment-replicas.js";
import { instanceKey, testRoute, opaque } from "./support.js";

it("serializes initial and renewal start, proof and redeem races across two admission replicas and one worker", async () => {
  const relay = await setupEnrolled();
  const children: ChildProcess[] = [];
  try {
    const origins = await startAdmissionReplicas(relay, children);
    const server = instanceKey();
    const app = instanceKey();
    const target = { ...testRoute, deviceToken: opaque(32) };
    async function raceAttempt(start: EnrollmentStart) {
      const starts = await Promise.all(
        origins.map((origin) =>
          retryContention(() =>
            relay.signed(origin, "/v1/enrollment/start", app, {
              action: "enrollment-start",
              body: start,
            }),
          ),
        ),
      );
      expect(starts.map((result) => result.code)).toEqual([202, 202]);
      expect(starts[0].data).toEqual(starts[1].data);
      const body = await relay.challenge(start);
      const proofs = await Promise.all(
        origins.map((origin) => retryContention(() => relay.signed(origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body }))),
      );
      expect(proofs.map((result) => result.code)).toEqual([200, 200]);
      expect(proofs[0].data).toEqual(proofs[1].data);
      const { grant } = enrollmentGrantSchema.parse(proofs[0].data);
      const redemptions = await Promise.all(
        origins.map((origin) =>
          retryContention(() =>
            relay.signed(origin, "/v1/enrollment/redeem", server, {
              action: "enrollment-redeem",
              body: { instanceHandle: start.instanceHandle, installationId: start.installationId, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS },
            }),
          ),
        ),
      );
      expect(redemptions.map((result) => result.code).sort()).toEqual([200, 409]);
      expect(
        relay.relay.store.db
          .prepare("SELECT COUNT(*) AS n FROM enrollment_capability WHERE installationId = ? AND state = 'active' AND leaseEnded = 0")
          .get(start.installationId)!.n,
      ).toBe(1);
      return capabilityReceiptSchema.parse(redemptions.find((result) => result.code === 200)!.data);
    }
    const original = await raceAttempt(await relay.startBody(server, app, target));
    await advanceAdmissions(children, relay, 3600);
    const renewed = await raceAttempt(await relay.startBody(server, app, target, original.capabilityId));
    expect((await relay.feedback(server, original)).data.status).toBe("capability_revoked");
    expect((await relay.feedback(server, renewed)).data.status).toBe("active");
    await relay.spin();
    expect(relay.fake.requests).toHaveLength(2);
  } finally {
    await stopAdmissionReplicas(children);
    await relay.close();
  }
}, 12_000);
