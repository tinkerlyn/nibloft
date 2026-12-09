// Replay model from the third security review. A small in-memory relay built from the package's own decision functions. It stores what the README says the
// relay stores (attempts under (installation key, nonce), pair tombstones, grants, one capability per key) and is
// used to replay captured messages.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PUSH_RATE_LIMITS,
  computeEnrollmentReceipt,
  decideEnrollmentProof,
  decideEnrollmentRedeem,
  decideEnrollmentStart,
  decideInstallationRevoke,
  decidePushSend,
  enrollmentProofFor,
  pushSigningBytes,
  rateRetryAfter,
  relayNonceFor,
  sendRetryAfter,
  verifyRelayNonce,
  type InstallationState,
  type PendingEnrollment,
  type PendingGrant,
  type PushCrypto,
  type PushSigningInput,
} from "../src/index.js";
import { acceptsRegistrationCommit, buildRegistrationIntent, decideCommitRetry, MIN_LEASE_SECONDS } from "../src/index.js";
import { nodeCrypto } from "./support.js";

const crypto: PushCrypto = nodeCrypto;
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

type Key = { pub: string; priv: KeyObject };
function newKey(): Key {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pub: publicKey.export({ format: "jwk" }).x as string, priv: privateKey };
}
const sig = (key: Key, input: PushSigningInput) => sign(null, pushSigningBytes(input), key.priv).toString("base64url");

const ROUTE = { topic: "dev.nibloft.ipad", environment: "production" as const };
const T0 = 1_800_000_030; // a window start (multiple of 30)

class Relay {
  t = T0;
  nonceKey = Buffer.alloc(32, 9);
  attempts = new Map<string, PendingEnrollment & { token: string }>();
  tombs = new Map<string, { expiresAt: number }>();
  grants = new Map<string, PendingGrant & { token: string }>();
  caps = new Map<string, InstallationState & { token: string }>();
  pushes: { token: string; installationId: string; nonce: string; secret: string }[] = [];
  challengeLog = new Map<string, number[]>();
  decisionCalls = 0;

