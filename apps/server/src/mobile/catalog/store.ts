import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  isSidebarItem,
  PAGE_ROLES,
  WORKSPACE_ROLES,
  type MobileCatalogEntry,
  type MobileCatalogReset,
  type MobileCatalogSnapshot,
  type MobileCatalogWatermark,
} from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { accessLost, materialize, stagePages } from "./projection.js";

const SNAPSHOT_TTL = 30 * 60_000;
const SNAPSHOTS_PER_DEVICE = 3;
const SNAPSHOTS_PER_ACCOUNT = 8;
// Forty 50,000-page snapshots use about 1.1 GiB in SQLite temp storage. See the benchmark.
export const SNAPSHOTS_PER_PROCESS = 40;

interface Snapshot extends MobileCatalogWatermark {
  checkedThrough: string;
}

interface CatalogClock extends MobileCatalogWatermark {
  floor: string;
}

type Result = MobileCatalogSnapshot | { reset: MobileCatalogReset["reason"] } | { retryAfter: number } | { invalidCursor: true };

export function createCatalogStore(db: Db, secret: string) {
  const sqlite = db.$client;
  const signPosition = (position: string) => createHmac("sha256", secret).update(`nibloft:catalog:cursor:v1:${position}`).digest("base64url");
  function decodeCursor(cursor: string) {
    const [snapshotId, ordinal, mac] = cursor.split(".");
    const expected = signPosition(`${snapshotId}.${ordinal}`);
    if (mac?.length !== expected.length || !timingSafeEqual(Buffer.from(mac, "ascii"), Buffer.from(expected))) return null;
    return { snapshotId: snapshotId!, after: Number(ordinal) };
  }
  // SQLite owns the materialized rows, with temp files available for large snapshots. They are never backed up.
  sqlite.exec(`
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_snapshots (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      incarnation TEXT NOT NULL,
      seq TEXT NOT NULL,
      checked_through TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_session_idx ON mobile_catalog_snapshots(session_id, expires_at);
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_account_idx ON mobile_catalog_snapshots(user_id, expires_at);
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_expiry_idx ON mobile_catalog_snapshots(expires_at);
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_entries (
      snapshot_id TEXT NOT NULL REFERENCES mobile_catalog_snapshots(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      page_id TEXT,
      role_rank INTEGER,
      payload TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, ordinal)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_projection (
      id TEXT PRIMARY KEY NOT NULL,
      source_order INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      parent_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      icon TEXT,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      page_type TEXT,
      role_rank INTEGER NOT NULL,
      grant_order INTEGER,
      shared_depth INTEGER,
      section TEXT,
      directly_shared INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_dependencies (
      snapshot_id TEXT NOT NULL REFERENCES mobile_catalog_snapshots(id) ON DELETE CASCADE,
      page_id TEXT NOT NULL,
      -- Remember live edges for pinned rows even after their last personal reference disappears.
      is_row INTEGER NOT NULL,
      workspace_id TEXT,
      parent_id TEXT,
      PRIMARY KEY (snapshot_id, page_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_row_dependencies_idx ON mobile_catalog_dependencies(snapshot_id) WHERE is_row;
  `);

  const clock = sqlite.prepare<[], CatalogClock>(`
    SELECT incarnation,
      CAST(coalesce((SELECT max(seq) FROM mobile_catalog_changes), 0) AS TEXT) AS seq,
      CAST(coalesce((SELECT min(seq) - 1 FROM mobile_catalog_changes), 0) AS TEXT) AS floor
    FROM sync_instance WHERE id = 1
  `);
  const grantsChanged = sqlite
    .prepare<{ userId: string; guest: number; since: string }, number>(
      `
    SELECT EXISTS (SELECT 1 FROM mobile_catalog_changes WHERE entity = 'user_grants' AND entity_id = @userId AND seq > @since)
      OR EXISTS (
        SELECT 1 FROM group_members gm JOIN mobile_catalog_changes c ON c.entity_id = gm.group_id
        WHERE gm.user_id = @userId AND c.entity = 'group_grants' AND c.seq > @since
      )
      OR (@guest AND EXISTS (SELECT 1 FROM mobile_catalog_changes WHERE entity = 'guest_policy' AND seq > @since))
  `,
    )
    .pluck();
  const hierarchyChanged = sqlite
    .prepare<{ since: string; snapshotId: string }, number>(
      `
    SELECT EXISTS (
      SELECT 1 FROM mobile_catalog_changes c
      WHERE c.entity IN ('page_move', 'page_delete') AND c.seq > @since
        AND EXISTS (SELECT 1 FROM mobile_catalog_dependencies d WHERE d.snapshot_id = @snapshotId AND d.page_id = c.entity_id)
        AND (c.entity = 'page_move' OR EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = c.entity_id))
    )
  `,
    )
    .pluck();
  const rowEdgeChanged = sqlite
    .prepare<[string], number>(
      `
    SELECT EXISTS (
      SELECT 1 FROM mobile_catalog_dependencies d JOIN pages p ON p.id = d.page_id
      WHERE d.snapshot_id = ? AND d.is_row AND (d.workspace_id IS NOT p.workspace_id OR d.parent_id IS NOT p.parent_id)
    )
  `,
    )
    .pluck();
  const clearDependencies = sqlite.prepare("DELETE FROM mobile_catalog_dependencies WHERE snapshot_id = ?");
  const saveDependencies = sqlite.prepare<[string, string]>(`
    WITH RECURSIVE ancestors(id, parent_id, workspace_id, is_row) AS (
      SELECT p.id, p.parent_id, p.workspace_id, p.kind = 'row'
      FROM mobile_catalog_entries e JOIN pages p ON p.id = e.page_id WHERE e.snapshot_id = ?
      UNION
      SELECT a.parent_id, p.parent_id, p.workspace_id, coalesce(p.kind = 'row', 0)
      FROM ancestors a LEFT JOIN pages p ON p.id = a.parent_id WHERE a.parent_id IS NOT NULL
    )
    INSERT INTO mobile_catalog_dependencies(snapshot_id, page_id, is_row, workspace_id, parent_id)
    SELECT ?, id, is_row, CASE WHEN is_row THEN workspace_id END, CASE WHEN is_row THEN parent_id END FROM ancestors
  `);
  const readSnapshot = sqlite.prepare<[string, string, string, number], Snapshot>(`
    SELECT incarnation, seq, checked_through AS checkedThrough FROM mobile_catalog_snapshots
    WHERE id = ? AND session_id = ? AND user_id = ? AND expires_at > ?
  `);
  const deleteSnapshot = sqlite.prepare("DELETE FROM mobile_catalog_snapshots WHERE id = ?");
  const advanceCheck = sqlite.prepare("UPDATE mobile_catalog_snapshots SET checked_through = ? WHERE id = ?");
  const registerSnapshot = sqlite.prepare(`
    INSERT INTO mobile_catalog_snapshots (id, session_id, user_id, expires_at, incarnation, seq, checked_through)
    VALUES (@snapshotId, @sessionId, @userId, @expiresAt, @incarnation, @seq, @seq)
  `);
  const expire = sqlite.prepare("DELETE FROM mobile_catalog_snapshots WHERE expires_at <= ?");
  const capDevice = sqlite.prepare(`
    DELETE FROM mobile_catalog_snapshots WHERE id IN (
      SELECT id FROM mobile_catalog_snapshots WHERE session_id = ? ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )
  `);
  type Capacity = { count: number; expiresAt: number | null };
  const processCapacity = sqlite.prepare<[], Capacity>("SELECT count(*) AS count, min(expires_at) AS expiresAt FROM mobile_catalog_snapshots");
  const accountCapacity = sqlite.prepare<[string], Capacity>(
    "SELECT count(*) AS count, min(expires_at) AS expiresAt FROM mobile_catalog_snapshots WHERE user_id = ?",
  );
  const deviceCount = sqlite.prepare<[string], number>("SELECT count(*) FROM mobile_catalog_snapshots WHERE session_id = ?").pluck();
  const saveProjection = sqlite.prepare(stagePages);
  const clearProjection = sqlite.prepare("DELETE FROM mobile_catalog_projection");
  const saveEntries = sqlite.prepare(materialize);
  const checkHierarchy = sqlite.prepare(accessLost);
  const readEntries = sqlite.prepare<[string, number, number], { ordinal: number; payload: string }>(`
    SELECT ordinal, payload FROM mobile_catalog_entries WHERE snapshot_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?
  `);

  function read(authorize: (tx: DbLike) => MobilePrincipal, limit: number, cursor?: string): Result {
    return db.transaction((tx) => {
      const now = Date.now();
      const { sessionId, user } = authorize(tx);
      const current = clock.get()!;
      const bindings = {
        userId: user.id,
        guest: Number(user.role === "guest"),
        home: user.homePageId,
        inbox: user.inboxPageId,
        capture: user.captureTarget?.pageId ?? null,
      };
      let snapshotId: string;
      let watermark: MobileCatalogWatermark;
      let after = 0;
      if (cursor) {
        const position = decodeCursor(cursor);
        if (!position) return { invalidCursor: true };
        ({ snapshotId, after } = position);
        const snapshot = readSnapshot.get(snapshotId, sessionId, user.id, now);
        if (!snapshot) return { reset: "snapshot_unavailable" };
        if (
          snapshot.incarnation !== current.incarnation ||
          BigInt(snapshot.seq) < BigInt(current.floor) ||
          BigInt(snapshot.checkedThrough) > BigInt(current.seq)
        ) {
          deleteSnapshot.run(snapshotId);
          return { reset: "snapshot_unavailable" };
        }
        const since = snapshot.checkedThrough;
        const journalAdvanced = since !== current.seq;
        if (journalAdvanced && grantsChanged.get({ ...bindings, since })) {
          deleteSnapshot.run(snapshotId);
          return { reset: "grants_changed" };
        }
        // A recheck can introduce new ancestors, so refresh the dependency set along with the live edge checks.
        if ((journalAdvanced && hierarchyChanged.get({ since, snapshotId })) || rowEdgeChanged.get(snapshotId)) {
          if (checkHierarchy.get({ ...bindings, snapshotId })) {
            deleteSnapshot.run(snapshotId);
            return { reset: "grants_changed" };
          }
          clearDependencies.run(snapshotId);
          saveDependencies.run(snapshotId, snapshotId);
        }
        if (journalAdvanced) advanceCheck.run(current.seq, snapshotId);
        watermark = { incarnation: snapshot.incarnation, seq: snapshot.seq };
      } else {
        expire.run(now);
        const instance = processCapacity.get()!;
        const account = accountCapacity.get(user.id)!;
        const replacements = Math.max(0, deviceCount.get(sessionId)! - SNAPSHOTS_PER_DEVICE + 1);
        const capacityExpiry =
          instance.count >= SNAPSHOTS_PER_PROCESS ? instance.expiresAt : account.count - replacements >= SNAPSHOTS_PER_ACCOUNT ? account.expiresAt : null;
        if (capacityExpiry !== null) return { retryAfter: Math.max(1, Math.ceil((capacityExpiry - now) / 1000)) };
        // A new start can replace this device's own oldest snapshot only.
        if (replacements) capDevice.run(sessionId, SNAPSHOTS_PER_DEVICE - 1);
        snapshotId = randomBytes(24).toString("base64url");
        watermark = { incarnation: current.incarnation, seq: current.seq };
        registerSnapshot.run({ ...bindings, ...watermark, snapshotId, sessionId, expiresAt: now + SNAPSHOT_TTL });
        saveProjection.run({ ...bindings, snapshotId });
        saveEntries.run({
          ...bindings,
          snapshotId,
          pageRoles: JSON.stringify(PAGE_ROLES),
          workspaceRoles: JSON.stringify(WORKSPACE_ROLES),
          hidden: JSON.stringify(user.sidebarHidden.filter(isSidebarItem)),
          spaceOrder: JSON.stringify(user.spaceOrder),
        });
        clearProjection.run();
        saveDependencies.run(snapshotId, snapshotId);
      }
      const rows = readEntries.all(snapshotId, after, limit + 1);
      if (cursor && !rows.length) return { invalidCursor: true };
      const more = rows.length > limit;
      if (more) rows.pop();
      const lastPosition = more ? `${snapshotId}.${rows.at(-1)!.ordinal}` : null;
      return {
        watermark,
        entries: rows.map(({ payload }) => JSON.parse(payload) as MobileCatalogEntry),
        nextCursor: lastPosition === null ? null : `${lastPosition}.${signPosition(lastPosition)}`,
      };
    });
  }

  return { read, expire: () => expire.run(Date.now()) };
}
