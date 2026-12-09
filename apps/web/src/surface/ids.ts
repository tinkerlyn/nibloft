/**
 * Ids made on this device for sheets, items and operations: lowercase UUIDv7 (docs/SURFACE_SYNC.md, "Identifiers").
 * Time-ordered, so that a writing session's rows sit together in the server's index; the 12 bits after the time count
 * up within one millisecond, so that ids made in a burst (the pieces of a partial erase) also sort in the order made.
 */

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

let lastMs = -1;
let counter = 0;

function random(bytes: Uint8Array) {
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
}

export function uuidv7(now = Date.now()): string {
  const bytes = new Uint8Array(16);
  random(bytes);
  if (now > lastMs) {
    lastMs = now;
    // Start the counter low in its range, so that it rarely overflows within one millisecond.
    counter = ((bytes[6]! & 0x07) << 8) | bytes[7]!;
  } else {
    // The same millisecond (or a clock that went back): keep the order by counting, borrowing the next millisecond
    // when the 12 bits run out.
    counter++;
    if (counter > 0xfff) {
      lastMs++;
      counter = 0;
    }
  }
  const ms = lastMs;
  // 48 bits of milliseconds, big-endian. Division keeps the upper bits exact beyond 32 bits.
  const high = Math.floor(ms / 0x1000000);
  const low = ms % 0x1000000;
  bytes[0] = (high >>> 16) & 0xff;
  bytes[1] = (high >>> 8) & 0xff;
  bytes[2] = high & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;
  bytes[6] = 0x70 | (counter >>> 8);
  bytes[7] = counter & 0xff;
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  let s = "";
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) s += "-";
    s += HEX[bytes[i]!];
  }
  return s;
}

const CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether a value is an id in the contract's canonical form (uppercase is refused, not normalised). */
export const isCanonicalId = (value: unknown): value is string => typeof value === "string" && CANONICAL.test(value);
