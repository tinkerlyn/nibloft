import type { MobileCatalogClock } from "@nibloft/shared";
import type { Db } from "../../db/index.js";

const writeInterval = 256n;
const cacheCapacity = 4096;

interface ProbePosition extends MobileCatalogClock {
  through: string;
  persistedThrough: string;
}

/** The client-visible watermark stays fixed while this session scans unrelated events. */
export function catalogProbeCheckpoints(sqlite: Db["$client"], projection = 0) {
  const cache = new Map<string, ProbePosition>();
  // Keep the original table for legacy checkpoints. A legacy scan can skip
  // events an opted-in replica still needs at the same sequence.
  const table = projection ? "mobile_catalog_projection_checkpoints" : "mobile_catalog_probe_checkpoints";
  const load = sqlite.prepare<{ sessionId: string; projection: number }, ProbePosition>(`
    SELECT incarnation, CAST(base_seq AS TEXT) AS seq, CAST(scanned_seq AS TEXT) AS through,
      CAST(scanned_seq AS TEXT) AS persistedThrough
    FROM ${table} WHERE session_id = @sessionId ${projection ? "AND projection = @projection" : ""}
  `);
  const save = sqlite.prepare(`
    INSERT INTO ${table}(session_id, incarnation, base_seq, scanned_seq${projection ? ", projection" : ""})
    VALUES (@sessionId, @incarnation, @seq, @through${projection ? ", @projection" : ""})
    ON CONFLICT(session_id${projection ? ", projection" : ""}) DO UPDATE SET incarnation = excluded.incarnation,
      base_seq = excluded.base_seq, scanned_seq = excluded.scanned_seq
    WHERE incarnation <> excluded.incarnation OR base_seq < excluded.base_seq
      OR (base_seq = excluded.base_seq AND excluded.scanned_seq - scanned_seq >= 256)
  `);
  const canCrossPrunedVisits = sqlite
    .prepare<{ userId: string; floor: string; through: string }, number>(
      `
      SELECT through_seq >= CAST(@floor AS INTEGER)
        AND unsafe_seq <= CAST(@through AS INTEGER)
        AND coalesce((SELECT seq FROM mobile_catalog_pruned_visits WHERE user_id = @userId), 0) <= CAST(@through AS INTEGER)
      FROM mobile_catalog_prune_state WHERE id = 1
    `,
    )
    .pluck();

  function remember(sessionId: string, value: ProbePosition) {
    cache.delete(sessionId);
    if (cache.size >= cacheCapacity) cache.delete(cache.keys().next().value!);
    cache.set(sessionId, value);
  }

  return {
    through(sessionId: string, userId: string, base: MobileCatalogClock, current: string, floor: string) {
      function matches(position: ProbePosition | undefined): position is ProbePosition {
        return position?.incarnation === base.incarnation && position.seq === base.seq && BigInt(position.through) <= BigInt(current);
      }
      const cached = cache.get(sessionId);
      let row = matches(cached) ? cached : undefined;
      if (!row || BigInt(row.through) < BigInt(floor)) {
        const saved = load.get({ sessionId, projection });
        if (matches(saved) && (!row || BigInt(saved.through) > BigInt(row.through))) row = saved;
      }
      if (!row) return base.seq;
      remember(sessionId, row);
      if (BigInt(row.through) < BigInt(floor) && canCrossPrunedVisits.get({ userId, floor, through: row.through }) === 1) return floor;
      return row.through;
    },
    advance(sessionId: string, base: MobileCatalogClock, from: string, through: string) {
      if (from === through) return;
      const cached = cache.get(sessionId);
      if (cached?.incarnation === base.incarnation && BigInt(cached.seq) > BigInt(base.seq)) return;
      const previous = cached?.incarnation === base.incarnation && cached.seq === base.seq ? cached.persistedThrough : base.seq;
      const next = { incarnation: base.incarnation, seq: base.seq, through, persistedThrough: previous };
      if (BigInt(through) - BigInt(previous) >= writeInterval) {
        const updated = save.run({ ...next, sessionId, projection });
        const persisted = updated.changes ? next : load.get({ sessionId, projection });
        if (persisted?.incarnation === base.incarnation && persisted.seq === base.seq) next.persistedThrough = persisted.through;
      }
      remember(sessionId, next);
    },
  };
}
