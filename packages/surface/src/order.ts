import type { OrderKey, SurfaceId } from "./protocol.ts";
import { isOrderKey } from "./protocol-validation.ts";

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MIN_INTEGER = "A" + "0".repeat(26);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function compareByOrder(a: { order: OrderKey; id: SurfaceId }, b: { order: OrderKey; id: SurfaceId }): number {
  return compare(a.order, b.order) || compare(a.id, b.id);
}

function integerPart(key: string) {
  const head = key.charCodeAt(0);
  const length = head >= 97 && head <= 122 ? head - 95 : head >= 65 && head <= 90 ? 92 - head : 0;
  if (!isOrderKey(key) || !length || key.length < length || (key.length > length && key.endsWith("0")) || key === MIN_INTEGER) {
    throw new RangeError("Key is outside the fractional order generator domain.");
  }
  return key.slice(0, length);
}

function stepInteger(integer: string, direction: 1 | -1): string | null {
  const digits = integer.slice(1).split("");
  for (let index = digits.length - 1; index >= 0; index--) {
    const next = DIGITS.indexOf(digits[index]) + direction;
    if (next >= 0 && next < DIGITS.length) {
      digits[index] = DIGITS[next];
      return integer[0] + digits.join("");
    }
    digits[index] = direction === 1 ? "0" : "z";
  }
  const head = integer[0];
  if (direction === 1 && head === "Z") return "a0";
  if (direction === -1 && head === "a") return "Zz";
  if ((direction === 1 && head === "z") || (direction === -1 && head === "A")) return null;
  const nextHead = String.fromCharCode(head.charCodeAt(0) + direction);
  const growing = head >= "a" ? direction === 1 : direction === -1;
  return nextHead + (growing ? digits.join("") + digits[0] : digits.slice(1).join(""));
}

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let common = 0;
    while ((a[common] ?? "0") === b[common]) common++;
    if (common) return b.slice(0, common) + midpoint(a.slice(common), b.slice(common));
  }
  const lower = a ? DIGITS.indexOf(a[0]) : 0;
  const upper = b === null ? DIGITS.length : DIGITS.indexOf(b[0]);
  if (upper - lower > 1) return DIGITS[Math.round((lower + upper) / 2)];
  if (b && b.length > 1) return b[0];
  return DIGITS[lower] + midpoint(a.slice(1), null);
}

export function keyBetween(a: OrderKey | null, b: OrderKey | null): OrderKey {
  const lower = a === null ? null : integerPart(a);
  const upper = b === null ? null : integerPart(b);
  if (a !== null && b !== null && a >= b) throw new RangeError("Order bounds must increase.");

  let key: string | null;
  if (lower === null) {
    if (upper === null) key = "a0";
    else if (upper === MIN_INTEGER) key = upper + midpoint("", b!.slice(upper.length));
    else key = upper < b! ? upper : stepInteger(upper, -1);
  } else if (upper === lower) {
    key = lower + midpoint(a!.slice(lower.length), b!.slice(upper.length));
  } else {
    const next = stepInteger(lower, 1);
    key = next !== null && (b === null || next < b) ? next : lower + midpoint(a!.slice(lower.length), null);
  }
  if (key === null || !isOrderKey(key)) throw new RangeError("There is no generated key within the order bounds.");
  return key;
}
