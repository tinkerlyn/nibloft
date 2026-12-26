/**
 * Fractional order keys (docs/SURFACE_SYNC.md, "Order keys and z-order"): strings of `0-9A-Za-z` compared by character
 * code, so that a sheet or a stroke goes between two others without renumbering them. The generator and the sort order
 * are those of `@nibloft/surface`, so that every client makes the same key from the same neighbours; here is what the
 * browser adds to them.
 */

import { compareByOrder, keyBetween } from "@nibloft/surface";
import type { OrderKey } from "./types";

export { compareByOrder, keyBetween };
export const MAX_KEY_LENGTH = 64;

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
