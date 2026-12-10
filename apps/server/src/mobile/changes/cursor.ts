import { createHmac, timingSafeEqual } from "node:crypto";
import type { MobileCatalogChanges } from "@nibloft/shared";
import type { MobilePrincipal } from "../sessions/store.js";

type Cursor = MobileCatalogChanges["cursor"];
type Position = { seq: string; frameCount: number } | { batchId: string; after: number };

const committed = /^c\.(0|[1-9]\d{0,18})\.([1-9]\d{0,15})$/;
const pending = /^p\.([A-Za-z0-9_-]{22})\.([1-9]\d{0,4})$/;

export function catalogCursors(secret: string) {
  function sign(principal: MobilePrincipal, generation: string, value: string) {
    return createHmac("sha256", secret)
      .update(JSON.stringify(["nibloft:changes:v2", "catalog", principal.user.id, principal.sessionId, generation, value]))
      .digest("base64url");
  }

  return {
    issue(principal: MobilePrincipal, generation: string, position: Position): Cursor {
      const value = "seq" in position ? `c.${position.seq}.${position.frameCount}` : `p.${position.batchId}.${position.after}`;
      return { stream: "catalog", generation, position: `${value}.${sign(principal, generation, value)}` };
    },
    read(principal: MobilePrincipal, cursor: Cursor): Position | null {
      const split = cursor.position.lastIndexOf(".");
      const value = cursor.position.slice(0, split);
      const mac = cursor.position.slice(split + 1);
      const expected = sign(principal, cursor.generation, value);
      if (!/^[A-Za-z0-9_-]{43}$/.test(mac) || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
      const checkpoint = committed.exec(value);
      if (checkpoint) return { seq: checkpoint[1]!, frameCount: Number(checkpoint[2]) };
      const batch = pending.exec(value);
      return batch ? { batchId: batch[1]!, after: Number(batch[2]) } : null;
    },
  };
}