  nonce() {
    return relayNonceFor(crypto, this.nonceKey, this.t).nonce;
  }
  purge() {
    for (const [k, a] of this.attempts) if (this.t >= a.expiresAt) this.attempts.delete(k);
    for (const [k, v] of this.tombs) if (this.t >= v.expiresAt) this.tombs.delete(k);
  }
  start(body: any, signature: string): string {
    this.purge();
    const k = `${body.installationId}|${body.nonce}`;
    const d = decideEnrollmentStart({
      body,
      signature,
      nonce: verifyRelayNonce(crypto, this.nonceKey, body.nonce, this.t),
      pending: this.attempts.get(k),
      addressRetryAfter: null,
      routes: [ROUTE],
      current: this.caps.get(body.installationId),
      tombstone: this.tombs.get(`${body.instanceHandle}|${body.installationId}`),
      now: this.t,
      crypto,
    });
    if (d.status !== "challenge") return d.status;
    const tk = `${body.target.deviceToken}|${body.target.topic}|${body.target.environment}`;
    const wait = rateRetryAfter(PUSH_RATE_LIMITS.challengePerTarget, this.challengeLog.get(tk) ?? [], this.t);
    if (wait !== null) return "rate_limited";
    this.challengeLog.set(tk, [...(this.challengeLog.get(tk) ?? []), this.t]);
    const secret = b64(randomBytes(32));
    this.attempts.set(k, { start: body, secret, expiresAt: d.expiresAt, consumed: false, token: body.target.deviceToken });
    this.pushes.push({ token: body.target.deviceToken, installationId: body.installationId, nonce: body.nonce, secret });
    return "challenge";
  }
  proof(body: any, signature: string): { status: string; grant?: string } {
    this.purge();
    const p = this.attempts.get(`${body.installationId}|${body.nonce}`);
    const d = decideEnrollmentProof({ body, signature, pending: p, now: this.t, crypto });
    if (d.status !== "grant" || !p) return { status: d.status };
    if (d.existing) return { status: "grant", grant: d.existing };
    p.consumed = true;
    const grant = b64(randomBytes(32));
    p.grant = { grant, expiresAt: d.expiresAt, receipt: body.receipt };
    this.grants.set(`${p.start.instanceHandle}|${grant}`, {
      instanceHandle: p.start.instanceHandle,
      installationId: p.start.installationId,
      expiresAt: d.expiresAt,
      replaces: p.start.replaces,
      consumed: false,
      token: p.token,
    });
    return { status: "grant", grant };
  }
  redeem(body: any, proofObj: { instanceHandle: string; signature: string }): { status: string; capabilityId?: string } {
    this.purge();
    const g = this.grants.get(`${proofObj.instanceHandle}|${body.grant}`);
    const current = this.caps.get(body.installationId);
    const live = [...this.caps.values()].filter((c) => c.state === "active" && this.t < c.expiresAt && g && c.token === g.token).length;
    const d = decideEnrollmentRedeem({
      body,
      proof: proofObj,
      readGrant: (scope, grant) => this.grants.get(`${scope}|${grant}`),
      current,
      activeForToken: live,
      tombstone: this.tombs.get(`${proofObj.instanceHandle}|${body.installationId}`),
      now: this.t,
      crypto,
    });
    if (d.status !== "issue" || !g) return { status: d.status };
    g.consumed = true;
    if (current && current.state === "active") current.state = "capability_revoked";
    const capabilityId = b64(randomBytes(24));
    this.caps.set(body.installationId, {
      ...ROUTE,
      instanceHandle: proofObj.instanceHandle,
      capabilityId,
      expiresAt: d.expiresAt,
      state: "active",
      token: g.token,
    });
    return { status: "issue", capabilityId };
  }
  revoke(action: "app-revoke" | "sender-revoke", body: any, signer: { signature: string; instanceHandle?: string }) {
    this.purge();
    const nonce = verifyRelayNonce(crypto, this.nonceKey, body.nonce, this.t);
    const pair = `${body.instanceHandle}|${body.installationId}`;
    const cap = this.caps.get(body.installationId);
    const pairKnown =
      this.tombs.has(pair) ||
      (cap !== undefined && cap.instanceHandle === body.instanceHandle) ||
      [...this.attempts.values()].some((a) => `${a.start.instanceHandle}|${a.start.installationId}` === pair) ||
      [...this.grants.values()].some((g) => `${g.instanceHandle}|${g.installationId}` === pair);
    const common = { body, nonce, pairKnown, addressRetryAfter: null, now: this.t, crypto };
    const d =
      action === "app-revoke"
        ? decideInstallationRevoke({ ...common, action, signature: signer.signature })
        : decideInstallationRevoke({ ...common, action, proof: { instanceHandle: signer.instanceHandle!, signature: signer.signature } });
    if (d.status !== "revoked") return d.status;
    const old = this.tombs.get(pair);
    this.tombs.set(pair, { expiresAt: Math.max(old?.expiresAt ?? 0, d.tombstoneExpiresAt) });
    if (cap && cap.instanceHandle === body.instanceHandle) cap.state = "capability_revoked";
    for (const [k, a] of this.attempts)
      if (a.start.installationId === body.installationId && a.start.instanceHandle === body.instanceHandle) this.attempts.delete(k);
    for (const [k, g] of this.grants) if (g.installationId === body.installationId && g.instanceHandle === body.instanceHandle) this.grants.delete(k);
    return "revoked";
  }
}

const token = b64(Buffer.alloc(32, 5));
const mkStart = (inst: Key, app: Key, nonce: string, replaces: string | null = null, tok = token) => {
  const body = { instanceHandle: inst.pub, installationId: app.pub, nonce, target: { ...ROUTE, deviceToken: tok }, replaces };
  return { body, signature: sig(app, { action: "enrollment-start", body }) };
};

