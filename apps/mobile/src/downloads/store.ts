import type { DraftSnapshot } from "../database/draftRetention";
import { inkGrant } from "../ink/sync/cache";
import { readHeldDocuments, visibleDocumentEdits } from "../policy/document-access";
import type { ReadTransaction, Task, WriteTransaction } from "../storage";
import { readCatalogState, readFrames } from "../sync/catalog";
import type { SpaceFrame } from "../sync/types";
import {
  recentWindow,
  bodyKind,
  pinRoots,
  sourceVersion,
  type DatabaseRows,
  type DownloadAsset,
  type DownloadFrame,
  type DownloadPage,
  type PlanningInput,
  type Reason,
  type Selection,
  type Settings,
} from "./model";
import { dirtyPages } from "./retention";

export { dirtyPages };

const changedGeneration = ["generation_changed", "incarnation_changed", "mobile_generation_changed", "commands_reset"];
export const unknownGeneration = (reason: string | null | undefined) => !!reason && changedGeneration.includes(reason);
export const readableGeneration = `coalesce(c.reset, '') NOT IN (${changedGeneration.map((reason) => "'" + reason + "'").join(", ")})`;

// Most rows have no catalog frame. Only the current source database projection can
// stand in for one. Related labels and linked views do not grant access to a body.
// Start with the small selection table so each lookup can use database_frame_subject.
const sourceTables = `FROM database_selections s
  JOIN sync_catalog current ON current.singleton = 1 AND current.reset IS NULL
    AND current.session = s.session AND current.watermark->>'incarnation' = s.generation
  JOIN sync_frames db ON db.key = 'page:' || s.database_id AND db.frame->>'kind' = 'database'`;
const sourceScope = `s.state IS NOT NULL AND s.owner_page IS NULL AND s.row_scope IS NULL`;
export const readableRows = `${sourceTables}
  CROSS JOIN database_frames r ON r.selection = s.key AND r.kind = 'row' AND r.source = s.database_id
  WHERE ${sourceScope}`;

export const documentBodySelection = `FROM download_pages p
       JOIN sync_catalog c ON c.singleton = 1 AND p.generation = json_extract(c.watermark, '$.incarnation')
       LEFT JOIN sync_frames f ON f.key = 'page:' || p.page_id WHERE p.page_id = ? AND p.kind = 'document' AND p.body IS NOT NULL
       AND p.reason IS NOT 'body_unavailable' AND ${readableGeneration} AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND CASE WHEN f.key IS NOT NULL THEN f.frame->>'kind' <> 'database' AND coalesce(f.frame->>'pageType', 'document') = 'document'
         ELSE EXISTS (SELECT 1 ${readableRows} AND r.subject = p.page_id AND coalesce(r.body->>'$.row.pageType', 'document') = 'document') END`;
export const readableDocument = `${documentBodySelection} AND ${visibleDocumentEdits("p.page_id")}`;

