import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { MobileCatalogEntry, MobileCatalogReset, MobileCatalogSnapshot, MobileCatalogClock, MobileCatalogSidebarVersion } from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { accessLost, catalogBindings, materializeCatalog } from "./projection.js";
import { catalogPages, pageRights } from "./rights.js";
import { catalogProjection, catalogProjectionVariants, libraryMetadataCheckpoints, libraryMetadataBindings } from "../library/metadata.js";
import { catalogSidebarExtras } from "./extras.js";
import { catalogTrash } from "./trash.js";
import { catalogWatermarks, type CatalogProjectionClock } from "../changes/watermark.js";
import { catalogAccessHead, catalogProjectionDigest, catalogReaderPositions, readerCatalogSecrets } from "./positions.js";
import { catalogClockQuery, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";

const SNAPSHOT_TTL = 30 * 60_000;
const SNAPSHOTS_PER_DEVICE = 3;
const SNAPSHOTS_PER_ACCOUNT = 8;
// Forty 50,000-page snapshots use about 1.1 GiB in SQLite temp storage. See the benchmark.
export const SNAPSHOTS_PER_PROCESS = 40;

interface Snapshot extends MobileCatalogClock {
  checkedThrough: string;
  metadataRevision: string | null;
}

type Result = MobileCatalogSnapshot | { reset: MobileCatalogReset["reason"] } | { retryAfter: number } | { invalidCursor: true };

export function createCatalogStore(db: Db, secret: string) {
  const sqlite = db.$client;
  const watermarks = readerCatalogSecrets(secret).map(catalogWatermarks);
  const positions = catalogReaderPositions(db);
  const snapshotNamespace = randomBytes(24).toString("base64url");
  const extras = catalogSidebarExtras(db, catalogTrash(db, secret));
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
      checked_through TEXT NOT NULL,
      library_revision TEXT,
      sidebar_version INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_session_idx ON mobile_catalog_snapshots(session_id, expires_at);
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_account_idx ON mobile_catalog_snapshots(user_id, expires_at);
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_snapshots_expiry_idx ON mobile_catalog_snapshots(expires_at);
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_entries (
      snapshot_id TEXT NOT NULL REFERENCES mobile_catalog_snapshots(id) ON DELETE CASCADE ON UPDATE CASCADE,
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
      grant_order TEXT,
      shared_depth INTEGER,
      section TEXT,
      directly_shared INTEGER NOT NULL,
      locked INTEGER,
      edit_version INTEGER
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS mobile_catalog_dependencies (
      snapshot_id TEXT NOT NULL REFERENCES mobile_catalog_snapshots(id) ON DELETE CASCADE ON UPDATE CASCADE,
      page_id TEXT NOT NULL,
      -- Remember live edges for pinned rows even after their last personal reference disappears.
      is_row INTEGER NOT NULL,
      workspace_id TEXT,
      parent_id TEXT,
      PRIMARY KEY (snapshot_id, page_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp.mobile_catalog_row_dependencies_idx ON mobile_catalog_dependencies(snapshot_id) WHERE is_row;
  `);

  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  const accessHead = catalogAccessHead(db);
  const authors = libraryMetadataCheckpoints(db);
  const hierarchyChanged = sqlite
    .prepare<{ since: string; snapshotId: string }, number>(
      `
    SELECT EXISTS (
      SELECT 1 FROM mobile_catalog_changes c
      WHERE c.entity IN ('page_move', 'page_delete') AND c.seq > @since
        AND EXISTS (SELECT 1 FROM mobile_catalog_dependencies d WHERE d.snapshot_id = @snapshotId AND d.page_id = c.entity_id)
        AND (c.entity = 'page_move' OR EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = c.entity_id))
    ) OR EXISTS (
      SELECT 1 FROM mobile_catalog_changes c JOIN mobile_catalog_dependencies d ON d.snapshot_id = @snapshotId AND d.page_id = c.entity_id
      WHERE c.entity IN ('project_row', 'project_setting') AND c.seq > @since
    )
  `,
    )
    .pluck();
  const lifecycleChanged = sqlite
    .prepare<{ since: string; snapshotId: string }, number>(
      `
    SELECT EXISTS (
      SELECT 1 FROM mobile_catalog_changes c
      JOIN mobile_catalog_dependencies d ON d.snapshot_id = @snapshotId AND d.page_id = c.entity_id
      LEFT JOIN pages live ON live.id = c.entity_id
      WHERE c.seq > @since AND (c.entity IN ('page_delete', 'page_move') OR (c.entity = 'page' AND c.structural))
        AND (live.id IS NULL OR live.deleted_at IS NOT NULL)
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
    SELECT ?, id, is_row, workspace_id, CASE WHEN is_row THEN parent_id END FROM ancestors
  `);
  const readSnapshot = sqlite.prepare<[string, string, string, number, number], Snapshot>(`
    SELECT incarnation, seq, checked_through AS checkedThrough, library_revision AS metadataRevision FROM mobile_catalog_snapshots
    WHERE id = ? AND session_id = ? AND user_id = ? AND expires_at > ? AND sidebar_version = ?
  `);
  const deleteSnapshot = sqlite.prepare("DELETE FROM mobile_catalog_snapshots WHERE id = ?");
  const advanceCheck = sqlite.prepare("UPDATE mobile_catalog_snapshots SET checked_through = ? WHERE id = ?");
  const setLibraryRevision = sqlite.prepare("UPDATE mobile_catalog_snapshots SET library_revision = ? WHERE id = ?");
  const registerSnapshot = sqlite.prepare(`
    INSERT INTO mobile_catalog_snapshots (id, session_id, user_id, expires_at, incarnation, seq, checked_through, sidebar_version)
    VALUES (@snapshotId, @sessionId, @userId, @expiresAt, @incarnation, @seq, @seq, @sidebarVersion)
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
  const withRights = pageRights(db);
  const legacyProjection = catalogPages(db);
  const sidebarProjection = catalogPages(db, true);
  const clearProjection = sqlite.prepare("DELETE FROM mobile_catalog_projection");
  const saveEntries = catalogProjectionVariants.map(({ sidebar, metadata }) => sqlite.prepare(materializeCatalog(sidebar, metadata)));
  const checkHierarchy = sqlite.prepare(accessLost);
  const renameSnapshot = sqlite.prepare("UPDATE mobile_catalog_snapshots SET id = ?, seq = ? WHERE id = ?");
  const touchSnapshot = sqlite.prepare("UPDATE mobile_catalog_snapshots SET expires_at = ? WHERE id = ?");
  const payloads = sqlite.prepare<[string], string>("SELECT payload FROM mobile_catalog_entries WHERE snapshot_id = ? ORDER BY ordinal").pluck();
  const liveLifecycleLost = sqlite
    .prepare<[string], number>(
      `
    SELECT EXISTS (SELECT 1 FROM mobile_catalog_dependencies d LEFT JOIN pages p ON p.id = d.page_id
      WHERE d.snapshot_id = ? AND d.workspace_id IS NOT NULL AND (p.id IS NULL OR p.deleted_at IS NOT NULL))
  `,
    )
    .pluck();
  const frameCount = sqlite.prepare<[string], number>("SELECT max(ordinal) FROM mobile_catalog_entries WHERE snapshot_id = ?").pluck();
  const readEntries = sqlite.prepare<[string, number, number], { ordinal: number; payload: string }>(`
    SELECT ordinal, payload FROM mobile_catalog_entries WHERE snapshot_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?
  `);

  function read(
    authorize: (tx: DbLike) => MobilePrincipal,
    limit: number,
    cursor?: string,
    publish = false,
    sidebar: MobileCatalogSidebarVersion = 0,
    metadata = false,
    extended = false,
  ): Result {
    return db.transaction(
      (tx) => {
        const now = Date.now();
        const principal = authorize(tx);
        const { sessionId, user } = principal;
        const current = clock.get()!;
        if (extended && !sidebar) return { invalidCursor: true };
        const projection = catalogProjection(sidebar, metadata, extended);
        let snapshotId: string;
        let watermark: CatalogProjectionClock;
        let after = 0;
        if (cursor) {
          const position = decodeCursor(cursor);
          if (!position) return { invalidCursor: true };
          ({ snapshotId, after } = position);
          const snapshot = readSnapshot.get(snapshotId, sessionId, user.id, now, projection);
          if (!snapshot) return { reset: "snapshot_unavailable" };
          if (snapshot.incarnation !== current.incarnation || BigInt(snapshot.checkedThrough) > BigInt(current.seq)) {
            deleteSnapshot.run(snapshotId);
            return { reset: "snapshot_unavailable" };
          }
          const since = snapshot.checkedThrough;
          const journalAdvanced = since !== current.seq;
          const gap = BigInt(since) < BigInt(current.floor);
          watermark = { incarnation: snapshot.incarnation, seq: snapshot.seq, metadataRevision: snapshot.metadataRevision ?? undefined };
          const authorProof = metadata && authors.read(sessionId, projection, watermark);
          if (metadata && !authorProof) return { reset: "snapshot_unavailable" };
          if (
            (journalAdvanced &&
              (BigInt(accessHead(user.id, user.role === "guest")) > BigInt(since) ||
                ((sidebar || metadata) && (gap ? liveLifecycleLost.get(snapshotId) : lifecycleChanged.get({ since, snapshotId }))))) ||
            (authorProof && authors.changed(user, since, authorProof, gap))
          ) {
            deleteSnapshot.run(snapshotId);
            return { reset: "grants_changed" };
          }
          // A recheck can introduce new ancestors, so refresh the dependency set along with the live edge checks.
          if (gap || (journalAdvanced && hierarchyChanged.get({ since, snapshotId })) || rowEdgeChanged.get(snapshotId)) {
            const bindings = { ...catalogBindings(db, user), snapshotId };
            if (withRights(bindings, () => checkHierarchy.get(bindings))) {
              deleteSnapshot.run(snapshotId);
              return { reset: "grants_changed" };
            }
            clearDependencies.run(snapshotId);
            saveDependencies.run(snapshotId, snapshotId);
          }
          if (journalAdvanced) advanceCheck.run(current.seq, snapshotId);
        } else {
          expire.run(now);
          const instance = processCapacity.get()!;
          const account = accountCapacity.get(user.id)!;
          const replacements = Math.max(0, deviceCount.get(sessionId)! - SNAPSHOTS_PER_DEVICE + 1);
          const capacityExpiry =
            instance.count >= SNAPSHOTS_PER_PROCESS ? instance.expiresAt : account.count - replacements >= SNAPSHOTS_PER_ACCOUNT ? account.expiresAt : null;
          if (capacityExpiry !== null) return { retryAfter: Math.max(1, Math.ceil((capacityExpiry - now) / 1000)) };
          snapshotId = randomBytes(24).toString("base64url");
          const bindings = catalogBindings(db, user);
          const expiresAt = now + SNAPSHOT_TTL;
          registerSnapshot.run({ ...bindings, ...current, snapshotId, sessionId, expiresAt, sidebarVersion: projection });
          (sidebar ? sidebarProjection : legacyProjection)({ ...bindings, snapshotId });
          const metadataBindings = metadata ? libraryMetadataBindings(db, user) : undefined;
          const authorProof = metadata ? authors.proof(user, metadataBindings) : undefined;
          saveEntries[catalogProjection(sidebar, metadata)]!.run({
            ...bindings,
            ...metadataBindings,
            snapshotId,
            sidebarExtras: sidebar === 2 ? JSON.stringify(extras(principal)) : undefined,
          });
          clearProjection.run();
          const digest = catalogProjectionDigest(metadata);
          for (const payload of payloads.iterate(snapshotId)) digest.add(payload);
          const scope = { userId: user.id, projection: catalogProjection(sidebar, metadata), incarnation: current.incarnation };
          const head = positions.record(scope, positions.head(scope), { ...digest.finish(), authorProof }, current.seq);
          watermark = { incarnation: current.incarnation, seq: head.seq, metadataRevision: head.authorProof?.metadataRevision };
          if (publish && head.changed) observeMobileWatermark(db, current);
          if (head.authorProof) {
            authors.subscribe(sessionId);
            authors.remember(sessionId, projection, watermark, head.authorProof);
          }
          // Repeated starts for the same session and projection yield the same positional cursor.
          const stableId = signPosition(JSON.stringify([snapshotNamespace, sessionId, projection, watermark])).slice(0, 32);
          const existing = readSnapshot.get(stableId, sessionId, user.id, now, projection);
          if (existing && BigInt(accessHead(user.id, user.role === "guest")) <= BigInt(existing.checkedThrough)) {
            deleteSnapshot.run(snapshotId);
            touchSnapshot.run(expiresAt, stableId);
          } else {
            if (existing) deleteSnapshot.run(stableId);
            else if (replacements) capDevice.run(sessionId, SNAPSHOTS_PER_DEVICE);
            renameSnapshot.run(stableId, head.seq, snapshotId);
            if (head.authorProof) setLibraryRevision.run(head.authorProof.metadataRevision, stableId);
            saveDependencies.run(stableId, stableId);
          }
          snapshotId = stableId;
        }
        const rows = readEntries.all(snapshotId, after, limit + 1);
        if (cursor && !rows.length) return { invalidCursor: true };
        const more = rows.length > limit;
        if (more) rows.pop();
        const lastPosition = more ? `${snapshotId}.${rows.at(-1)!.ordinal}` : null;
        const issued = watermarks[projection]!.issue(user.id, watermark, frameCount.get(snapshotId)!);
        return {
          watermark: issued,
          entries: rows.map(({ payload }) => JSON.parse(payload) as MobileCatalogEntry),
          nextCursor: lastPosition === null ? null : `${lastPosition}.${signPosition(lastPosition)}`,
        };
      },
      { behavior: publish ? "immediate" : "deferred" },
    );
  }

  return { read, expire: () => expire.run(Date.now()) };
}