/** Enrol fully (start, proof, redeem). Returns the capability and the signed messages, as a sniffer would see them. */
function enrol(relay: Relay, inst: Key, app: Key, replaces: string | null = null, leaseSeconds = 6 * 86_400) {
  const s = mkStart(inst, app, relay.nonce(), replaces);
  expect(relay.start(s.body, s.signature)).toBe("challenge");
  const push = relay.pushes.at(-1)!;
  const p = enrollmentProofFor(
    crypto,
    { aps: { "content-available": 1 }, installationId: push.installationId, nonce: push.nonce, secret: push.secret },
    s.body,
  )!;
  const proofSig = sig(app, { action: "enrollment-proof", body: p });
  const g = relay.proof(p, proofSig);
  expect(g.status).toBe("grant");
  const rbody = { installationId: app.pub, grant: g.grant!, expiresAt: relay.t + leaseSeconds };
  const rsig = sig(inst, { action: "enrollment-redeem", body: { ...rbody, instanceHandle: inst.pub } });
  const r = relay.redeem(rbody, { instanceHandle: inst.pub, signature: rsig });
  expect(r.status).toBe("issue");
  return { s, p, proofSig, g: g.grant!, capabilityId: r.capabilityId!, rbody, rsig };
}

describe("replay of captured enrolment messages inside the nonce's 2 minutes", () => {
  it("a captured start is coalesced while pending, attempt_spent once consumed, nonce_invalid after the record is gone", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey();
    relay.t = T0 + 29; // last second of the window: nonce lives until T0+120, attempt until T0+149
    const s = mkStart(inst, app, relay.nonce());
    expect(relay.start(s.body, s.signature)).toBe("challenge");
    relay.t += 1;
    expect(relay.start(s.body, s.signature)).toBe("coalesced");
    expect(relay.pushes).toHaveLength(1);
    // finish the enrolment
    const push = relay.pushes[0]!;
    const p = enrollmentProofFor(crypto, { aps: { "content-available": 1 }, ...push }, s.body)!;
    const g = relay.proof(p, sig(app, { action: "enrollment-proof", body: p }));
    expect(g.status).toBe("grant");
    // replays of start and proof while the nonce is valid: the start is spent, the proof gets the same grant back
    relay.t = T0 + 100;
    expect(relay.start(s.body, s.signature)).toBe("attempt_spent");
    expect(relay.proof(p, sig(app, { action: "enrollment-proof", body: p }))).toEqual({ status: "grant", grant: g.grant });
    expect(relay.grants.size).toBe(1);
    // last instant of the nonce, then the attempt's own deadline
    relay.t = T0 + 119;
    expect(relay.start(s.body, s.signature)).toBe("attempt_spent");
    relay.t = T0 + 120;
    // nonce is dead but the consumed attempt is still stored until T0+149: the stored attempt answers first
    expect(relay.start(s.body, s.signature)).toBe("attempt_spent");
    expect(relay.attempts.size).toBe(1);
    relay.t = T0 + 149;
    expect(relay.start(s.body, s.signature)).toBe("nonce_invalid");
    expect(relay.attempts.size).toBe(0);
    expect(relay.pushes).toHaveLength(1);
  });

  it("a captured start cannot be replayed after a revoke, and a captured revoke has no effect on a later enrolment of the same pair", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey();
    const e = enrol(relay, inst, app);
    const rv = { instanceHandle: inst.pub, installationId: app.pub, nonce: relay.nonce() };
    const rvSig = sig(app, { action: "app-revoke", body: rv });
    relay.t += 5;
    expect(relay.revoke("app-revoke", rv, { signature: rvSig })).toBe("revoked");
    expect(relay.caps.get(app.pub)!.state).toBe("capability_revoked");
    // replay of the start under the same nonce, and a brand-new start for the same pair
    expect(relay.start(e.s.body, e.s.signature)).toBe("enrollment_rejected");
    const again = mkStart(inst, app, relay.nonce());
    expect(relay.start(again.body, again.signature)).toBe("enrollment_rejected"); // tombstone
    // replay of the revoke is answered the same and only extends the tombstone
    relay.t += 5;
    expect(relay.revoke("app-revoke", rv, { signature: rvSig })).toBe("revoked");
    // after the nonce is dead the same revoke does nothing
    relay.t += 200;
    expect(relay.revoke("app-revoke", rv, { signature: rvSig })).toBe("nonce_invalid");
    // the key holder can enrol the same key under another instance at once (tombstone is per pair)
    const other = newKey();
    const second = mkStart(other, app, relay.nonce());
    expect(relay.start(second.body, second.signature)).toBe("challenge");
  });

  it("a revoke signed for one pair is not valid for another instance or installation", () => {
    const relay = new Relay();
    const instA = newKey(),
      instB = newKey(),
      app = newKey(),
      app2 = newKey();
    const rv = { instanceHandle: instA.pub, installationId: app.pub, nonce: relay.nonce() };
    const rvSig = sig(app, { action: "app-revoke", body: rv });
    expect(relay.revoke("app-revoke", { ...rv, instanceHandle: instB.pub }, { signature: rvSig })).toBe("enrollment_rejected");
    expect(relay.revoke("app-revoke", { ...rv, installationId: app2.pub }, { signature: rvSig })).toBe("enrollment_rejected");
    // an app signature is not a sender signature and vice versa
    expect(relay.revoke("sender-revoke", rv, { signature: rvSig, instanceHandle: instA.pub })).toBe("enrollment_rejected");
  });

  it("a stranger's revokes under unknown keys write tombstones only for their own pairs", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey(),
      stranger = newKey();
    const rv = { instanceHandle: inst.pub, installationId: stranger.pub, nonce: relay.nonce() };
    expect(relay.revoke("app-revoke", rv, { signature: sig(stranger, { action: "app-revoke", body: rv }) })).toBe("revoked");
    expect(relay.tombs.size).toBe(1);
    // stranger cannot sign for the victim key, nor as the victim's instance
    const forged = { instanceHandle: inst.pub, installationId: app.pub, nonce: relay.nonce() };
    expect(relay.revoke("app-revoke", forged, { signature: sig(stranger, { action: "app-revoke", body: forged }) })).toBe("enrollment_rejected");
    expect(relay.revoke("sender-revoke", forged, { signature: sig(stranger, { action: "sender-revoke", body: forged }), instanceHandle: inst.pub })).toBe(
      "enrollment_rejected",
    );
    const s = mkStart(inst, app, relay.nonce());
    expect(relay.start(s.body, s.signature)).toBe("challenge");
  });

  it("a live capability cannot be replaced or duplicated without the key and naming it; a lapsed one can be re-enrolled by the key holder, also elsewhere", () => {
    const relay = new Relay();
    const inst = newKey(),
      other = newKey(),
      app = newKey(),
      attacker = newKey();
    const e = enrol(relay, inst, app);
    relay.t += 30; // a later window: the first window's nonce already has a spent attempt for this key
    // attacker has no key: any start for the victim key fails
    const forged = mkStart(inst, app, relay.nonce());
    forged.signature = sig(attacker, { action: "enrollment-start", body: forged.body });
    expect(relay.start(forged.body, forged.signature)).toBe("enrollment_rejected");
    // key holder: null, wrong id, another instance
    const nullStart = mkStart(inst, app, relay.nonce(), null);
    expect(relay.start(nullStart.body, nullStart.signature)).toBe("capability_mismatch");
    const wrong = mkStart(inst, app, relay.nonce(), b64(randomBytes(24)));
    expect(relay.start(wrong.body, wrong.signature)).toBe("capability_mismatch");
    const moved = mkStart(other, app, relay.nonce(), e.capabilityId);
    expect(relay.start(moved.body, moved.signature)).toBe("enrollment_rejected");
    // replaces names the live capability: renewal, one wins, the second grant is refused at redeem
    const ren1 = mkStart(inst, app, relay.nonce(), e.capabilityId);
    expect(relay.start(ren1.body, ren1.signature)).toBe("challenge");
    relay.t += 30; // new window, new nonce, a second attempt for the same key
    const ren2 = mkStart(inst, app, relay.nonce(), e.capabilityId);
    expect(relay.start(ren2.body, ren2.signature)).toBe("challenge");
    const finish = (s: { body: any }, push: (typeof relay.pushes)[number]) => {
      const p = enrollmentProofFor(crypto, { aps: { "content-available": 1 }, ...push }, s.body)!;
      const g = relay.proof(p, sig(app, { action: "enrollment-proof", body: p }));
      const rbody = { installationId: app.pub, grant: g.grant!, expiresAt: relay.t + 6 * 86_400 };
      return relay.redeem(rbody, {
        instanceHandle: inst.pub,
        signature: sig(inst, { action: "enrollment-redeem", body: { ...rbody, instanceHandle: inst.pub } }),
      });
    };
    const r1 = finish(ren1, relay.pushes.at(-2)!);
    const r2 = finish(ren2, relay.pushes.at(-1)!);
    expect([r1.status, r2.status]).toEqual(["issue", "enrollment_rejected"]);
    // after the lease lapses the key holder may enrol under another instance
    relay.t = relay.caps.get(app.pub)!.expiresAt + 1;
    const lapsedMove = mkStart(other, app, relay.nonce());
    expect(relay.start(lapsedMove.body, lapsedMove.signature)).toBe("challenge");
  });

  it("a proof is bound to its own attempt: another attempt's receipt does not pass", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey();
    const s1 = mkStart(inst, app, relay.nonce());
    relay.start(s1.body, s1.signature);
    relay.t += 30;
    const s2 = mkStart(inst, app, relay.nonce());
    relay.start(s2.body, s2.signature);
    const [p1, p2] = relay.pushes;
    // receipt for attempt 2 presented under attempt 1's nonce
    const receipt = computeEnrollmentReceipt(crypto, p2!.secret, s2.body);
    const body = { instanceHandle: inst.pub, installationId: app.pub, nonce: s1.body.nonce, receipt };
    expect(relay.proof(body, sig(app, { action: "enrollment-proof", body })).status).toBe("enrollment_rejected");
    expect(p1!.nonce).not.toBe(p2!.nonce);
  });

  it("a consumed attempt under the same nonce answers attempt_spent; the next window's start answers capability_mismatch", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey();
    const e = enrol(relay, inst, app); // first enrolment completes; receipt (capabilityId) is lost to the app
    // The app never learned the capability; within the same 2 minutes it retries its start unchanged
    const retry = mkStart(inst, app, e.s.body.nonce, null);
    expect(relay.start(retry.body, retry.signature)).toBe("attempt_spent"); // consumed attempt, same nonce
    // later window: now a live capability exists and the answer is the one the README recovery expects
    relay.t += 30;
    const later = mkStart(inst, app, relay.nonce(), null);
    expect(relay.start(later.body, later.signature)).toBe("capability_mismatch");
  });

  it("a hostile server cannot pick a short lease: the relay refuses a redeem below the minimum", () => {
    for (const [lease, status] of [
      [1, "time_out_of_window"],
      [MIN_LEASE_SECONDS - 1, "time_out_of_window"],
      [MIN_LEASE_SECONDS, "issue"],
    ] as const) {
      const relay = new Relay();
      const inst = newKey(),
        app = newKey();
      const s = mkStart(inst, app, relay.nonce());
      expect(relay.start(s.body, s.signature)).toBe("challenge");
      const push = relay.pushes.at(-1)!;
      const p = enrollmentProofFor(crypto, { aps: { "content-available": 1 }, ...push }, s.body)!;
      const g = relay.proof(p, sig(app, { action: "enrollment-proof", body: p }));
      const rbody = { installationId: app.pub, grant: g.grant!, expiresAt: relay.t + lease };
      const r = relay.redeem(rbody, {
        instanceHandle: inst.pub,
        signature: sig(inst, { action: "enrollment-redeem", body: { ...rbody, instanceHandle: inst.pub } }),
      });
      expect(r.status).toBe(status);
    }
  });
});

