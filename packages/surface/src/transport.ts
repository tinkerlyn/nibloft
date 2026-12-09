import { STROKE_LIMITS } from "./model.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new Map(Array.from(ALPHABET, (digit, index) => [digit, index]));

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length > STROKE_LIMITS.bytes) throw new RangeError("Base64 input exceeds the stroke byte limit");
  let value = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    value += ALPHABET[first >> 2] + ALPHABET[((first & 3) << 4) | (second >> 4)];
    value += index + 1 < bytes.length ? ALPHABET[((second & 15) << 2) | (third >> 6)] : "=";
    value += index + 2 < bytes.length ? ALPHABET[third & 63] : "=";
  }
  return value;
}

export function base64ToBytes(value: string): Uint8Array | null {
  if (typeof value !== "string" || value.length % 4 !== 0 || value.length > Math.ceil(STROKE_LIMITS.bytes / 3) * 4) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  for (let index = 0, output = 0; index < value.length; index += 4) {
    const first = DIGITS.get(value[index]);
    const second = DIGITS.get(value[index + 1]);
    if (first === undefined || second === undefined) return null;
    bytes[output++] = (first << 2) | (second >> 4);
    if (output === bytes.length) {
      if ((second & 15) !== 0 || value[index + 2] !== "=" || value[index + 3] !== "=") return null;
      break;
    }
    const third = DIGITS.get(value[index + 2]);
    if (third === undefined) return null;
    bytes[output++] = ((second & 15) << 4) | (third >> 2);
    if (output === bytes.length) {
      if ((third & 3) !== 0 || value[index + 3] !== "=") return null;
      break;
    }
    const fourth = DIGITS.get(value[index + 3]);
    if (fourth === undefined) return null;
    bytes[output++] = ((third & 3) << 6) | fourth;
  }
  return bytes;
}

export function strictBase64Size(value: string): number | null {
  if (value.length % 4 !== 0) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const end = value.length - padding;
  for (let i = 0; i < end; i++) {
    if (!DIGITS.has(value[i])) return null;
  }
  if (padding && (DIGITS.get(value[end - 1])! & (padding === 2 ? 15 : 3)) !== 0) return null;
  return (value.length / 4) * 3 - padding;
}
