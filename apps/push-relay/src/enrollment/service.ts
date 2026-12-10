import { randomBytes } from "node:crypto";
import {
  MAX_ACTIVE_INSTALLATIONS_PER_TOKEN,
  NONCE_WINDOW_SECONDS,
  PUSH_RATE_LIMITS,
  TERMINAL_STATE_TTL_SECONDS,
  decideEnrollmentProof,
  decideEnrollmentRedeem,
  decideEnrollmentStart,
  decideInstallationRevoke,
  liveInstallation,
  rateLimitedResponse,
  relayNonceFor,
  relayRejection,
  verifyPushAction,
  verifyRelayNonce,
  type EnrollmentProof,
  type EnrollmentRedeem,
  type EnrollmentStart,
  type InstallationRevoke,
  type PendingEnrollment,
  type RateWindow,
  type SenderProof,
} from "@nibloft/mobile-push-contract";
import { keyedScope, nodePushCrypto } from "../delivery/crypto.js";
import type { Delivery } from "../delivery/index.js";
import type { BudgetSpace, RelayStore } from "../delivery/store.js";
import { EnrollmentStore, type ServerState } from "./store.js";
import type { RevocationList } from "./revocations.js";

const randomId = (bytes: number) => randomBytes(bytes).toString("base64url");
const staleAccess = 60;

type Scope = { key: string; windows: readonly RateWindow[] };
type RevokeAuth = { action: "sender-revoke"; proof: SenderProof } | { action: "app-revoke"; signature: string };

export class EnrollmentService {
  private readonly routes;
  private nonceWindow?: ReturnType<typeof relayNonceFor>;

  constructor(
    private readonly store: RelayStore,
    private readonly enrollment: EnrollmentStore,
    private readonly delivery: Delivery,
    private readonly budgetKey: Uint8Array,
    private readonly nonceKey: Uint8Array,
    private readonly revocations: RevocationList,
  ) {
    this.routes = delivery.routesServed();
  }

  private scope(label: string, value: string, windows: readonly RateWindow[]): Scope {
    return { key: keyedScope(this.budgetKey, [label, value]), windows };
  }

  private spend(space: BudgetSpace, scopes: readonly Scope[], now: number): number | null {
    const wait = Math.max(0, ...scopes.map(({ key, windows }) => this.store.usageWait(space, key, windows, now) ?? 0));
    if (wait) return Math.min(wait, 3600);
    this.store.count(
      space,
      scopes.map(({ key, windows }) => ({ key, seconds: Math.max(...windows.map((w) => w.seconds)) })),
      now,
    );
    return null;
  }

  private unverified(source: string, now: number) {
    return this.spend("unverifiedControl", [this.scope("control-source", source, PUSH_RATE_LIMITS.unverifiedPerAddress)], now);
  }

  private verified(type: "installation" | "sender", key: string, now: number) {
    return this.spend(
      "verifiedControl",
      [this.scope(type, key, type === "installation" ? PUSH_RATE_LIMITS.installationControl : PUSH_RATE_LIMITS.senderControl)],
      now,
    );
  }

  nonce(source: string) {
    return this.store.transaction(() => {
      const { now, budgetNow } = this.delivery.controlTime();
      const wait = this.spend("nonce", [this.scope("nonce-source", source, PUSH_RATE_LIMITS.nonceIssuePerAddress)], budgetNow);
      if (wait !== null) return rateLimitedResponse(wait, now);
      if (!this.nonceWindow || Math.floor(this.nonceWindow.relayTime / NONCE_WINDOW_SECONDS) !== Math.floor(now / NONCE_WINDOW_SECONDS)) {
        this.nonceWindow = relayNonceFor(nodePushCrypto, this.nonceKey, now);
      }
      return { ...this.nonceWindow, relayTime: now };
    });
  }

