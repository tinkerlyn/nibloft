import { getRandomValues } from "expo-crypto";

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A lowercase canonical UUIDv7 (RFC 9562): sortable by creation time, as SURFACE_SYNC.md and the annotation API recommend. */
export function newUuid(now = Date.now(), random: (bytes: Uint8Array) => Uint8Array = getRandomValues): string {
  const bytes = random(new Uint8Array(16));
  let time = now;
  for (let index = 5; index >= 0; index--) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const text = hex(bytes);
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}
