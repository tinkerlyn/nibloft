import { decodeStateVector } from "yjs";

/**
 * The frames of a Document's live room, as far as a device needs them (`apps/server/src/mobile/documents/README.md`,
 * "Live reads and presence"): Hocuspocus messages over the Yjs sync and awareness protocols. A frame is the room's name
 * (the page ID), the message's type and its payload, in lib0's encoding: unsigned varints, and byte strings with their
 * length before them.
 */

const SYNC = 0;
const AWARENESS = 1;
const AUTH = 2;
const QUERY_AWARENESS = 3;
const SYNC_REPLY = 4;

/** The server takes a state vector of up to 4 KiB; a page with a longer one sends none. */
export const LIVE_VECTOR_LIMIT = 4_096;

/** Another client's presence in a room: its state is what that client sent, unchecked. */
export type AwarenessEntry = { clientId: number; clock: number; state: unknown };
export type LiveFrame =
  | { type: "authenticated" }
  | { type: "denied"; reason: string }
  /** What the server holds: its state vector, sent after its reply to ours. */
  | { type: "vector"; clocks: Map<number, number> }
  /** What the server holds beyond the vector it was sent (`reply`), or a change as it was made. */
  | { type: "update"; update: Uint8Array; reply: boolean }
  | { type: "awareness"; entries: AwarenessEntry[] };

/** The live routes in a server's discovery (`operations.documents`): undefined where a device has none. */
export function liveRoutes(documents: { liveRead?: boolean; livePath?: string; presence?: boolean } | undefined) {
  return documents?.liveRead && documents.livePath ? { path: documents.livePath, presence: documents.presence === true } : undefined;
}

const encoder = new TextEncoder();

/** Hermes has no TextDecoder on every version the app runs on; a malformed text throws, as with `fatal`. */
function text(bytes: Uint8Array): string {
  let escaped = "";
  for (const byte of bytes) escaped += `%${byte.toString(16).padStart(2, "0")}`;
  return decodeURIComponent(escaped);
}

/** Each part is a number, written as a varint, or bytes, written with their length. */
function frame(...parts: (number | Uint8Array | string)[]): Uint8Array {
  const out: number[] = [];
  const varint = (value: number) => {
    // Client IDs need up to 49 bits, so no bitwise operators here.
    for (let rest = value; ; rest = Math.floor(rest / 128)) {
      if (rest < 128) return void out.push(rest);
      out.push((rest % 128) + 128);
    }
  };
  for (const part of parts) {
    if (typeof part === "number") varint(part);
    else {
      const bytes = typeof part === "string" ? encoder.encode(part) : part;
      varint(bytes.length);
      for (const byte of bytes) out.push(byte);
    }
  }
  return Uint8Array.from(out);
}

class Reader {
  private at = 0;

  constructor(private readonly bytes: Uint8Array) {}

  varint(): number {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = this.bytes[this.at++];
      if (byte === undefined || scale > 2 ** 49) throw new Error("Invalid live frame.");
      value += (byte % 128) * scale;
      if (byte < 128) return value;
    }
  }

  raw(): Uint8Array {
    const length = this.varint();
    if (length > this.bytes.length - this.at) throw new Error("Invalid live frame.");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  text() {
    return text(this.raw());
  }
}

/** The first frame: the only place the access token goes. */
export const authFrame = (pageId: string, token: string) => frame(pageId, AUTH, 0, token);
/** Asks for what the server holds beyond `vector`; the room takes one per connection. */
export const syncFrame = (pageId: string, vector: Uint8Array) => frame(pageId, SYNC, 0, vector);
/** This device's presence, `state` being its JSON. */
export const awarenessFrame = (pageId: string, clientId: number, clock: number, state: string) =>
  frame(pageId, AWARENESS, frame(1, clientId, clock, state));
/** Keeps an idle connection open where the server relays no presence. */
export const keepAliveFrame = (pageId: string) => frame(pageId, QUERY_AWARENESS);

/** The awareness client ID the server expects of a connection: 2^32 plus the first six bytes of the digest of its token and nonce. */
export function awarenessId(digest: Uint8Array): number {
  return digest.subarray(0, 6).reduce((id, byte) => id * 256 + byte, 0) + 2 ** 32;
}

/** Reads a frame of the room; undefined for one of another room or of a type a device has no use for. Throws if malformed. */
export function readFrame(pageId: string, bytes: Uint8Array): LiveFrame | undefined {
  const reader = new Reader(bytes);
  if (reader.text() !== pageId) return;
  switch (reader.varint()) {
    case AUTH: {
      const kind = reader.varint();
      if (kind === 1) return { type: "denied", reason: reader.text() };
      return kind === 2 ? { type: "authenticated" } : undefined;
    }
    case SYNC:
    case SYNC_REPLY: {
      const step = reader.varint();
      if (step === 0) return { type: "vector", clocks: decodeStateVector(reader.raw()) };
      return step === 1 || step === 2 ? { type: "update", update: reader.raw(), reply: step === 1 } : undefined;
    }
    case AWARENESS: {
      const update = new Reader(reader.raw());
      const entries: AwarenessEntry[] = [];
      for (let left = update.varint(); left > 0; left--)
        entries.push({ clientId: update.varint(), clock: update.varint(), state: JSON.parse(update.text()) });
      return { type: "awareness", entries };
    }
  }
}