describe("challenge budget is shared by every profile and server on one token", () => {
  it("four starts for one token in an hour: the fourth is rate_limited whichever key or instance signs it", () => {
    const relay = new Relay();
    const results: string[] = [];
    for (let i = 0; i < 4; i++) {
      relay.t = T0 + i * 30;
      const s = mkStart(newKey(), newKey(), relay.nonce());
      results.push(relay.start(s.body, s.signature));
    }
    expect(results).toEqual(["challenge", "challenge", "challenge", "rate_limited"]);
    // a different (even fabricated) token has its own budget
    const s = mkStart(newKey(), newKey(), relay.nonce(), null, b64(randomBytes(32)));
    expect(relay.start(s.body, s.signature)).toBe("challenge");
  });
});

describe("recovery path: repeating the last commit", () => {
  const principal = { sessionId: "s", userId: "u" };
  it("acceptsRegistrationCommit refuses a consumed or expired intent; decideCommitRetry returns the stored receipt days later", () => {
    const inst = newKey(),
      app = newKey();
    const intentFields = { instanceHandle: inst.pub, installationId: app.pub, instanceId: "a".repeat(32), intentId: b64(randomBytes(24)) };
    const intent = buildRegistrationIntent(intentFields, T0);
    const body = { ...intentFields, grant: b64(randomBytes(32)) };
    const signature = sig(app, { action: "registration-commit", body });
    const stored = { ...principal, intent, consumed: false };
    expect(acceptsRegistrationCommit({ body, signature, stored, principal, now: T0 + 5, crypto })).toBe(true);
    expect(acceptsRegistrationCommit({ body, signature, stored: { ...stored, consumed: true }, principal, now: T0 + 6, crypto })).toBe(false);
    // renewal days later: the intent is long expired
    expect(acceptsRegistrationCommit({ body, signature, stored, principal, now: T0 + 4 * 86_400, crypto })).toBe(false);
    const receipt = { instanceHandle: inst.pub, installationId: app.pub, capabilityId: b64(randomBytes(24)), expiresAt: T0 + 7 * 86_400 };
    const registration = { ...principal, commit: body, receipt, revoked: false };
    expect(decideCommitRetry({ body, signature, stored: registration, principal, now: T0 + 4 * 86_400, crypto })).toEqual({ status: "receipt", receipt });
  });
});

