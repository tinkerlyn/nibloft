import type { Db } from "../../db/index.js";
import type { FrameDetails } from "./projection.js";
import { CHECKPOINT_TTL, MAX_DATABASES } from "./limits.js";

export const INDEX_LIMITS = { accountFrames: 1_000_000, processFrames: 32_000_000 };
const KEEP_RECENT = 10 * 60_000;

export interface IndexedFrame {
  key: string;
  digest: Buffer;
  rowId: string | null;
  parentId: string | null;
  delta: string | null;
  after: string | null;
}

export interface DeltaHead {
  journal: string;
  inputBytes: number;
  relationValues: number;
  /** With `conditionPeople`, missing in what was saved before people were counted: the next build is a full one. */
  personRefs?: number;
  conditionPeople?: string[];
  wireBytes: number;
  sourceCount: number;
  parentBytes: number;
  relatedSchemas: Record<string, string[]>;
  visibleDependencies: string[];
}

export interface FrameDelta extends FrameDetails {
  bytes: number;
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
  const head = sqlite.prepare<Key, { cursor: string; frames: number; delta: string | null }>(
    "SELECT cursor_id AS cursor, frame_count AS frames, delta FROM mobile_database_index_heads WHERE session_id = ? AND selection = ?",
  );
  const columns = "f.frame_key AS key, f.digest, f.row_id AS rowId, f.parent_id AS parentId, f.delta, f.after_id AS after";
  const frames = sqlite.prepare<Key, IndexedFrame>(`SELECT ${columns} FROM mobile_database_index_frames f WHERE f.session_id = ? AND f.selection = ?`);
  const parents = sqlite.prepare<Key, { key: string; rowId: string; parentId: string }>(`
    SELECT frame_key AS key, row_id AS rowId, parent_id AS parentId FROM mobile_database_index_frames
    WHERE session_id = ? AND selection = ? AND row_id IS NOT NULL AND parent_id IS NOT NULL
  `);
  const some = sqlite.prepare<[string, ...Key], IndexedFrame>(`
    SELECT ${columns} FROM json_each(?) j CROSS JOIN mobile_database_index_frames f
    WHERE f.session_id = ? AND f.selection = ? AND f.frame_key = j.value
  `);
  const successors = sqlite
    .prepare<[string, ...Key], string>(
      `
    SELECT f.row_id FROM json_each(?) j CROSS JOIN mobile_database_index_frames f INDEXED BY mobile_database_index_after_idx
    WHERE f.session_id = ? AND f.selection = ? AND f.after_id IS NOT NULL AND f.after_id = j.value
  `,
    )
    .pluck();
  const moved = sqlite.prepare<[...Key, number], { parentId: string | null }>(`
    SELECT DISTINCT p.parent_id AS parentId
    FROM mobile_database_index_frames f JOIN pages p ON p.id = f.row_id
    WHERE f.session_id = ? AND f.selection = ? AND p.parent_id IS NOT f.parent_id
    LIMIT ?
  `);
  const movedSome = sqlite.prepare<[string, ...Key, number], { parentId: string | null }>(`
    SELECT DISTINCT p.parent_id AS parentId
    FROM json_each(?) j CROSS JOIN mobile_database_index_frames f JOIN pages p ON p.id = f.row_id
    WHERE f.session_id = ? AND f.selection = ? AND f.frame_key = j.value AND p.parent_id IS NOT f.parent_id
    LIMIT ?
  `);
  const upsertHead = sqlite.prepare<[...Key, string, string, string, number, number, string | null]>(`
    INSERT INTO mobile_database_index_heads (session_id, selection, cursor_id, account_id, database_id, used_at, frame_count, delta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, selection) DO UPDATE SET cursor_id = excluded.cursor_id, used_at = excluded.used_at, frame_count = excluded.frame_count, delta = excluded.delta
  `);
  const purge = sqlite.prepare<Key>("DELETE FROM mobile_database_index_frames WHERE session_id = ? AND selection = ?");
  const remove = sqlite.prepare<[...Key, string]>("DELETE FROM mobile_database_index_frames WHERE session_id = ? AND selection = ? AND frame_key = ?");
  const upsert = sqlite.prepare<[...Key, string, Buffer, string | null, string | null, string | null, string | null]>(`
    INSERT INTO mobile_database_index_frames (session_id, selection, frame_key, digest, row_id, parent_id, delta, after_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, selection, frame_key) DO UPDATE SET digest = excluded.digest, row_id = excluded.row_id, parent_id = excluded.parent_id, delta = excluded.delta, after_id = excluded.after_id
  `);
  const advanceHead = sqlite.prepare<[string | null, ...Key, string]>(
    "UPDATE mobile_database_index_heads SET delta = ? WHERE session_id = ? AND selection = ? AND cursor_id = ?",
  );
  function writeFrames(key: Key, changed: IndexedFrame[]) {
    for (const { key: frame, digest, rowId, parentId, delta, after } of changed) upsert.run(...key, frame, digest, rowId, parentId, delta, after);
  }
  const total = sqlite.prepare<[], number>("SELECT coalesce(sum(frame_count), 0) FROM mobile_database_index_heads").pluck();
  const accountTotal = sqlite.prepare<[string], number>("SELECT coalesce(sum(frame_count), 0) FROM mobile_database_index_heads WHERE account_id = ?").pluck();
  const headColumns = `h.session_id AS session, h.selection, max(h.used_at, c.expires_at - ${CHECKPOINT_TTL}) AS usedAt, h.frame_count AS frames`;
  const candidates = `SELECT ${headColumns} FROM mobile_database_index_heads h JOIN mobile_database_checkpoints c ON c.id = h.cursor_id`;
  const cold = sqlite.prepare<[number], Head>(`${candidates} WHERE h.used_at <= ?`);
  const accountCold = sqlite.prepare<[string, number], Head>(`${candidates} WHERE h.account_id = ? AND h.used_at <= ?`);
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
      const oldest = candidates
        .flatMap((entry) => {
          const id = cacheKey([entry.session, entry.selection]);
          const usedAt = Math.max(recent.get(id) ?? 0, entry.usedAt);
          return id !== current && usedAt <= cutoff && !victims.has(id) ? [{ entry, id, usedAt }] : [];
        })
        .sort((a, b) => a.usedAt - b.usedAt || (a.id < b.id ? -1 : 1));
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
    details: (key: Key) => head.get(...key),
    parents: (key: Key) => parents.all(...key),
    some: (key: Key, keys: string[]) => some.all(JSON.stringify(keys), ...key),
    successors: (key: Key, ids: string[]) => successors.all(JSON.stringify(ids), ...key),
    frames: (key: Key) => frames.all(...key),
    moved: (key: Key, keys?: string[]) => (keys ? movedSome.all(JSON.stringify(keys), ...key, MAX_DATABASES + 1) : moved.all(...key, MAX_DATABASES + 1)),
    touch(key: Key, now: number) {
      recent.set(cacheKey(key), now);
    },
    expire(now: number) {
      for (const [id, time] of recent) if (time <= now - CHECKPOINT_TTL) recent.delete(id);
    },
    advance(key: Key, cursor: string, delta: DeltaHead | undefined, changed: IndexedFrame[]) {
      if (advanceHead.run(delta ? JSON.stringify(delta) : null, ...key, cursor).changes) writeFrames(key, changed);
    },
    commit(
      key: Key,
      cursor: string,
      account: string,
      database: string,
      now: number,
      count: number,
      full: boolean,
      removed: string[],
      changed: IndexedFrame[],
      delta?: DeltaHead,
    ) {
      if (!makeRoom(key, account, count, now)) return;
      upsertHead.run(...key, cursor, account, database, now, count, delta ? JSON.stringify(delta) : null);
      recent.delete(cacheKey(key));
      if (full) purge.run(...key);
      else for (const id of removed) remove.run(...key, id);
      writeFrames(key, changed);
    },
  };
}