  start(body: EnrollmentStart, signature: string, source: string) {
    return this.store.transaction(() => {
      const { now, budgetNow } = this.delivery.controlTime();
      this.enrollment.clean(now);
      const pending = this.enrollment.pending(this.enrollment.attempt(body.installationId, body.nonce));
      const nonce = verifyRelayNonce(nodePushCrypto, this.nonceKey, body.nonce, now);
      const addressRetryAfter = nonce || (pending && pending.expiresAt > now) ? this.unverified(source, budgetNow) : null;
      const current = this.enrollment.current(body.installationId);
      const decision = decideEnrollmentStart({
        body,
        signature,
        nonce,
        pending,
        addressRetryAfter,
        current,
        routes: this.routes,
        tombstone: this.enrollment.tombstone(body.instanceHandle, body.installationId),
        now,
        crypto: nodePushCrypto,
      });
      if (decision.verified) {
        const wait = this.verified("installation", body.installationId, budgetNow);
        if (wait !== null) return rateLimitedResponse(wait, now);
        const state = this.enrollment.state(body.instanceHandle);
        if (state === "suspended") return rateLimitedResponse(staleAccess, now);
        if (state === "revoked") return relayRejection("enrollment_rejected", now);
      }
      if (decision.status === "rate_limited") return rateLimitedResponse(decision.retryAfterSeconds, now);
      if (decision.status === "coalesced") return { nonce: body.nonce, expiresAt: decision.expiresAt };
      if (decision.status !== "challenge") return relayRejection(decision.status, now);

      // The verified live binding must keep its exact target to use the reserved records.
      const renewal = current?.deviceToken === body.target.deviceToken && liveInstallation(current, now) !== undefined;
      const shareKey = renewal ? `renewal:${this.enrollment.quota(body.instanceHandle)!.serverId}` : `source:${source}`;
      const attempt: PendingEnrollment = {
        start: body,
        secret: randomId(32),
        expiresAt: Math.max(decision.expiresAt, nonce?.expiresAt ?? 0),
        consumed: false,
      };
      const result = this.delivery.enqueueChallenge(attempt, shareKey, renewal);
      if ("relayTime" in result) return result;
      if (result.status !== "queued") return relayRejection("attempt_spent", now);
      this.enrollment.saveAttempt(attempt);
      return { nonce: body.nonce, expiresAt: attempt.expiresAt };
    });
  }

  proof(body: EnrollmentProof, signature: string) {
    return this.store.transaction(() => {
      const { now, budgetNow } = this.delivery.controlTime();
      const row = this.enrollment.attempt(body.installationId, body.nonce);
      const decision = decideEnrollmentProof({
        body,
        signature,
        pending: this.enrollment.pending(row, true),
        now,
        crypto: nodePushCrypto,
      });
      if (decision.verified) {
        const wait = this.verified("installation", body.installationId, budgetNow);
        if (wait !== null) return rateLimitedResponse(wait, now);
        const state = this.enrollment.state(body.instanceHandle);
        if (state === "suspended") return rateLimitedResponse(staleAccess, now);
        if (state === "revoked") return relayRejection("enrollment_rejected", now);
      }
      if (decision.status !== "grant") return relayRejection(decision.status, now);
      const grant = decision.existing ?? randomId(32);
      if (!decision.existing) this.enrollment.saveGrant(row!, body.receipt, grant, decision.expiresAt);
      return { nonce: body.nonce, expiresAt: decision.expiresAt, grant };
    });
  }

  redeem(body: EnrollmentRedeem, proof: SenderProof) {
    const { instanceHandle } = proof;
    if (!verifyPushAction(nodePushCrypto, { action: "enrollment-redeem", body: { ...body, instanceHandle } }, proof.signature)) {
      return relayRejection("enrollment_rejected", this.delivery.wallTime());
    }
    return this.store.transaction(() => {
      const { now, budgetNow } = this.delivery.controlTime();
      const wait = this.verified("sender", instanceHandle, budgetNow);
      if (wait !== null) return rateLimitedResponse(wait, now);
      const state = this.enrollment.state(instanceHandle);
      if (state === "suspended") return rateLimitedResponse(staleAccess, now);
      if (state === "revoked") return relayRejection("enrollment_rejected", now);

      this.enrollment.clean(now);
      const current = this.enrollment.current(body.installationId);
      const enrollment = this.enrollment;
      let row: ReturnType<EnrollmentStore["grant"]>;
      const decision = decideEnrollmentRedeem({
        body,
        proof,
        current,
        now,
        crypto: nodePushCrypto,
        tombstone: enrollment.tombstone(instanceHandle, body.installationId),
        readGrant: (instance, grant) => {
          row = enrollment.grant(instance, grant);
          return (
            row && {
              instanceHandle: row.instanceHandle,
              installationId: row.installationId,
              expiresAt: row.grantExpires!,
              replaces: row.replaces,
              consumed: Boolean(row.redeemed),
            }
          );
        },
        get activeForToken() {
          return row ? enrollment.countTarget(enrollment.startOf(row).target, now, current?.capabilityId ?? null) : 0;
        },
      });
      if (decision.status !== "issue" || !row) {
        return relayRejection(decision.status === "issue" ? "enrollment_rejected" : decision.status, now);
      }
      const start = enrollment.startOf(row);
      // A token change adds an installation to the new target even though it rotates the capability.
      if (current && enrollment.countTarget(start.target, now, current.capabilityId) >= MAX_ACTIVE_INSTALLATIONS_PER_TOKEN) {
        return relayRejection("installation_limit", now);
      }
      if (current && enrollment.retire(current, now, "capability_revoked")) {
        this.delivery.cancelCapability(current);
        for (const { nonce } of enrollment.supersedeChallenges(current, current.capabilityId)) {
          this.delivery.cancelChallenges({ instanceHandle, installationId: body.installationId, nonce });
        }
      }
      const capabilityId = randomId(24);
      enrollment.issue(start, capabilityId, decision.expiresAt, now);
      enrollment.consumeGrant(row);
      return { capabilityId, instanceHandle, installationId: body.installationId, expiresAt: decision.expiresAt };
    });
  }

