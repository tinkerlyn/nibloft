import type { Db } from "../../db/index.js";
import { catalogClockQuery, type CatalogClock } from "./generation.js";

export const CATALOG_DIGEST_INTERVAL_MS = 2_000;

const connections = new WeakMap<Db["$client"], ReturnType<typeof trackWrites>>();

function trackWrites(db: Db) {
  const clock = db.$client.prepare<[], CatalogClock>(catalogClockQuery);
  const writes = new Map<string, { incarnation: string; seq: string; expiresAt: number }>();

  function record<T>(userId: string, commit: () => T): T {
    // Both reads surround a synchronous transaction on this connection. A replay
    // or rolled-back command does not move the catalog journal.
    const before = clock.get()!;
    const result = commit();
    const after = clock.get()!;
    if (after.seq !== before.seq) {
      writes.set(userId, { incarnation: after.incarnation, seq: after.seq, expiresAt: Date.now() + 2 * CATALOG_DIGEST_INTERVAL_MS });
    }
    return result;
  }

  function pending(userId: string, incarnation: string, through: string, now: number) {
    const write = writes.get(userId);
    return write && write.expiresAt > now && write.incarnation === incarnation && BigInt(write.seq) > BigInt(through) ? write.seq : undefined;
  }

  function expire(now: number) {
    for (const [userId, write] of writes) if (write.expiresAt <= now) writes.delete(userId);
  }

  return { record, pending, expire };
}

export function catalogCommandWrites(db: Db) {
  let state = connections.get(db.$client);
  if (!state) {
    state = trackWrites(db);
    connections.set(db.$client, state);
  }
  return state;
}
