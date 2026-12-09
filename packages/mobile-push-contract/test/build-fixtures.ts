// Builds every fixture in test/fixtures from fixed seeds. `fixtures.test.ts` checks that the committed files equal
// this output; `WRITE_FIXTURES=1 pnpm vitest run test/fixtures.test.ts` rewrites them. The curve arithmetic below is
// independent of src/ed25519.ts, so the mixed-order and torsion vectors do not depend on the code they test.
import { createHash, createHmac, createPrivateKey, createPublicKey, sign } from "node:crypto";
import * as m from "../src/index.js";

const hmacOnly: m.PushCrypto = {
  ed25519Verify: () => false,
  hmacSha256: (key, message) => new Uint8Array(createHmac("sha256", key).update(message).digest()),
};

export const FIXTURE_NOW = 1_800_000_000;
const now = FIXTURE_NOW;
const derive = (name: string, n: number) => createHash("sha256").update(`nibloft-push-fixture/${name}`).digest().subarray(0, n);
const b64 = (name: string, n: number) => Buffer.from(derive(name, n)).toString("base64url");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const seeds = {
  server: "9d61b19deffd5a60ba844af492ec2cc444449c5697b326919703bac031cae7f6",
  app: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
  otherServer: "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
};
type Seed = keyof typeof seeds;
const privateKey = (seed: string) =>
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "hex")]), format: "der", type: "pkcs8" });
const publicKeys = Object.fromEntries(
  Object.entries(seeds).map(([name, seed]) => [name, createPublicKey(privateKey(seed)).export({ format: "jwk" }).x!]),
) as Record<Seed, string>;