describe("signature work before any budget", () => {
  it("decideEnrollmentStart tells a bad signature from a verified start refused for another reason", () => {
    const relay = new Relay();
    const inst = newKey(),
      app = newKey(),
      other = newKey();
    const s = mkStart(inst, app, relay.nonce());
    const badSig = sig(other, { action: "enrollment-start", body: s.body });
    const tomb = { expiresAt: T0 + 1000 };
    const verifiedButRefused = decideEnrollmentStart({
      body: s.body,
      signature: s.signature,
      nonce: verifyRelayNonce(crypto, relay.nonceKey, s.body.nonce, T0),
      pending: undefined,
      addressRetryAfter: null,
      routes: [ROUTE],
      current: undefined,
      tombstone: tomb,
      now: T0,
      crypto,
    });
    const bad = decideEnrollmentStart({
      body: s.body,
      signature: badSig,
      nonce: verifyRelayNonce(crypto, relay.nonceKey, s.body.nonce, T0),
      pending: undefined,
      addressRetryAfter: null,
      routes: [ROUTE],
      current: undefined,
      tombstone: undefined,
      now: T0,
      crypto,
    });
    expect(verifiedButRefused).toEqual({ status: "enrollment_rejected", verified: true });
    expect(bad).toEqual({ status: "enrollment_rejected", verified: false });
  });

  it("cost of one request with a fresh valid key and a valid-looking R, rejected by the platform verifier (ms per request, Node)", () => {
    const N = 200;
    const reqs: { body: any; signature: string }[] = [];
    const relay = new Relay();
    const nonce = relay.nonce();
    for (let i = 0; i < N; i++) {
      const R = Buffer.from(newKey().pub, "base64url"); // a fresh valid point per request, so no cache hit for R either
      const app = newKey();
      const s = mkStart(newKey(), app, nonce);
      const S = Buffer.alloc(32, 0);
      S.writeUInt32LE(i + 1, 0); // S << L
      reqs.push({ body: s.body, signature: Buffer.concat([R, S]).toString("base64url") });
    }
    const t0 = performance.now();
    let rejected = 0;
    for (const r of reqs) {
      const d = decideEnrollmentStart({
        body: r.body,
        signature: r.signature,
        nonce: verifyRelayNonce(crypto, relay.nonceKey, nonce, T0),
        pending: undefined,
        addressRetryAfter: null,
        routes: [ROUTE],
        current: undefined,
        tombstone: undefined,
        now: T0,
        crypto,
      });
      if (d.status === "enrollment_rejected") rejected++;
    }
    const perRequest = (performance.now() - t0) / N;
    expect(perRequest).toBeGreaterThan(0);
    expect(rejected).toBe(N);
    // With the client address over its budget, the same requests cost no signature check at all.
    let verifies = 0;
    const counting: PushCrypto = { ...crypto, ed25519Verify: (...args) => (verifies++, crypto.ed25519Verify(...args)) };
    for (const r of reqs) {
      const d = decideEnrollmentStart({
        body: r.body,
        signature: r.signature,
        nonce: verifyRelayNonce(crypto, relay.nonceKey, nonce, T0),
        pending: undefined,
        addressRetryAfter: 10,
        routes: [ROUTE],
        current: undefined,
        tombstone: undefined,
        now: T0,
        crypto: counting,
      });
      expect(d).toEqual({ status: "rate_limited", retryAfterSeconds: 10, verified: false });
    }
    expect(verifies).toBe(0);
  });
});

