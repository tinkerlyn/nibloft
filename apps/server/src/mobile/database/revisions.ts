import type { Db } from "../../db/index.js";
import { catalogClockQuery, type CatalogClock } from "../changes/generation.js";

export function databaseRevisions(sqlite: Db["$client"]) {
  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  const position = sqlite.prepare<[], { seq: string; people: string; plugins: string }>(
    "SELECT CAST(seq AS TEXT) AS seq, CAST(people_seq AS TEXT) AS people, CAST(plugins_seq AS TEXT) AS plugins FROM mobile_database_clock WHERE id = 1",
  );
  const version = sqlite.prepare<[string], string>("SELECT CAST(seq AS TEXT) FROM mobile_database_revisions WHERE database_id = ?").pluck();
  const count = sqlite
    .prepare<[string], string>(
      `
    INSERT INTO mobile_database_copies(user_id, seq) VALUES (?, 1)
    ON CONFLICT(user_id) DO UPDATE SET seq = seq + 1 RETURNING CAST(seq AS TEXT)
  `,
    )
    .pluck();
  return {
    clock: () => clock.get()!,
    position: () => position.get()!,
    version: (id: string) => version.get(id) ?? "0",
    /** The number of what one of this person's devices is sent now: higher than all before. */
    nextCopy: (userId: string) => count.get(userId)!,
  };
}

export interface DatabaseEvent {
  databaseId: string;
  rowId: string | null;
  orderChanged: number;
  inputBytesDelta: number;
}

const MAX_EVENTS = 4_096;
export const MAX_DELTA_ROWS = 2_000;

export function databaseDeltaJournal(sqlite: Db["$client"]) {
  const high = sqlite
    .prepare<[], string>(
      `
    SELECT coalesce((SELECT CAST(seq AS TEXT) FROM sqlite_sequence WHERE name = 'mobile_database_delta_events'), '0')
  `,
    )
    .pluck();
  const floor = sqlite.prepare<[], string>("SELECT CAST(coalesce(min(seq) - 1, 0) AS TEXT) FROM mobile_database_delta_events").pluck();
  const events = sqlite.prepare<[string, string, number], DatabaseEvent>(`
    SELECT database_id AS databaseId, row_id AS rowId, order_changed AS orderChanged, input_bytes_delta AS inputBytesDelta
    FROM json_each(?) j CROSS JOIN mobile_database_delta_events e
    WHERE e.database_id = j.value AND e.seq > ?
    LIMIT ?
  `);
  const readers = sqlite.prepare<[string, string, string, string, number], { target: string; expected: number; member: string | null; reader: string | null }>(`
    SELECT t.value AS target, coalesce(c.members, 0) AS expected, l.row_id AS member,
           CASE WHEN p.id IS NOT NULL THEN l.row_id END AS reader
    FROM json_each(?) t
    LEFT JOIN mobile_database_delta_link_counts c ON c.database_id = ? AND c.target_id = t.value
    LEFT JOIN mobile_database_delta_links l ON l.database_id = ? AND l.target_id = t.value
    LEFT JOIN database_properties p ON p.id = l.property_id
      AND p.database_id = l.database_id AND p.type = 'relation' AND p.config ->> 'databaseId' = ?
    LIMIT ?
  `);
  const forward = sqlite.prepare<[string, string, string, number], { source: string; databaseId: string; target: string }>(`
    SELECT l.row_id AS source, target.parent_id AS databaseId, l.target_id AS target
    FROM json_each(?) j CROSS JOIN mobile_database_delta_links l
    JOIN database_properties p ON p.id = l.property_id
    JOIN pages target ON target.id = l.target_id
    WHERE l.row_id = j.value AND l.database_id = ? AND p.database_id = l.database_id AND p.type = 'relation'
      AND target.parent_id = p.config ->> 'databaseId' AND target.parent_id IN (SELECT value FROM json_each(?))
      AND target.kind = 'row' AND target.deleted_at IS NULL AND target.template = 0
    LIMIT ?
  `);
  return {
    high: () => high.get()!,
    since(after: string | undefined, databases: string[]) {
      if (after === undefined || BigInt(after) < BigInt(floor.get()!) || BigInt(after) > BigInt(high.get()!)) return;
      const changes = events.all(JSON.stringify(databases), after, MAX_EVENTS + 1);
      if (changes.length <= MAX_EVENTS) return changes;
    },
    forward(source: string, ids: string[], databases: string[]) {
      const links = forward.all(JSON.stringify(ids), source, JSON.stringify(databases), MAX_EVENTS + 1);
      if (links.length <= MAX_EVENTS) return links;
    },
    addReaders(source: string, database: string, targetIds: string[], affected: Set<string>) {
      const remaining = new Map<string, number>();
      let count = 0;
      for (const { target, expected, member, reader } of readers.iterate(JSON.stringify(targetIds), source, source, database, MAX_EVENTS + 1)) {
        if (++count > MAX_EVENTS) return false;
        remaining.set(target, (remaining.get(target) ?? expected) - (member === null ? 0 : 1));
        if (reader !== null) affected.add(reader);
        if (affected.size > MAX_DELTA_ROWS) return false;
      }
      return [...remaining.values()].every((count) => count === 0);
    },
  };
}