// Independent curve arithmetic (RFC 8032 section 5.1.4 addition, extended coordinates).
const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const md = (x: bigint) => ((x % P) + P) % P;
const pw = (base: bigint, exponent: bigint) => {
  let result = 1n;
  let b = md(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = md(result * b);
    b = md(b * b);
  }
  return result;
};
const D = md(-121665n * pw(121666n, P - 2n));
const SQRT_M1 = pw(2n, (P - 1n) / 4n);
type Point = [bigint, bigint, bigint, bigint];
const O: Point = [0n, 1n, 1n, 0n];
const add = (a: Point, b: Point): Point => {
  const A = md((a[1] - a[0]) * (b[1] - b[0]));
  const B = md((a[1] + a[0]) * (b[1] + b[0]));
  const C = md(a[3] * 2n * D * b[3]);
  const Dz = md(a[2] * 2n * b[2]);
  const [E, F, G, H] = [B - A, Dz - C, Dz + C, B + A];
  return [md(E * F), md(G * H), md(F * G), md(E * H)];
};
const negate = (p: Point): Point => [md(-p[0]), p[1], p[2], md(-p[3])];
const mul = (p: Point, scalar: bigint) => {
  let result = O;
  let q = p;
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) result = add(result, q);
    q = add(q, q);
  }
  return result;
};
const le = (bytes: Uint8Array) => {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
};
const toLe = (value: bigint, n = 32) => {
  const out = new Uint8Array(n);
  let v = value;
  for (let i = 0; i < n; i++) {
    out[i] = Number(v & 255n);
    v >>= 8n;
  }
  return out;
};
const encodePoint = (p: Point) => {
  const zi = pw(p[2], P - 2n);
  const out = toLe(md(p[1] * zi));
  out[31] |= Number(md(p[0] * zi) & 1n) << 7;
  return out;
};
const decodePoint = (bytes: Uint8Array): Point | undefined => {
  const y = le(bytes) & (2n ** 255n - 1n);
  const sign = bytes[31] >> 7;
  if (y >= P) return undefined;
  const x2 = md(md(y * y - 1n) * pw(md(D * y * y + 1n), P - 2n));
  let x = pw(x2, (P + 3n) / 8n);
  if (md(x * x) !== x2) x = md(x * SQRT_M1);
  if (md(x * x) !== x2 || (x === 0n && sign === 1)) return undefined;
  if (Number(x & 1n) !== sign) x = P - x;
  return [x, y, 1n, md(x * y)];
};
const isIdentity = (p: Point) => md(p[0]) === 0n && md(p[1] - p[2]) === 0n;
const BASE = decodePoint(toLe(md(4n * pw(5n, P - 2n))))!;
const T8 = decodePoint(Buffer.from("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "hex"))!;
const torsion = Array.from({ length: 8 }, (_, k) => mul(T8, BigInt(k)));
const sha512 = (...parts: Uint8Array[]) => createHash("sha512").update(Buffer.concat(parts)).digest();
const challengeScalar = (R: Uint8Array, A: Uint8Array, M: Uint8Array) => le(sha512(R, A, M)) % L;

function cofactorlessVerify(A: Uint8Array, M: Uint8Array, signature: Uint8Array) {
  const point = decodePoint(A);
  const R = signature.subarray(0, 32);
  const S = le(signature.subarray(32));
  if (!point || S >= L) return false;
  return hex(encodePoint(add(mul(BASE, S), mul(negate(point), challengeScalar(R, A, M))))) === hex(R);
}

export function buildFixtures() {
  if (!isIdentity(mul(T8, 8n)) || isIdentity(mul(T8, 4n))) throw new Error("T8 is not of order 8");
  const instanceHandle = publicKeys.server;
  const installationId = publicKeys.app;
  const instanceId = "f840e641efcc4ab29ed81aae65134802";
  const nonceKey = derive("relay-nonce-key", 32);
  const nonceIssued = m.relayNonceFor(hmacOnly, nonceKey, now);
  const nonce = nonceIssued.nonce;
  const secret = b64("secret", 32);
  const grant = b64("grant", 32);
  const capabilityId = b64("capability", 24);
  const eventHandle = b64("event", 24);
  const intentId = b64("intent", 24);
  const idempotencyKey = b64("idempotency", 16);
  const target = { environment: "production" as const, topic: "dev.nibloft.ipad", deviceToken: b64("device-token", 32) };
  const start = { instanceHandle, installationId, nonce, target, replaces: null };
  const receipt = m.computeEnrollmentReceipt(hmacOnly, secret, start);
  const collapseKey = derive("relay-collapse-key", 32);
  const collapseId = m.deriveCollapseId(hmacOnly, collapseKey, { instanceHandle, installationId, idempotencyKey });
  const send = { capabilityId, idempotencyKey, kind: "reminder_due" as const, expiresAt: now + 300 };

  const messages = {
    discovery: { contractVersion: 1, minContractVersion: 1 },
    nonceIssued,
    prepare: { installationId },
    intent: { instanceHandle, installationId, instanceId, intentId, expiresAt: now + 600 },
    start,
    started: { nonce, expiresAt: now + 120 },
    challenge: { aps: { "content-available": 1 }, installationId, nonce, secret },
    proof: { instanceHandle, installationId, nonce, receipt },
    grant: { nonce, grant, expiresAt: now + 120 },
    commit: { instanceHandle, installationId, instanceId, intentId, grant },
    redeem: { installationId, grant, expiresAt: now + 604800 },
    capability: { instanceHandle, installationId, capabilityId, expiresAt: now + 604800 },
    revoke: { instanceHandle, installationId, nonce },
    revoked: { status: "revoked" },
    send,
    feedback: { capabilityId, validUntil: now + 60 },
    alert: { aps: { alert: { "loc-key": "PUSH_REMINDER_DUE" }, sound: "default", "thread-id": installationId }, installationId, eventHandle },
  };

  const signed: [m.PushSigningAction, Seed, Record<string, unknown>][] = [
    ["enrollment-start", "app", messages.start],
    ["enrollment-proof", "app", messages.proof],
    ["registration-commit", "app", messages.commit],
    ["enrollment-redeem", "server", { ...messages.redeem, instanceHandle }],
    ["app-revoke", "app", messages.revoke],
    ["sender-revoke", "server", messages.revoke],
    ["send", "server", { ...messages.send, instanceHandle }],
    ["feedback", "server", { ...messages.feedback, instanceHandle }],
  ];
  const signBody = (action: m.PushSigningAction, signer: Seed, body: Record<string, unknown>) => {
    const canonical = m.pushSigningBytes({ action, body } as m.PushSigningInput);
    return { canonical, signature: sign(null, canonical, privateKey(seeds[signer])).toString("base64url") };
  };
  const vectors = Object.fromEntries(
    signed.map(([action, signer, body]) => {
      const { canonical, signature } = signBody(action, signer, body);
      return [action, { signer, publicKey: publicKeys[signer], body, canonical: hex(canonical), signature }];
    }),
  );

  // A send retried after a lost response must be byte-identical; a new deadline under the same key is a conflict.
  const retried = { ...send, expiresAt: now + 240 };
  const sendExchanges = [
    {
      note: "first request",
      now,
      request: send,
      signature: signBody("send", "server", { ...send, instanceHandle }).signature,
      response: { status: "accepted", eventHandle },
    },
    {
      note: "retry after a lost response, unchanged",
      now: now + 20,
      request: send,
      signature: signBody("send", "server", { ...send, instanceHandle }).signature,
      response: { status: "deduplicated", eventHandle },
    },
    {
      note: "retry with a new deadline under the same key",
      now: now + 20,
      request: retried,
      signature: signBody("send", "server", { ...retried, instanceHandle }).signature,
      response: { status: "idempotency_conflict", relayTime: now + 20 },
    },
  ];

  const points: { name: string; encoding: string; verdict: string }[] = [];
  const pushPoint = (name: string, bytes: Uint8Array, verdict: string) => points.push({ name, encoding: hex(bytes), verdict });
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  const order = (k: number) => 8 / Number(gcd(BigInt(k), 8n));
  const seen = new Set<string>();
  torsion.forEach((t, k) => {
    const encoded = encodePoint(t);
    if (seen.has(hex(encoded))) return;
    seen.add(hex(encoded));
    pushPoint(`order ${order(k)} point (${k}·T8), canonical`, encoded, "small_order");
    const y = le(encoded) & (2n ** 255n - 1n);
    const flipped = encoded.slice();
    flipped[31] ^= 0x80;
    if (!seen.has(hex(flipped)) && md(t[0] * pw(t[2], P - 2n)) === 0n) {
      seen.add(hex(flipped));
      pushPoint(`order ${order(k)} point (${k}·T8), negative zero`, flipped, "non_canonical");
    }
    if (y + P < 2n ** 255n) {
      for (const signBit of [0, 1]) {
        const alias = toLe(y + P);
        alias[31] |= signBit << 7;
        if (seen.has(hex(alias))) continue;
        seen.add(hex(alias));
        pushPoint(`order ${order(k)} point (${k}·T8), y + p, sign ${signBit}`, alias, "non_canonical");
      }
    }
  });
  for (let y = 2n; y < 19n; y++) {
    for (const signBit of [0, 1]) {
      const alias = toLe(y + P);
      alias[31] |= signBit << 7;
      pushPoint(`y = ${y} encoded as y + p, sign ${signBit}`, alias, "non_canonical");
    }
  }
  pushPoint("all ones", new Uint8Array(32).fill(255), "non_canonical");
  let offCurve = 2n;
  while (decodePoint(toLe(offCurve))) offCurve++;
  pushPoint(`off curve (y = ${offCurve})`, toLe(offCurve), "not_on_curve");
  const appPoint = decodePoint(Buffer.from(publicKeys.app, "base64url"))!;
  for (const k of [1, 2, 4]) pushPoint(`app key plus order-${8 / k} torsion point`, encodePoint(add(appPoint, torsion[k])), "mixed_order");
  pushPoint("app key", Buffer.from(publicKeys.app, "base64url"), "valid");
  pushPoint("base point", encodePoint(BASE), "valid");

  const expanded = (seed: string) => {
    const h = sha512(Buffer.from(seed, "hex"));
    const a = h.subarray(0, 32);
    a[0] &= 248;
    a[31] &= 127;
    a[31] |= 64;
    return { a: le(a), prefix: h.subarray(32) };
  };
  const app = expanded(seeds.app);
  const appKey = Buffer.from(publicKeys.app, "base64url");
  const sigBytes = (R: Uint8Array, S: bigint) => Buffer.concat([R, toLe(S)]);
  const message = (text: string) => Buffer.from(text, "utf8");
  const signatures: { name: string; publicKey: string; message: string; signature: string; verdict: "valid" | "invalid"; reason: string }[] = [];
  const pushSig = (name: string, A: Uint8Array, M: Uint8Array, signature: Uint8Array) => {
    const key = Buffer.from(A).toString("base64url");
    const keyVerdict = m.classifyEd25519Point(A);
    const rule = m.classifyEd25519Signature(signature);
    const prechecked = keyVerdict === "valid" && rule === "valid";
    const verdict = prechecked && cofactorlessVerify(A, M, signature) ? "valid" : "invalid";
    const reason = prechecked ? "equation" : keyVerdict !== "valid" ? `key ${keyVerdict}` : `signature ${rule}`;
    signatures.push({ name, publicKey: key, message: hex(M), signature: Buffer.from(signature).toString("base64url"), verdict, reason });
  };
  {
    const M = message("valid");
    const good = sign(null, M, privateKey(seeds.app));
    pushSig("valid signature", appKey, M, good);
    pushSig("valid signature over a different message", appKey, message("other"), good);
    pushSig("S + L (non-canonical S)", appKey, M, sigBytes(good.subarray(0, 32), le(good.subarray(32)) + L));
  }
  {
    const id = encodePoint(O);
    pushSig("identity key, identity R, S = 0 (verifies for any message without the check)", id, message("any message"), sigBytes(id, 0n));
  }
  {
    const A8 = encodePoint(torsion[1]);
    const R2 = encodePoint(torsion[4]);
    let i = 0;
    let M = message(`order-8 key ${i}`);
    while (challengeScalar(R2, A8, M) % 8n !== 4n) M = message(`order-8 key ${++i}`);
    pushSig("order-8 key, order-2 R, S = 0", A8, M, sigBytes(R2, 0n));
  }
  {
    const mixed = encodePoint(add(appPoint, torsion[1]));
    for (const want of [0n, 3n]) {
      let i = 0;
      let M = message(`mixed key ${i}`);
      let r = 0n;
      let R = new Uint8Array();
      for (;;) {
        r = le(sha512(app.prefix, M)) % L;
        R = encodePoint(mul(BASE, r));
        if (challengeScalar(R, mixed, M) % 8n === want) break;
        M = message(`mixed key ${++i}`);
      }
      pushSig(`mixed-order key, k mod 8 = ${want}`, mixed, M, sigBytes(R, (r + challengeScalar(R, mixed, M) * app.a) % L));
    }
  }
  {
    const M = message("mixed R");
    const r = le(sha512(app.prefix, M)) % L;
    const R = encodePoint(add(mul(BASE, r), torsion[1]));
    pushSig("honest key, mixed-order R", appKey, M, sigBytes(R, (r + challengeScalar(R, appKey, M) * app.a) % L));
  }
  {
    const M = message("identity R");
    const R = encodePoint(O);
    pushSig("honest key, identity R, S = k·a", appKey, M, sigBytes(R, (challengeScalar(R, appKey, M) * app.a) % L));
  }

  const ed25519 = {
    seeds,
    publicKeys,
    vectors,
    nonce: { relayKey: hex(nonceKey), now, windowStart: now - (now % m.NONCE_WINDOW_SECONDS), nonce, expiresAt: nonceIssued.expiresAt },
    receipt: { secret, start, canonical: hex(m.enrollmentReceiptBytes(start)), receipt },
    collapseId: {
      relayKey: hex(collapseKey),
      input: { instanceHandle, installationId, idempotencyKey },
      canonical: hex(m.collapseIdBytes({ instanceHandle, installationId, idempotencyKey })),
      collapseId,
    },
    points,
    signatures,
  };

  const relayTime = now;
  const terminal = ["capability_unknown", "capability_expired", "capability_revoked", "token_invalid"];
  const rateLimited = { status: "rate_limited", retryAfterSeconds: 30, relayTime };
  const fixtures = {
    now,
    messages,
    sendExchanges,
    sendResponses: [
      { status: "accepted", eventHandle },
      { status: "deduplicated", eventHandle },
      ...[...terminal, "payload_rejected", "idempotency_conflict", "time_out_of_window"].map((status) => ({ status, relayTime })),
      rateLimited,
    ],
    feedbackResponses: [{ status: "active" }, ...[...terminal, "payload_rejected", "time_out_of_window"].map((status) => ({ status, relayTime })), rateLimited],
    enrollmentErrors: [
      ...[
        "enrollment_rejected",
        "attempt_spent",
        "route_unavailable",
        "installation_limit",
        "capability_mismatch",
        "nonce_invalid",
        "payload_rejected",
        "time_out_of_window",
      ].map((status) => ({ status, relayTime })),
      rateLimited,
    ],
  };

  const key = (name: string) => Buffer.from(points.find((point) => point.name === name)!.encoding, "hex").toString("base64url");
  const omit = <T extends object, K extends keyof T>(value: T, name: K) => Object.fromEntries(Object.entries(value).filter(([field]) => field !== name));
  const rejected = (
    [
      ["title", "send", { ...send, title: "Quarterly review" }],
      ["body", "send", { ...send, body: "New reply from Alex" }],
      ["free text", "send", { ...send, note: "Open the project page" }],
      ["server-chosen event handle", "send", { ...send, eventHandle: "a2k_71zcevEr5uQPVF5FOCaEiaQ4doNv" }],
      ["server-chosen priority", "send", { ...send, priority: "prompt" }],
      ["wrong-length idempotency key", "send", { ...send, idempotencyKey: "UGFnZQ" }],
      ["padded idempotency key", "send", { ...send, idempotencyKey: send.idempotencyKey + "==" }],
      ["standard base64 alphabet", "send", { ...send, capabilityId: "+/" + capabilityId.slice(2) }],
      ["unknown alert kind", "send", { ...send, kind: "page_shared" }],
      ["fractional time", "send", { ...send, expiresAt: send.expiresAt + 0.5 }],
      ["unknown nested field", "start", { ...start, target: { ...target, account: "Alex" } }],
      ["device clock instead of a relay nonce", "start", { ...omit(start, "nonce"), validUntil: now + 60 }],
      ["APNs token of 257 bytes", "start", { ...start, target: { ...target, deviceToken: Buffer.alloc(257, 1).toString("base64url") } }],
      ["topic of 129 bytes", "start", { ...start, target: { ...target, topic: "a".repeat(64) + "." + "b".repeat(64) } }],
      ["identity installation key", "prepare", { installationId: key("order 1 point (0·T8), canonical") }],
      ["order-8 installation key", "start", { ...start, installationId: key("order 8 point (1·T8), canonical") }],
      ["non-canonical installation key", "commit", { ...messages.commit, installationId: key("y = 9 encoded as y + p, sign 0") }],
      ["mixed-order instance key", "intent", { ...messages.intent, instanceHandle: key("app key plus order-8 torsion point") }],
      ["small-order instance key", "revoke", { ...messages.revoke, instanceHandle: key("order 2 point (4·T8), canonical") }],
      ["off-curve instance key", "capability", { ...messages.capability, instanceHandle: key(points.find((point) => point.verdict === "not_on_curve")!.name) }],
      ["proof without a receipt", "proof", omit(messages.proof, "receipt")],
      ["proof carrying the secret", "proof", { ...omit(messages.proof, "receipt"), tokenProof: secret }],
      ["challenge without the installation key", "challenge", omit(messages.challenge, "installationId")],
      ["alert with mutable content", "alert", { ...messages.alert, aps: { ...messages.alert.aps, "mutable-content": 1 } }],
      ["alert without the default sound", "alert", { ...messages.alert, aps: omit(messages.alert.aps, "sound") }],
      ["alert with an instance handle", "alert", { ...messages.alert, instanceHandle }],
      ["alert thread for another installation", "alert", { ...messages.alert, aps: { ...messages.alert.aps, "thread-id": instanceHandle } }],
      ["discovery minimum above maximum", "discovery", { contractVersion: 1, minContractVersion: 2 }],
    ] as const
  ).map(([reason, message, value]) => ({ reason, message, value }));

  return { ed25519, messages: fixtures, rejected };
}
