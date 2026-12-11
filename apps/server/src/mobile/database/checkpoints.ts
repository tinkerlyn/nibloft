import type { Db } from "../../db/index.js";
import { CHECKPOINT_TTL } from "./limits.js";

const DAY = 24 * 60 * 60_000;

export function databaseCheckpoints(sqlite: Db["$client"]) {
  const expire = sqlite.prepare<[number]>("DELETE FROM mobile_database_checkpoints WHERE expires_at <= ?");
  const read = sqlite
    .prepare<[string, string, number], string>("SELECT payload FROM mobile_database_checkpoints WHERE id = ? AND session_id = ? AND expires_at > ?")
    .pluck();
  const insert = sqlite.prepare<[string, string, number, string]>(
    "INSERT INTO mobile_database_checkpoints (id, session_id, expires_at, payload) VALUES (?, ?, ?, ?)",
  );
  const trimDevice = sqlite.prepare<[string]>(`
    DELETE FROM mobile_database_checkpoints WHERE id IN (
      SELECT c.id FROM mobile_database_checkpoints c
      WHERE c.session_id = ? AND NOT EXISTS (SELECT 1 FROM mobile_database_index_heads h WHERE h.cursor_id = c.id)
      ORDER BY c.expires_at DESC, c.rowid DESC LIMIT -1 OFFSET 256
    )
  `);
  const update = sqlite.prepare<[string, string, string]>("UPDATE mobile_database_checkpoints SET payload = ? WHERE id = ? AND session_id = ?");
  const renew = sqlite.prepare<[number, string, string, number, number]>(`
    UPDATE mobile_database_checkpoints SET expires_at = ?
    WHERE id = ? AND session_id = ? AND expires_at > ? AND expires_at <= ?
  `);
  return {
    expire: (now: number) => expire.run(now),
    read: (id: string, sessionId: string, now: number) => read.get(id, sessionId, now),
    renew: (id: string, sessionId: string, now: number) => renew.run(now + CHECKPOINT_TTL, id, sessionId, now, now + CHECKPOINT_TTL - DAY),
    update: (id: string, sessionId: string, payload: string) => update.run(payload, id, sessionId),
    save: (id: string, sessionId: string, now: number, payload: string) => insert.run(id, sessionId, now + CHECKPOINT_TTL, payload),
    trim: (sessionId: string) => trimDevice.run(sessionId),
  };
}