  revoke(body: InstallationRevoke, auth: RevokeAuth, source: string) {
    const { instanceHandle, installationId } = body;
    if (auth.action === "sender-revoke" && auth.proof.instanceHandle !== instanceHandle) {
      return relayRejection("enrollment_rejected", this.delivery.wallTime());
    }
    return this.store.transaction(() => {
      const { now, budgetNow } = this.delivery.controlTime();
      this.enrollment.clean(now);
      const nonce = verifyRelayNonce(nodePushCrypto, this.nonceKey, body.nonce, now);
      const pairKnown = this.enrollment.pairKnown(instanceHandle, installationId, now);
      const addressRetryAfter = nonce && !pairKnown ? this.unverified(source, budgetNow) : null;
      const decision = decideInstallationRevoke({ ...auth, body, nonce, pairKnown, addressRetryAfter, now, crypto: nodePushCrypto });
      if (decision.verified) {
        const wait =
          auth.action === "app-revoke" ? this.verified("installation", installationId, budgetNow) : this.verified("sender", instanceHandle, budgetNow);
        if (wait !== null) return rateLimitedResponse(wait, now);
      }
      if (decision.status === "rate_limited") return rateLimitedResponse(decision.retryAfterSeconds, now);
      if (decision.status !== "revoked") return relayRejection(decision.status, now);
      this.revokePair(instanceHandle, installationId, now, decision.tombstoneExpiresAt);
      return { status: "revoked" as const };
    });
  }

  private revokePair(instanceHandle: string, installationId: string, now: number, tombstoneExpiresAt: number) {
    this.enrollment.revokePair(instanceHandle, installationId, tombstoneExpiresAt);
    const capability = this.enrollment.pairCapability(instanceHandle, installationId);
    if (capability && this.enrollment.retire(capability, now, "capability_revoked")) this.delivery.cancelCapability(capability);
    this.delivery.cancelChallenges({ instanceHandle, installationId });
  }

  setServerState(id: string, state: ServerState) {
    return this.store.transaction(() => {
      const handles: string[] = [];
      if (state === "revoked") {
        const keys = this.enrollment.serverKeys(id);
        for (const { publicKey } of keys) {
          if (!publicKey) return false;
          handles.push(publicKey);
        }
        if (handles.length === 0) return false;
      }
      if (!this.enrollment.setState(id, state)) return false;
      if (state === "active") return true;
      const now = this.delivery.wallTime();
      for (const { instanceHandle, installationId } of this.enrollment.serverPairs(id)) {
        if (state === "revoked") {
          this.revokePair(instanceHandle, installationId, now, now + TERMINAL_STATE_TTL_SECONDS);
        } else {
          const capability = this.enrollment.pairCapability(instanceHandle, installationId);
          if (capability) this.delivery.cancelCapability(capability);
          this.enrollment.dropAttempts(instanceHandle, installationId);
          this.delivery.cancelChallenges({ instanceHandle, installationId });
        }
      }
      // Publish durable policy before committing. Replicas consult it even if the SQLite commit fails afterward.
      if (state === "revoked") this.revocations.add(handles);
      return true;
    });
  }

  applyRevocations() {
    this.store.transaction(() => {
      const keys = this.revocations.keys();
      this.enrollment.reconcileRevokedGroups(keys);
      const now = this.delivery.wallTime();
      for (const key of keys) {
        for (const { instanceHandle, installationId } of this.enrollment.instancePairs(key)) {
          this.revokePair(instanceHandle, installationId, now, now + TERMINAL_STATE_TTL_SECONDS);
        }
      }
    });
  }

  cleanup() {
    const now = this.delivery.wallTime();
    if (this.enrollment.needsCleanup(now) || this.enrollment.hasUnusedServers(now)) {
      this.store.transaction(() => {
        const { now } = this.delivery.controlTime();
        this.enrollment.clean(now);
        this.enrollment.pruneServers(now);
      });
    }
  }
}
