import type { Db } from "../../db/index.js";
import { CHECKPOINT_TTL, MAX_DATABASES } from "./limits.js";

export const INDEX_LIMITS = { accountFrames: 1_000_000, processFrames: 32_000_000 };
const KEEP_RECENT = 10 * 60_000;

export interface IndexedFrame {
  key: string;
  digest: Buffer;
  rowId: string | null;
  parentId: string | null;
}

type Key = [session: string, selection: string];
interface Head {
  session: string;
  selection: string;
  usedAt: number;
  frames: number;
}

export function databaseFrameIndex(sqlite: Db["$client"], limits = INDEX_LIMITS) {
  const started = Date.now();
  const head = sqlite.prepare<Key, { cursor: string; frames: number }>(
    "SELECT cursor_id AS cursor, frame_count AS frames FROM mobile_database_index_heads WHERE session_id = ? AND selection = ?",
  );
  const frames = sqlite.prepare<Key, IndexedFrame>(
    "SELECT frame_key AS key, digest, row_id AS rowId, parent_id AS parentId FROM mobile_database_index_frames WHERE session_id = ? AND selection = ?",
  );
  const moved = sqlite.prepare<[...Key, number], { parentId: string | null }>(`
    SELECT DISTINCT p.parent_id AS parentId
    FROM mobile_database_index_frames f JOIN pages p ON p.id = f.row_id
    WHERE f.session_id = ? AND f.selection = ? AND p.parent_id IS NOT f.parent_id
    LIMIT ?
  `);
  const upsertHead = sqlite.prepare<[...Key, string, string, string, number, number]>(`
    INSERT INTO mobile_database_index_heads (session_id, selection, cursor_id, account_id, database_id, used_at, frame_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, selection) DO UPDATE SET cursor_id = excluded.cursor_id, used_at = excluded.used_at, frame_count = excluded.frame_count
  `);
  const purge = sqlite.prepare<Key>("DELETE FROM mobile_database_index_frames WHERE session_id = ? AND selection = ?");
  const remove = sqlite.prepare<[...Key, string]>("DELETE FROM mobile_database_index_frames WHERE session_id = ? AND selection = ? AND frame_key = ?");
  const upsert = sqlite.prepare<[...Key, string, Buffer, string | null, string | null]>(`
    INSERT INTO mobile_database_index_frames (session_id, selection, frame_key, digest, row_id, parent_id) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, selection, frame_key) DO UPDATE SET digest = excluded.digest, row_id = excluded.row_id, parent_id = excluded.parent_id
  `);
  const total = sqlite.prepare<[], number>("SELECT coalesce(sum(frame_count), 0) FROM mobile_database_index_heads").pluck();
  const accountTotal = sqlite.prepare<[string], number>("SELECT coalesce(sum(frame_count), 0) FROM mobile_database_index_heads WHERE account_id = ?").pluck();
  const headColumns = `h.session_id AS session, h.selection, max(h.used_at, c.expires_at - ${CHECKPOINT_TTL}) AS usedAt, h.frame_count AS frames`;
  const candidates = `SELECT ${headColumns} FROM mobile_database_index_heads h JOIN mobile_database_checkpoints c ON c.id = h.cursor_id`;
  const cold = sqlite.prepare<[number], Head>(`${candidates} WHERE h.used_at <= ?`);
  const accountCold = sqlite.prepare<[string, number], Head>(
    `${candidates} WHERE h.account_id = ? AND h.used_at <= ?`,
  );
  const removeHead = sqlite.prepare<Key>("DELETE FROM mobile_database_index_heads WHERE session_id = ? AND selection = ?");
  const recent = new Map<string, number>();
  const cacheKey = ([session, selection]: Key) => `${session}/${selection}`;

  function makeRoom(key: Key, account: string, count: number, now: number) {
    const growth = count - (head.get(...key)?.frames ?? 0);
    if (growth <= 0) return true;
    const accountOver = accountTotal.get(account)! + growth - limits.accountFrames;
    const totalOver = total.get()! + growth - limits.processFrames;
    if (accountOver <= 0 && totalOver <= 0) return true;
    // A previous process may have seen a poll immediately before it stopped.
    if (now - started < KEEP_RECENT) return false;
    const cutoff = now - KEEP_RECENT;
    const current = cacheKey(key);
    const victims = new Map<string, Head>();
    function choose(candidates: Head[], needed: number) {
      const oldest = candidates.flatMap((entry) => {
        const id = cacheKey([entry.session, entry.selection]);
        const usedAt = Math.max(recent.get(id) ?? 0, entry.usedAt);
        return id !== current && usedAt <= cutoff && !victims.has(id) ? [{ entry, id, usedAt }] : [];
      }).sort((a, b) => a.usedAt - b.usedAt || (a.id < b.id ? -1 : 1));
      for (const { id, entry } of oldest) {
        if (needed <= 0) break;
        victims.set(id, entry);
        needed -= entry.frames;
      }
      return needed <= 0;
    }
    if (accountOver > 0 && !choose(accountCold.all(account, cutoff), accountOver)) return false;
    const remainder = totalOver - [...victims.values()].reduce((sum, entry) => sum + entry.frames, 0);
    if (remainder > 0 && !choose(cold.all(cutoff), remainder)) return false;
    for (const [id, entry] of victims) {
      removeHead.run(entry.session, entry.selection);
      recent.delete(id);
    }
    return true;
  }

  return {
    head: (key: Key) => head.get(...key)?.cursor,
    frames: (key: Key) => frames.all(...key),
    moved: (key: Key) => moved.all(...key, MAX_DATABASES + 1),
    touch(key: Key, now: number) {
      recent.set(cacheKey(key), now);
    },
    expire(now: number) {
      for (const [id, time] of recent) if (time <= now - CHECKPOINT_TTL) recent.delete(id);
    },
    commit(key: Key, cursor: string, account: string, database: string, now: number, count: number, full: boolean, removed: string[], changed: IndexedFrame[]) {
      if (!makeRoom(key, account, count, now)) return;
      upsertHead.run(...key, cursor, account, database, now, count);
      recent.delete(cacheKey(key));
      if (full) purge.run(...key);
      else for (const id of removed) remove.run(...key, id);
      for (const { key: frame, digest, rowId, parentId } of changed) upsert.run(...key, frame, digest, rowId, parentId);
    },
  };
}
