import type { ChildProcess } from "node:child_process";
import { CAPABILITY_TTL_SECONDS, type InstallationRevoke } from "@nibloft/mobile-push-contract";
import { expect, it } from "vitest";
import { setupEnrolled } from "./enrollment-support.js";
import { advanceAdmissions, retryContention, startAdmissionReplicas, stopAdmissionReplicas } from "./enrollment-replicas.js";
import { instanceKey } from "./support.js";

it("cross-process redeem vs revoke, renewal redeem vs send, and double redeem keep consistent state", async () => {
  const relay = await setupEnrolled();
  const children: ChildProcess[] = [];
  const db = relay.relay.store.db;
  try {
    const [r1, r2] = await startAdmissionReplicas(relay, children);
    for (let round = 0; round < 6; round++) {
      // 1. Redeem on r1 races an app revoke on r2.
      {
        const server = instanceKey();
        const app = instanceKey();
        const start = await relay.startBody(server, app, undefined, null, `198.51.100.${10 + round}`);
        expect((await relay.start(start, app, `198.51.100.${10 + round}`)).code).toBe(202);
        const { grant } = await relay.prove(start, app);
        const revokeBody: InstallationRevoke = { instanceHandle: server.instanceHandle, installationId: app.instanceHandle, nonce: start.nonce };
        const [redeemed, revoked] = await Promise.all([
          retryContention(() =>
            relay.signed(r1, "/v1/enrollment/redeem", server, {
              action: "enrollment-redeem",
              body: { instanceHandle: server.instanceHandle, installationId: app.instanceHandle, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS },
            }),
          ),
          retryContention(() => relay.signed(r2, "/v1/installation/revoke/app", app, { action: "app-revoke", body: revokeBody })),
        ]);
        expect(revoked.data.status).toBe("revoked");
        expect([200, 409]).toContain(redeemed.code);
        expect(relay.relay.enrollment.pairCapability(server.instanceHandle, app.instanceHandle)).toBeUndefined();
        expect(relay.relay.enrollment.tombstone(server.instanceHandle, app.instanceHandle)).toBeDefined();
        if (redeemed.code === 200) expect((await relay.feedback(server, redeemed.data)).data.status).toBe("capability_revoked");
      }
      // 2. Renewal redeem on r1 races a send under the old generation on r2.
      {
        const first = await relay.enroll(undefined, undefined, undefined, null, `198.51.100.${40 + round}`);
        await advanceAdmissions(children, relay, 3600);
        const body = await relay.startBody(first.server, first.app, first.body.target, first.capability.capabilityId, `198.51.100.${70 + round}`);
        expect((await relay.start(body, first.app, `198.51.100.${70 + round}`)).code).toBe(202);
        const { grant } = await relay.prove(body, first.app);
        const send = relay.sendBody(first.capability);
        const [renewed, sent] = await Promise.all([
          retryContention(() =>
            relay.signed(r1, "/v1/enrollment/redeem", first.server, {
              action: "enrollment-redeem",
              body: {
                instanceHandle: first.server.instanceHandle,
                installationId: first.app.instanceHandle,
                grant,
                expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS,
              },
            }),
          ),
          retryContention(() => relay.signed(r2, "/v1/send", first.server, { action: "send", body: { ...send, instanceHandle: first.server.instanceHandle } })),
        ]);
        expect(renewed.code).toBe(200);
        expect([202, 410]).toContain(sent.code);
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE lane = 'alert' AND pending = 1 AND reference = ?").get(first.capability.capabilityId)!.n,
        ).toBe(0);
        expect(
          db
            .prepare("SELECT COUNT(*) AS n FROM enrollment_capability WHERE installationId = ? AND state = 'active' AND leaseEnded = 0")
            .get(first.app.instanceHandle)!.n,
        ).toBe(1);
      }
      // 3. The same grant redeemed on both replicas at once.
      {
        const server = instanceKey();
        const app = instanceKey();
        const start = await relay.startBody(server, app, undefined, null, `198.51.100.${100 + round}`);
        expect((await relay.start(start, app, `198.51.100.${100 + round}`)).code).toBe(202);
        const { grant } = await relay.prove(start, app);
        const redeemBody = {
          instanceHandle: server.instanceHandle,
          installationId: app.instanceHandle,
          grant,
          expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS,
        };
        const results = await Promise.all(
          [r1, r2].map((origin) =>
            retryContention(() => relay.signed(origin, "/v1/enrollment/redeem", server, { action: "enrollment-redeem", body: redeemBody })),
          ),
        );
        expect(results.map((r) => r.code).sort()).toEqual([200, 409]);
        expect(db.prepare("SELECT COUNT(*) AS n FROM enrollment_capability WHERE installationId = ?").get(app.instanceHandle)!.n).toBe(1);
      }
      await advanceAdmissions(children, relay, 31);
    }
  } finally {
    await stopAdmissionReplicas(children);
    await relay.close();
  }
}, 60_000);
