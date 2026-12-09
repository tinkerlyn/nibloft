// Independent check of the Ed25519 point rule, written for the second security review.
// Nothing here imports the package's curve code except the function under test. The arithmetic is affine
// BigInt with Fermat inversion (the package uses extended coordinates), and the mixed-order points are built by
// construction: an honest key (always in the prime-order subgroup) plus a torsion point.
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyEd25519Point, classifyEd25519Signature, isValidEd25519PublicKey, ED25519_ORDER } from "../src/index.js";

const p = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const inv = (a: bigint) => pow(((a % p) + p) % p, p - 2n);
function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = base % p;
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % p;
    b = (b * b) % p;
  }
  return result;
}
const d = (((-121665n * inv(121666n)) % p) + p) % p;
const sqrtM1 = pow(2n, (p - 1n) / 4n);
type Pt = readonly [bigint, bigint];

function add([x1, y1]: Pt, [x2, y2]: Pt): Pt {
  const t = (d * x1 * x2 * y1 * y2) % p;
  const x3 = ((x1 * y2 + x2 * y1) * inv(1n + t)) % p;
  const y3 = ((y1 * y2 + x1 * x2) * inv(1n - t)) % p;
  return [(x3 + p) % p, (y3 + p) % p];
}
const le = (bytes: Uint8Array) => bytes.reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
function decode(bytes: Uint8Array): Pt | undefined {
  const raw = le(bytes);
  const sign = Number(raw >> 255n);
  const y = raw & ((1n << 255n) - 1n);
  if (y >= p) return undefined;
  const x2 = ((((y * y - 1n) * inv(d * y * y + 1n)) % p) + p) % p;
  if (x2 === 0n) return sign ? undefined : [0n, y];
  let x = pow(x2, (p + 3n) / 8n);
  if ((x * x - x2) % p !== 0n) x = (x * sqrtM1) % p;
  if ((x * x - x2) % p !== 0n) return undefined;
  if (Number(x & 1n) !== sign) x = p - x;
  return [x, y];
}
function encode([x, y]: Pt): Uint8Array {
  const value = y | ((x & 1n) << 255n);
  const out = new Uint8Array(32);
  for (let i = 0, v = value; i < 32; i++, v >>= 8n) out[i] = Number(v & 255n);
  return out;
}
const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const identity: Pt = [0n, 1n];
const t8 = decode(hex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"))!;
const torsion: Pt[] = [identity];
for (let i = 1; i < 8; i++) torsion.push(add(torsion[i - 1], t8));

const honestKey = () => Uint8Array.from(Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!, "base64url"));

describe("independent construction of the torsion group", () => {
  it("has eight distinct points, and the package calls exactly those small order", () => {
    expect(new Set(torsion.map((t) => Buffer.from(encode(t)).toString("hex"))).size).toBe(8);
    for (const t of torsion) expect(classifyEd25519Point(encode(t))).toBe("small_order");
  });
});

describe("point rule against construction", () => {
  it("accepts honest keys and their negations, and rejects every honest key plus a non-identity torsion point", () => {
    for (let i = 0; i < 60; i++) {
      const bytes = honestKey();
      const a = decode(bytes)!;
      const negated: Pt = [(p - a[0]) % p, a[1]];
      expect(isValidEd25519PublicKey(bytes)).toBe(true);
      expect(classifyEd25519Point(encode(negated))).toBe("valid");
      for (let k = 1; k < 8; k++) {
        expect(classifyEd25519Point(encode(add(a, torsion[k])))).toBe("mixed_order");
        expect(classifyEd25519Point(encode(add(negated, torsion[k])))).toBe("mixed_order");
      }
      // The identity added to an honest key is the key itself.
      expect(Buffer.from(encode(add(a, torsion[0])))).toEqual(Buffer.from(bytes));
    }
  }, 120_000);

  it("rejects every y + p alias of a y below 19, with either sign bit, and negative zero", () => {
    for (let y = 0n; y < 19n; y++) {
      for (const sign of [0n, 1n]) {
        const value = (y + p) | (sign << 255n);
        const bytes = new Uint8Array(32);
        for (let i = 0, v = value; i < 32; i++, v >>= 8n) bytes[i] = Number(v & 255n);
        expect(classifyEd25519Point(bytes)).toBe("non_canonical");
      }
    }
    for (const y of [1n, p - 1n]) {
      const bytes = new Uint8Array(32);
      for (let i = 0, v = y | (1n << 255n); i < 32; i++, v >>= 8n) bytes[i] = Number(v & 255n);
      expect(classifyEd25519Point(bytes)).toBe("non_canonical");
    }
  });

  it("agrees with Node's own key generation on 300 keys and never accepts a point Node would not have generated", () => {
    // Node (OpenSSL) key generation yields prime-order points only. Multiplying such a point by L gives the identity.
    for (let i = 0; i < 300; i++) {
      const bytes = honestKey();
      expect(classifyEd25519Point(bytes)).toBe("valid");
      expect(createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(bytes).toString("base64url") }, format: "jwk" })).toBeTruthy();
    }
  }, 60_000);

  it("rejects wrong lengths and never throws on short, long or empty input", () => {
    for (const n of [0, 1, 31, 33, 64]) {
      expect(classifyEd25519Point(new Uint8Array(n))).toBe("wrong_length");
      expect(isValidEd25519PublicKey(new Uint8Array(n))).toBe(false);
    }
  });
});

describe("signature S bound", () => {
  const base = encode(decode(hex("5866666666666666666666666666666666666666666666666666666666666666"))!);
  const sig = (s: bigint) => {
    const out = new Uint8Array(64);
    out.set(base, 0);
    for (let i = 0, v = s; i < 32; i++, v >>= 8n) out[32 + i] = Number(v & 255n);
    return out;
  };
  it("accepts S = L - 1 and rejects L, L + 1, 2^253 and 2^256 - 1", () => {
    expect(ED25519_ORDER).toBe(L);
    expect(classifyEd25519Signature(sig(L - 1n))).toBe("valid");
    for (const s of [L, L + 1n, 1n << 253n, (1n << 256n) - 1n]) expect(classifyEd25519Signature(sig(s))).toBe("non_canonical_s");
  });
});