describe("send: end of lease and per-instance share of a token", () => {
  it("a send accepted one second before lease end is queued only until the lease end, and a retry after the lease end gets capability_expired", () => {
    const inst = newKey(),
      app = newKey();
    const cap = { instanceHandle: inst.pub, installationId: app.pub, capabilityId: b64(randomBytes(24)), expiresAt: T0 + 10, state: "active" as const };
    const body = { capabilityId: cap.capabilityId, idempotencyKey: b64(randomBytes(16)), kind: "mention" as const, expiresAt: T0 + 300 };
    const proof = { instanceHandle: inst.pub, signature: sig(inst, { action: "send", body: { ...body, instanceHandle: inst.pub } }) };
    const first = decidePushSend({ body, proof, readCapability: () => cap, readAccepted: () => undefined, now: T0 + 9, crypto });
    expect(first).toMatchObject({ status: "accept", queueUntil: T0 + 10 });
    const retry = decidePushSend({
      body,
      proof,
      readCapability: () => cap,
      readAccepted: () => ({ request: body, eventHandle: b64(randomBytes(24)) }),
      now: T0 + 11,
      crypto,
    });
    expect(retry.status).toBe("capability_expired");
  });

  it("one server cannot take more than 20 a minute and 120 an hour of a token; another server still gets 10 and 60", () => {
    const aMinute = Array.from({ length: 20 }, (_, i) => T0 - i);
    expect(sendRetryAfter({ installationKind: [], token: aMinute, tokenInstance: aMinute, instance: aMinute }, T0)).not.toBeNull(); // A is refused
    expect(sendRetryAfter({ installationKind: [], token: aMinute, tokenInstance: [], instance: [] }, T0)).toBeNull(); // B still admitted
    const aHour = Array.from({ length: 120 }, (_, i) => T0 - 30 * i);
    expect(sendRetryAfter({ installationKind: [], token: aHour, tokenInstance: aHour, instance: aHour }, T0)).not.toBeNull();
    expect(sendRetryAfter({ installationKind: [], token: aHour, tokenInstance: [], instance: [] }, T0)).toBeNull();
    // two such servers can still fill the token: the one-third share needs a single hostile server
    const bMinute = Array.from({ length: 10 }, (_, i) => T0 - i);
    expect(sendRetryAfter({ installationKind: [], token: [...aMinute, ...bMinute], tokenInstance: [], instance: [] }, T0)).not.toBeNull();
  });

  it("silent challenge arithmetic: 8 enrolments on one token under a rolling 3 an hour take 2 hours, not 3", () => {
    const log: number[] = [];
    let t = 0;
    let sent = 0;
    while (sent < 8) {
      const wait = rateRetryAfter(PUSH_RATE_LIMITS.challengePerTarget, log, t);
      if (wait === null) {
        log.push(t);
        sent++;
      } else t += wait;
    }
    expect(t).toBe(2 * 3600);
  });
});
