/**
 * Fractional order keys (docs/SURFACE_SYNC.md, "Order keys and z-order"): strings of `0-9A-Za-z` compared by character
 * code, so that a sheet or a stroke goes between two others without renumbering them. The keys are those of the
 * well-known `generateKeyBetween` scheme ("fractional-indexing"): an integer part whose first character gives its
 * length (`a0`…`az`, then `b00`…; `Zz`… below `a0`), then a fraction without trailing zeros. Every client makes the
 * same key from the same neighbours, which the iPad app relies on as much as this one.
 */

import type { OrderKey } from "./types";

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SMALLEST_INTEGER = "A" + "0".repeat(26);
export const MAX_KEY_LENGTH = 64;

function integerLength(head: string): number {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - 97 + 2;
  if (head >= "A" && head <= "Z") return 90 - head.charCodeAt(0) + 2;
  throw new RangeError(`Invalid order key head: ${head}`);
}

function integerPart(key: string): string {
  const length = integerLength(key[0] ?? "");
  if (length > key.length) throw new RangeError(`Invalid order key: ${key}`);
  return key.slice(0, length);
}

/** Whether a value is a well-formed key of this scheme (the contract itself accepts any 1–64 characters). */
export function isOrderKey(key: unknown): key is OrderKey {
  if (typeof key !== "string" || key.length < 1 || key.length > MAX_KEY_LENGTH || !/^[0-9A-Za-z]+$/.test(key)) return false;
  try {
    const int = integerPart(key);
    return key !== SMALLEST_INTEGER && !key.slice(int.length).endsWith("0");
  } catch {
    return false;
  }
}

function check(key: string) {
  if (!isOrderKey(key)) throw new RangeError(`Invalid order key: ${key}`);
}

/** A fraction strictly between two fractions (`b` null: no upper end). Neither ends with a zero. */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    // The common prefix stays; the midpoint is made in the first differing place.
    let n = 0;
    while ((a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const low = a ? DIGITS.indexOf(a[0]!) : 0;
  const high = b !== null ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)]!;
  // Neighbouring digits: take the shorter b if it is longer than one digit, otherwise go one place deeper.
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[low]! + midpoint(a.slice(1), null);
}

function increment(int: string): string | null {
  const head = int[0]!;
  const digits = int.slice(1).split("");
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]!) + 1;
    if (d === DIGITS.length) digits[i] = "0";
    else {
      digits[i] = DIGITS[d]!;
      carry = false;
    }
  }
  if (!carry) return head + digits.join("");
  if (head === "Z") return "a0";
  if (head === "z") return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > "a") digits.push("0");
  else digits.pop();
  return next + digits.join("");
}

function decrement(int: string): string | null {
  const head = int[0]!;
  const digits = int.slice(1).split("");
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]!) - 1;
    if (d === -1) digits[i] = DIGITS[DIGITS.length - 1]!;
    else {
      digits[i] = DIGITS[d]!;
      borrow = false;
    }
  }
  if (!borrow) return head + digits.join("");
  if (head === "a") return "Z" + DIGITS[DIGITS.length - 1];
  if (head === "A") return null;
  const previous = String.fromCharCode(head.charCodeAt(0) - 1);
  if (previous < "Z") digits.push(DIGITS[DIGITS.length - 1]!);
  else digits.pop();
  return previous + digits.join("");
}

/** A key strictly between `a` and `b` (null: open end), the same on every client. */
export function keyBetween(a: OrderKey | null, b: OrderKey | null): OrderKey {
  if (a !== null) check(a);
  if (b !== null) check(b);
  if (a !== null && b !== null && a >= b) throw new RangeError(`Order keys out of order: ${a} >= ${b}`);
  if (a === null) {
    if (b === null) return "a0";
    const int = integerPart(b);
    const fraction = b.slice(int.length);
    if (int === SMALLEST_INTEGER) return int + midpoint("", fraction);
    if (int < b) return int;
    const lower = decrement(int);
    if (lower === null) throw new RangeError("No order key below the smallest");
    return lower;
  }
  if (b === null) {
    const int = integerPart(a);
    const higher = increment(int);
    return higher === null ? int + midpoint(a.slice(int.length), null) : higher;
  }
  const intA = integerPart(a);
  const intB = integerPart(b);
  if (intA === intB) return intA + midpoint(a.slice(intA.length), b.slice(intB.length));
  const higher = increment(intA);
  if (higher === null) throw new RangeError("Order key overflow");
  return higher < b ? higher : intA + midpoint(a.slice(intA.length), null);
}

/** `count` keys in order strictly between `a` and `b`, spread so that later inserts stay short. */
export function keysBetween(a: OrderKey | null, b: OrderKey | null, count: number): OrderKey[] {
  if (count <= 0) return [];
  if (count === 1) return [keyBetween(a, b)];
  if (b === null) {
    const keys: OrderKey[] = [];
    let previous = a;
    for (let i = 0; i < count; i++) keys.push((previous = keyBetween(previous, null)));
    return keys;
  }
  if (a === null) {
    const keys: OrderKey[] = [];
    let next = b;
    for (let i = 0; i < count; i++) keys.push((next = keyBetween(null, next)));
    return keys.reverse();
  }
  const middle = Math.floor(count / 2);
  const pivot = keyBetween(a, b);
  return [...keysBetween(a, pivot, middle), pivot, ...keysBetween(pivot, b, count - middle - 1)];
}

/** Sort order of items and sheets: order key by character code, then id (docs/SURFACE_SYNC.md). */
export function compareByOrder(a: { order: OrderKey; id: string }, b: { order: OrderKey; id: string }): number {
  if (a.order !== b.order) return a.order < b.order ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A key above `key` (null: the first key), for a new stroke on top or a sheet at the end. A key another client made
 * outside this scheme still gets one above it: a longer string with the same start sorts after it.
 */
export function keyAfter(key: OrderKey | null): OrderKey {
  try {
    return keyBetween(key, null);
  } catch {
    if (key !== null && key.length < MAX_KEY_LENGTH) return `${key}V`;
    throw new RangeError("No order key above this one");
  }
}

/** A key between two neighbours, falling back to just above `a` when they can't be split (equal or foreign keys). */
export function keyBetweenLoose(a: OrderKey | null, b: OrderKey | null): OrderKey {
  try {
    return keyBetween(a, b);
  } catch {
    return keyAfter(a);
  }
}