export function* hasDownloadTarget(tx: ReadTransaction, { kind, id }: Selection): Task<boolean> {
  if ((yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", [kind + ":" + id])).length) return true;
  return kind === "page" && (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? LIMIT 1`, [id])).length > 0;
}

export class DownloadFenced extends Error {}

// A foreground reconciliation can replace the original independently of
// the download queue. Extra attachments (e.g. covers) cannot stand in for it.
export const missingPdf = `p.kind = 'file' AND p.version GLOB 'pdf:*' AND NOT EXISTS (
  SELECT 1 FROM file_ink_reads i WHERE i.page_id = p.page_id AND i.incarnation = p.generation
  AND i.file_id = p.required_assets->>0 AND i.file_sha256 = substr(p.version,5,64) AND i.cursor IS NOT NULL)`;

type PageRow = {
  page_id: string;
  cached: number;
  kind: DownloadPage["kind"];
  generation: string;
  version: string | null;
  wanted_version: string | null;
  body_present: number;
  bytes: number;
  body_estimate: number;
  dependencies: string;
  required_assets: string;
  file_id: string | null;
  file_sha256: string | null;
  manifest: number;
  checked_at: number | null;
  completed_at: number | null;
  copy_pending: number;
  manifest_due: number;
  check_attempts: number;
  check_retry_at: number;
  missing_adapter: number;
  missing_pdf: number;
  attempts: number;
  retry_at: number;
  reason: Reason | null;
  manifest_attempts: number;
  manifest_retry_at: number;
  manifest_reason: Reason | null;
  properties_checked_at: number | null;
  properties_attempts: number;
  properties_retry_at: number;
  properties_reason: Reason | null;
  properties_estimate: number;
};
type AssetRow = {
  page_id: string;
  asset_id: string;
  hash: string | null;
  size: number;
  stage: string | null;
  staged_bytes: number;
  grant_pending: number;
  verified: number;
  attempts: number;
  retry_at: number;
  reason: Reason | null;
};
export function assetFromRow(row: AssetRow): DownloadAsset {
  return {
    id: row.asset_id,
    hash: row.hash,
    size: row.size,
    stage: row.stage,
    stagedBytes: row.staged_bytes,
    grantPending: !!row.grant_pending,
    verified: !!row.verified,
    attempts: row.attempts,
    retryAt: row.retry_at,
    reason: row.reason,
  };
}
export function* isLocked(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sync_recovery LIMIT 1")).length > 0;
}
export function* fence(tx: ReadTransaction, generation?: string, pageId?: string, session?: string): Task<void> {
  if (yield* isLocked(tx)) throw new DownloadFenced();
  if (generation === undefined) return;
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || catalog.watermark.incarnation !== generation) throw new DownloadFenced();
  if (session !== undefined && catalog.session !== session) throw new DownloadFenced();
  if (pageId && !(yield* hasDownloadTarget(tx, { kind: "page", id: pageId }))) throw new DownloadFenced();
}

export function* seedVisits(tx: WriteTransaction, now: number): Task<void> {
  yield* tx.run(
    { table: "download_visits" },
    `INSERT INTO download_visits(page_id, opened_at)
     SELECT json_extract(frame, '$.pageId'), min(?, CAST(unixepoch(json_extract(frame, '$.visitedAt'), 'subsec') * 1000 AS INTEGER))
     FROM sync_frames WHERE key >= 'recent:' AND key < ('recent' || char(59))
     ON CONFLICT(page_id) DO UPDATE SET opened_at = excluded.opened_at
     WHERE excluded.opened_at > min(download_visits.opened_at, ?)`,
    [now, now],
  );
}

// Confirm the page's own payload under the writer lock. The view handles
// dependencies, including database rows and their originals.
export function* completeCopy(tx: WriteTransaction, id: string, now: number) {
  yield* tx.run(
    { table: "download_pages", key: id },
    `UPDATE download_pages SET completed_at = ?, copy_pending = 0
     WHERE page_id = ? AND version IS NOT NULL AND body IS NOT NULL AND bytes > 0 AND wanted_version IS NULL AND reason IS NULL
       AND manifest = 1 AND manifest_due = 0 AND manifest_reason IS NULL
       AND NOT EXISTS (SELECT 1 FROM download_assets a WHERE a.page_id = download_pages.page_id
                       AND (a.verified = 0 OR a.grant_pending = 1 OR a.reason IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM json_each(required_assets) r WHERE NOT EXISTS (
         SELECT 1 FROM download_assets a WHERE a.page_id = download_pages.page_id AND a.asset_id = r.value))
       AND (kind <> 'file' OR (version <> 'file' AND EXISTS (
         SELECT 1 FROM file_ink_reads f JOIN download_assets a ON a.page_id = f.page_id AND a.asset_id = f.file_id AND a.hash = f.file_sha256
         WHERE f.page_id = download_pages.page_id AND f.incarnation = download_pages.generation
           AND f.file_id IN (SELECT value FROM json_each(download_pages.required_assets)))))`,
    [now, id],
  );
}

export type DownloadData = PlanningInput & {
  /** Internal only. Never copy projection identifiers or cursor data into the view. */
  projectionGrants: ReadonlyMap<string, string>;
  session?: string;
  catalogSpaces: Map<string, SpaceFrame>;
  settings: Settings;
  blocked: boolean;
  locked: boolean;
  normalizeVisits: boolean;
  grantEpoch: number;
};
// Count the confirmed source frames and their serialized environment. The
// viewing cache can acquire, replace or drop these outside the download queue.
export const sourceBytes = "s.bytes + coalesce(length(CAST(s.state AS BLOB)), 0)";

export function* readData(
  tx: ReadTransaction,
  now: number,
  drafts?: DraftSnapshot,
  readers: PlanningInput["readers"] = new Map(),
  canvases?: ReadonlySet<string>,
): Task<DownloadData> {
  const state = yield* readCatalogState(tx);
  const locked = !state || unknownGeneration(state.reset) || (yield* isLocked(tx));
  const blocked = locked || !!state?.reset;
  const heldDocuments = new Set((yield* readHeldDocuments(tx)).map(({ page_id }) => page_id));
  const catalog = new Map<string, DownloadFrame>();
  const catalogSpaces = new Map<string, SpaceFrame>();
  const visitRows = yield* tx.all<{ page_id: string; opened_at: number; removed: number; budget_evicted: number }>("SELECT * FROM download_visits");
  const normalizeVisits = visitRows.some(({ opened_at }) => opened_at > now);
  const visits = new Map(
    visitRows.map((row) => [row.page_id, { at: Math.min(now, row.opened_at), removed: !!row.removed, budgetEvicted: !!row.budget_evicted }]),
  );
  for (const frame of locked ? [] : yield* readFrames(tx)) {
    if (frame.type === "page") {
      if (!heldDocuments.has(frame.id) || bodyKind(frame) !== "document") catalog.set(frame.id, frame);
    }
    else if (frame.type === "space") catalogSpaces.set(frame.id, frame);
    else if (frame.type === "recent" && !visits.has(frame.pageId))
      visits.set(frame.pageId, { at: Math.min(now, Date.parse(frame.visitedAt)), removed: false, budgetEvicted: false });
  }
  const rows = yield* tx.all<Selection & { dormant_at: number | null }>("SELECT kind, id, dormant_at FROM download_pins ORDER BY kind DESC, id");
  const active = rows.filter(({ dormant_at }) => dormant_at === null || Math.min(now, dormant_at) + recentWindow > now);
  const databaseRows = new Map<string, DatabaseRows>();
  const databaseBytes = new Map<string, number>();
  const rowProperties = new Set<string>();
  const parentRowProperties = new Set<string>();
  const missingRowFiles = new Set<string>();
  const rowProjectionBytes = new Map<string, number>();
  const ownedRowProjections = new Set<string>();
  const retainedRows = new Set<string>();
  const projectionGrants = new Map<string, string>();
  if (!blocked) {
    const { roots } = pinRoots({ catalog, pins: active.filter(({ kind, id }) => kind === "page" || catalogSpaces.has(id)) });
    for (const { id, bytes, base } of yield* tx.all<{ id: string; bytes: number; base: string }>(
      `SELECT s.database_id AS id, ${sourceBytes} AS bytes,
          json_array(s.registration, s.fence, s.position, s.session, s.generation, s.state) AS base
       FROM database_selections s WHERE s.owner_page IS NULL AND s.row_scope IS NULL`,
    )) {
      if (catalog.get(id)?.kind !== "database") continue;
      databaseBytes.set(id, bytes);
      if (roots.has(id)) projectionGrants.set(id, base);
    }
    // The source writer validates the complete manual chain and publishes
    // schema, rows, environment and final cursor in the same transaction.
    // Read each cursor once, even when it authorizes thousands of rows.
    const sources = yield* tx.all<{ id: string; registration: number; position: string | null; grant: string; valid: number | null; stale: number | null }>(
      `SELECT s.database_id AS id, s.registration, s.position, json_array(s.database_id, s.registration, s.fence, s.position) AS grant,
              s.key = json_array(s.database_id, NULL, NULL, NULL)
              AND s.state->>'$.watermark.incarnation' = s.generation
              AND EXISTS (SELECT 1 FROM database_frames schema WHERE schema.selection = s.key AND schema.key = 'schema'
                AND schema.kind = 'schema' AND schema.source = s.database_id) AS valid,
              json_array_length(s.state, '$.staleDependencies') > 0 AS stale
       ${sourceTables} WHERE ${sourceScope}`,
    );
    const grants = new Map<number, string>();
    const registrations = new Set<number>();
    const readable = new Set<number>();
    const expired = new Set<number>();
    for (const { id, registration, position, grant, valid, stale } of sources) {
      grants.set(registration, grant);
      if (!valid) continue;
      if (!position) {
        if (position === null && roots.has(id)) expired.add(registration);
        continue;
      }
      if (!stale) readable.add(registration);
      if (!roots.has(id)) continue;
      registrations.add(registration);
      databaseRows.set(id, { ids: [], partial: !!stale, version: sourceVersion(position) });
    }
    // Keep the indexed subject lookup for unselected sources. A visit,
    // draft, page pin or active reader must never enumerate sibling rows.
    const projection = `SELECT s.registration, s.database_id AS databaseId, r.subject AS id, r.body->>'$.row.pageType' AS pageType,
              r.body->>'$.row.title' AS title, db.frame->>'workspaceId' AS workspaceId ${readableRows}`;
    const expanded = JSON.stringify([...registrations]);
    const projected = yield* tx.all<Pick<DownloadFrame, "id" | "pageType" | "title" | "workspaceId"> & { databaseId: string; registration: number }>(
      `${projection} AND s.registration IN (SELECT value FROM json_each(?))
       UNION ALL
       ${projection} AND s.registration NOT IN (SELECT value FROM json_each(?)) AND r.subject IN (
         SELECT page_id FROM download_visits UNION SELECT id FROM download_pins WHERE kind = 'page'
         UNION SELECT page_id FROM download_pages UNION SELECT value FROM json_each(?)
       )`,
      [expanded, expanded, JSON.stringify([...readers.keys()])],
    );
    for (const { registration, databaseId, ...row } of projected) {
      if (heldDocuments.has(row.id) && bodyKind({ ...row, kind: "row" }) === "document") continue;
      const group = registrations.has(registration) ? databaseRows.get(databaseId) : undefined;
      const frame = catalog.get(row.id);
      // A newer catalog move or a narrow grant with a hidden parent wins.
      if (frame && (frame.kind !== "row" || frame.parentId !== databaseId || frame.workspaceId !== row.workspaceId)) {
        if (group) group.partial = true;
        continue;
      }
      if (readable.has(registration) && (!frame || bodyKind(frame) === bodyKind({ ...row, kind: "row" }))) {
        rowProperties.add(row.id);
        parentRowProperties.add(row.id);
      }
      // The indexed lookup above only returns known targets for an expired
      // source. Protect their copies without adding siblings to the pin.
      if (expired.has(registration)) retainedRows.add(row.id);
      if (!frame) catalog.set(row.id, { ...row, kind: "row", parentId: databaseId, retentionOnly: 1 });
      if (!frame || group) projectionGrants.set(row.id, grants.get(registration)!);
      group?.ids.push(row.id);
    }
    const scoped = yield* tx.all<{ id: string; databaseId: string; bytes: number; owned: number; usable: number; pageType: DownloadFrame["pageType"] }>(
      `SELECT s.row_scope AS id, s.database_id AS databaseId, ${sourceBytes} AS bytes,
         s.download_owned AND s.viewed_order = 0 AS owned,
         s.session = ? AND s.generation = ? AND s.position IS NOT NULL AND s.state->>'$.watermark.incarnation' = s.generation
           AND json_array_length(s.state, '$.staleDependencies') = 0 AND r.subject IS NOT NULL
           AND EXISTS (SELECT 1 FROM database_frames schema WHERE schema.selection = s.key AND schema.key = 'schema'
             AND schema.kind = 'schema' AND schema.source = s.database_id) AS usable,
         r.body->>'$.row.pageType' AS pageType
       FROM database_selections s LEFT JOIN database_frames r
         ON r.selection = s.key AND r.key = json_array('row', s.row_scope)
         AND r.kind = 'row' AND r.subject = s.row_scope AND r.source = s.database_id AND r.predecessor IS NULL
       WHERE s.row_scope IS NOT NULL AND s.owner_page IS NULL AND s.key = json_array(s.database_id, s.row_scope, NULL, NULL)`,
      [state!.session, state!.watermark.incarnation],
    );
    for (const { id, databaseId, bytes, owned, usable, pageType } of scoped) {
      // A standalone selector never adds a page to the catalog.
      rowProjectionBytes.set(id, (rowProjectionBytes.get(id) ?? 0) + bytes);
      if (owned) ownedRowProjections.add(id);
      const frame = catalog.get(id);
      if (usable && frame?.kind === "row" && frame.parentId === databaseId && bodyKind(frame) === bodyKind({ ...frame, pageType })) rowProperties.add(id);
    }
    const fileRows = JSON.stringify(active.flatMap(({ kind, id }) => (kind === "page" && rowProperties.has(id) ? [id] : [])));
    // A Files reference carries identity, not a byte grant. Use only a
    // verified manifest owner that the row inspector can read.
    for (const { id } of yield* tx.all<{ id: string }>(
      `WITH candidates AS (
         SELECT r.subject, r.selection, r.body, s.database_id, s.generation, row_number() OVER (
           PARTITION BY r.subject ORDER BY length(s.state->>'$.watermark.seq') DESC, s.state->>'$.watermark.seq' DESC, s.row_scope IS NULL DESC
         ) AS priority
         FROM json_each(?) chosen
         JOIN database_frames r ON r.kind = 'row' AND r.subject = chosen.value
         JOIN database_selections s ON s.key = r.selection AND s.session = ? AND s.generation = ? AND s.position IS NOT NULL
         LEFT JOIN sync_frames f ON f.key = 'page:' || r.subject
         WHERE s.owner_page IS NULL AND s.key = json_array(s.database_id, s.row_scope, NULL, NULL)
           AND (s.row_scope IS NULL OR s.row_scope = r.subject)
           AND s.state->>'$.watermark.incarnation' = s.generation
           AND json_array_length(s.state, '$.staleDependencies') = 0
           AND (f.key IS NULL OR (f.frame->>'kind' = 'row'
             AND coalesce(f.frame->>'pageType', 'document') = coalesce(r.body->>'$.row.pageType', 'document')
             AND (f.frame->>'parentId' = s.database_id OR (s.row_scope IS NOT NULL AND f.frame->>'parentId' IS NULL))))
       )
       SELECT DISTINCT r.subject AS id
       FROM candidates r JOIN database_frames schema ON schema.selection = r.selection AND schema.key = 'schema',
       json_each(schema.body, '$.properties') property, json_each(r.body, '$.row.values') cell,
       json_each(CASE WHEN cell.type = 'array' THEN cell.value ELSE '[]' END) file
       WHERE r.priority = 1 AND property.value->>'type' = 'file' AND cell.key = property.value->>'id'
         AND NOT EXISTS (
           SELECT 1 FROM download_assets a JOIN download_pages p USING(page_id)
           WHERE p.generation = r.generation AND p.manifest = 1 AND a.verified = 1 AND a.grant_pending = 0
             AND a.asset_id = CASE WHEN file.type = 'object' THEN file.value->>'id' END
             AND (p.page_id = r.subject OR (p.page_id = r.database_id AND EXISTS (
               SELECT 1 FROM sync_frames db WHERE db.key = 'page:' || r.database_id AND db.frame->>'kind' = 'database'
             )))
         )`,
      [fileRows, state!.session, state!.watermark.incarnation],
    ))
      missingRowFiles.add(id);
  }
  const restrictedSurfaces = new Set<string>();
  if (!locked) {
    // A referenced row can outlive the source grant behind its ink. Keep a
    // surface's existing local copy while fresh grant evidence is pending.
    for (const { page_id } of yield* tx.all<{ page_id: string }>("SELECT page_id FROM ink_sources")) {
      const page = catalog.get(page_id);
      if (!page) continue;
      const kind = bodyKind(page);
      if (kind !== "file" && kind !== "notebook" && kind !== "whiteboard") continue;
      if ((yield* inkGrant(tx, page_id))?.type === kind) continue;
      if (kind === "file") catalog.delete(page_id);
      else restrictedSurfaces.add(page_id);
    }
  }
  const dirty = locked ? new Set<string>() : yield* dirtyPages(tx, drafts);
  // Editing protects an existing copy without reporting unsent work on removal.
  if (!locked && drafts) for (const id of drafts.editing) dirty.add(id);
  if (!locked && canvases) for (const id of canvases) dirty.add(id);
  const pins = active.filter(({ kind, id }) => (kind === "page" ? catalog.has(id) : catalogSpaces.has(id)));
  const dormantExpiry = rows.reduce(
    (first, { dormant_at }) => (dormant_at === null ? first : Math.min(first, Math.min(now, dormant_at) + recentWindow)),
    Infinity,
  );
  const [values] = yield* tx.all<{ budget: number | null; grant_epoch: number }>("SELECT budget, grant_epoch FROM download_settings");
  const settings = { budget: values!.budget };
  const assets = new Map<string, DownloadAsset[]>();
  if (!locked)
    for (const row of yield* tx.all<AssetRow>("SELECT * FROM download_assets ORDER BY page_id, asset_id")) {
      const list = assets.get(row.page_id) ?? [];
      list.push(assetFromRow(row));
      assets.set(row.page_id, list);
    }
  const stored = new Map<string, DownloadPage>();
  // Surface 701 releases the marker in the same commit as a foreground
  // write. Keep the version (and reader protection), but require a new
  // verified body before reporting Ready or completing an explicit Load.
  if (!locked)
    for (const row of yield* tx.all<PageRow>(`SELECT p.page_id, cached, kind, generation, version,
    CASE WHEN kind IN ('notebook','whiteboard') AND version GLOB 'surface:*' AND body IS NOT x'01'
      THEN version ELSE wanted_version END AS wanted_version,
    body IS NOT NULL AS body_present,
    bytes, body_estimate, dependencies, required_assets, manifest, checked_at, completed_at, copy_pending, manifest_due, check_attempts, check_retry_at,
    missing_adapter, attempts, retry_at, reason, manifest_attempts, manifest_retry_at, manifest_reason,
    properties_checked_at, properties_attempts, properties_retry_at, properties_reason, properties_estimate,
    f.file_id, f.file_sha256, (${missingPdf}) AS missing_pdf FROM download_pages p LEFT JOIN file_ink_reads f ON p.kind = 'file' AND f.page_id = p.page_id AND f.incarnation = p.generation`)) {
      const requiredAssets: string[] = JSON.parse(row.required_assets);
      const originals = assets.get(row.page_id) ?? [];
      stored.set(row.page_id, {
        id: row.page_id,
        cached: !!row.cached,
        kind: row.kind,
        generation: row.generation,
        version: row.version,
        wantedVersion: row.wanted_version,
        bodyPresent: !!row.body_present,
        bodyBytes: row.kind === "database" ? (databaseBytes.get(row.page_id) ?? 0) : row.bytes,
        bodyEstimate: row.kind === "database" && !row.reason ? 0 : row.body_estimate,
        dependencies: JSON.parse(row.dependencies),
        requiredAssets,
        fileIdentityMatches:
          row.kind === "file" &&
          !!row.file_id &&
          !!row.file_sha256 &&
          requiredAssets.includes(row.file_id) &&
          originals.some((asset) => asset.id === row.file_id && asset.hash === row.file_sha256),
        manifest: !!row.manifest,
        checkedAt: row.checked_at,
        completedAt: row.completed_at,
        copyPending: !!row.copy_pending,
        manifestDue: !!row.manifest_due,
        checkAttempts: row.check_attempts,
        checkRetryAt: row.check_retry_at,
        manifestAttempts: row.manifest_attempts,
        manifestRetryAt: row.manifest_retry_at,
        manifestReason: row.manifest_reason,
        missingAdapter: !!row.missing_adapter,
        missingPdf: !!row.missing_pdf,
        attempts: row.attempts,
        retryAt: row.retry_at,
        reason: row.reason,
        assets: originals,
        properties: {
          checkedAt: row.properties_checked_at,
          attempts: row.properties_attempts,
          retryAt: row.properties_retry_at,
          reason: row.properties_reason,
          estimate: row.properties_estimate,
        },
      });
    }
  return {
    now,
    projectionGrants,
    databaseRows,
    databaseBytes,
    rowProperties,
    parentRowProperties,
    missingRowFiles,
    rowProjectionBytes,
    ownedRowProjections,
    retainedRows,
    restrictedSurfaces,
    catalog,
    catalogSpaces,
    pins,
    visits,
    stored,
    dirty,
    settings,
    readers,
    session: state?.session,
    generation: state?.watermark.incarnation ?? "",
    blocked,
    locked,
    normalizeVisits,
    grantEpoch: values!.grant_epoch,
    dormantExpiry,
  };
}

export function* ensurePage(tx: WriteTransaction, page: DownloadFrame, generation: string): Task<void> {
  yield* fence(tx, generation, page.id);
  yield* tx.run({ table: "download_pages", key: page.id }, "INSERT OR IGNORE INTO download_pages(page_id, kind, generation) VALUES (?, ?, ?)", [
    page.id,
    bodyKind(page),
    generation,
  ]);
}

export function* reconcileDormantPins(tx: WriteTransaction, now: number): Task<void> {
  const cutoff = now - recentWindow;
  yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins WHERE dormant_at <= ?", [cutoff]);
  yield* tx.run(
    { table: "download_pins" },
    `UPDATE download_pins SET dormant_at = NULL
    WHERE dormant_at IS NOT NULL AND EXISTS (SELECT 1 FROM sync_frames WHERE key = kind || ':' || id)`,
  );
}

export function* downloadGate(tx: ReadTransaction) {
  const state = yield* readCatalogState(tx);
  return JSON.stringify([state?.session, state?.watermark.incarnation, state?.reset, yield* isLocked(tx)]);
}
