import { createHmac, timingSafeEqual } from "node:crypto";
import type { MobileCatalogChanges } from "@nibloft/shared";
import type { MobilePrincipal } from "../sessions/store.js";

type Cursor = MobileCatalogChanges["cursor"];
type Position = { seq: string; frameCount: number; metadataRevision?: string } | { batchId: string; after: number };

const committed = /^c\.(0|[1-9]\d{0,18})\.([1-9]\d{0,15})$/;
const library = /^m\.(0|[1-9]\d{0,18})\.([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/;
const pending = /^p\.([A-Za-z0-9_-]{22})\.([1-9]\d{0,4})$/;

export function streamPositions<S extends string>(stream: S, secret: string) {
  function sign(principal: MobilePrincipal, generation: string, value: string) {
    return createHmac("sha256", secret)
      .update(JSON.stringify(["nibloft:changes:v2", stream, principal.user.id, principal.sessionId, generation, value]))
      .digest("base64url");
  }

  type Envelope = { stream: S; generation: string; position: string };
  return {
    issue(principal: MobilePrincipal, generation: string, value: string): Envelope {
      return { stream, generation, position: `${value}.${sign(principal, generation, value)}` };
    },
    read(principal: MobilePrincipal, cursor: Envelope): string | null {
      if (cursor.stream !== stream) return null;
      const split = cursor.position.lastIndexOf(".");
      const value = cursor.position.slice(0, split);
      const mac = cursor.position.slice(split + 1);
      const expected = sign(principal, cursor.generation, value);
      return /^[A-Za-z0-9_-]{43}$/.test(mac) && timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ? value : null;
    },
  };
}

export function catalogCursors(secret: string) {
  const positions = streamPositions("catalog", secret);
  return {
    issue(principal: MobilePrincipal, generation: string, position: Position): Cursor {
      if ("batchId" in position) return positions.issue(principal, generation, `p.${position.batchId}.${position.after}`);
      const { seq, frameCount, metadataRevision } = position;
      const value = metadataRevision ? `m.${seq}.${frameCount}.${metadataRevision}` : `c.${seq}.${frameCount}`;
      return positions.issue(principal, generation, value);
    },
    read(principal: MobilePrincipal, cursor: Cursor): Position | null {
      const value = positions.read(principal, cursor);
      if (value === null) return null;
      const checkpoint = committed.exec(value);
      if (checkpoint) return { seq: checkpoint[1]!, frameCount: Number(checkpoint[2]) };
      const metadata = library.exec(value);
      if (metadata) return { seq: metadata[1]!, frameCount: Number(metadata[2]), metadataRevision: metadata[3]! };
      const batch = pending.exec(value);
      return batch ? { batchId: batch[1]!, after: Number(batch[2]) } : null;
    },
  };
}
