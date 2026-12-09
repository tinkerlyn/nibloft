// The strict Ed25519 point and signature rules of the push contract (README "Key and signature rules").
// Pure code over BigInt, so the relay (Node), the server (Node) and the app (Hermes) reach the same verdict
// before any platform verifier sees the bytes. The rules use public data only, so variable time is fine.

const P = 2n ** 255n - 19n;
/** The prime order of the base point. */
export const ED25519_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;

function mod(value: bigint): bigint {
  const result = value % P;
  return result < 0n ? result + P : result;
}

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = mod(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = mod(result * square);
    square = mod(square * square);
  }
  return result;
}

const D = mod(-121665n * power(121666n, P - 2n));
const D2 = mod(2n * D);
const SQRT_M1 = power(2n, (P - 1n) / 4n);

type Point = { x: bigint; y: bigint; z: bigint; t: bigint };
const IDENTITY: Point = { x: 0n, y: 1n, z: 1n, t: 0n };

// RFC 8032 section 5.1.4 addition. It is complete on this curve, so it also doubles and handles torsion points.
function add(a: Point, b: Point): Point {
  const A = mod((a.y - a.x) * (b.y - b.x));
  const B = mod((a.y + a.x) * (b.y + b.x));
  const C = mod(a.t * D2 * b.t);
  const Dz = mod(a.z * 2n * b.z);
  const E = B - A;
  const F = Dz - C;
  const G = Dz + C;
  const H = B + A;
  return { x: mod(E * F), y: mod(G * H), z: mod(F * G), t: mod(E * H) };
}

function multiply(point: Point, scalar: bigint): Point {
  let result = IDENTITY;
  for (let bit = BigInt(scalar.toString(2).length - 1); bit >= 0n; bit--) {
    result = add(result, result);
    if ((scalar >> bit) & 1n) result = add(result, point);
  }
  return result;
}

function isIdentity(point: Point): boolean {
  return point.x === 0n && point.y === point.z;
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

/** RFC 8032 section 5.1.3 decoding, with non-canonical encodings rejected. */
function decodePoint(bytes: Uint8Array): Point | undefined {
  if (bytes.length !== 32) return undefined;
  const sign = bytes[31] >> 7;
  const y = littleEndian(bytes) & (2n ** 255n - 1n);
  if (y >= P) return undefined; // y encoded as y + p
  const u = mod(y * y - 1n);
  const v = mod(D * y * y + 1n);
  let x = mod(u * power(v, 3n) * power(u * power(v, 7n), (P - 5n) / 8n));
  const check = mod(v * x * x);
  if (check === mod(-u)) x = mod(x * SQRT_M1);
  else if (check !== u) return undefined; // not on the curve
  if (x === 0n && sign === 1) return undefined; // negative zero
  if (Number(x & 1n) !== sign) x = P - x;
  return { x, y, z: 1n, t: mod(x * y) };
}

export type PointVerdict = "valid" | "wrong_length" | "non_canonical" | "not_on_curve" | "small_order" | "mixed_order";

/**
 * Classify a 32-byte encoding under the contract's point rule. A point is valid only when its encoding is
 * canonical, it lies on the curve, and it is a non-identity element of the prime-order subgroup.
 */
export function classifyEd25519Point(bytes: Uint8Array): PointVerdict {
  if (bytes.length !== 32) return "wrong_length";
  const y = littleEndian(bytes) & (2n ** 255n - 1n);
  if (y >= P) return "non_canonical";
  const point = decodePoint(bytes);
  if (!point) {
    // Negative zero: y = 1 or y = p - 1 with the sign bit set. Every other failure is off the curve.
    return (y === 1n || y === P - 1n) && bytes[31] >> 7 === 1 ? "non_canonical" : "not_on_curve";
  }
  if (isIdentity(multiply(point, 8n))) return "small_order";
  if (!isIdentity(multiply(point, ED25519_ORDER))) return "mixed_order";
  return "valid";
}

const validKeys = new Map<string, boolean>();
const KEY_CACHE_LIMIT = 1_024;

/** The public-key rule, applied wherever an instance or installation key enters. Results are cached by encoding. */
export function isValidEd25519PublicKey(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const cacheKey = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const cached = validKeys.get(cacheKey);
  if (cached !== undefined) return cached;
  const valid = classifyEd25519Point(bytes) === "valid";
  if (validKeys.size >= KEY_CACHE_LIMIT) validKeys.delete(validKeys.keys().next().value!);
  validKeys.set(cacheKey, valid);
  return valid;
}

export type SignatureVerdict = "valid" | "wrong_length" | "non_canonical_s" | `r_${Exclude<PointVerdict, "valid" | "wrong_length">}`;

/** The signature rule before the RFC 8032 equation: 64 bytes, S below the group order, R a valid point. */
export function classifyEd25519Signature(signature: Uint8Array): SignatureVerdict {
  if (signature.length !== 64) return "wrong_length";
  if (littleEndian(signature.subarray(32)) >= ED25519_ORDER) return "non_canonical_s";
  const r = classifyEd25519Point(signature.subarray(0, 32));
  return r === "valid" ? "valid" : (`r_${r}` as SignatureVerdict);
}
