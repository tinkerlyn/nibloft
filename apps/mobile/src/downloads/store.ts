import type { ReadTransaction, Task, WriteTransaction } from "../storage";
import { readCatalogState, readFrames } from "../sync/catalog";
import type { SpaceFrame } from "../sync/types";
import {
  recentWindow,
  bodyKind,
  type DownloadAsset,
  type DownloadFrame,
  type DownloadPage,
  type PlanningInput,
  type Reason,
  type Selection,
  type Settings,
} from "./model";

const changedGeneration = ["generation_changed", "incarnation_changed", "mobile_generation_changed", "commands_reset"];
export const unknownGeneration = (reason: string | null | undefined) => !!reason && changedGeneration.includes(reason);
export const readableGeneration = `coalesce(c.reset, '') NOT IN (${changedGeneration.map((reason) => "'" + reason + "'").join(", ")})`;

// Most rows have no catalog frame. Only the current source database projection can
// stand in for one. Related labels and linked views do not grant access to a body.
// Start with the small selection table so each lookup can use database_frame_subject.
export const readableRows = `FROM database_selections s
  JOIN sync_catalog current ON current.singleton = 1 AND current.reset IS NULL
    AND current.session = s.session AND current.watermark->>'incarnation' = s.generation
  JOIN sync_frames db ON db.key = 'page:' || s.database_id AND db.frame->>'kind' = 'database'
  CROSS JOIN database_frames r ON r.selection = s.key AND r.kind = 'row'
  WHERE s.state IS NOT NULL AND s.owner_page IS NULL AND s.row_scope IS NULL`;

export function* hasDownloadTarget(tx: ReadTransaction, { kind, id }: Selection): Task<boolean> {
  if ((yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", [kind + ":" + id])).length) return true;
  return kind === "page" && (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? LIMIT 1`, [id])).length > 0;
}

export class DownloadFenced extends Error {}

type PageRow = {
  page_id: string;
  kind: DownloadPage["kind"];
  generation: string;
  version: string | null;
  wanted_version: string | null;
  bytes: number;
  body_estimate: number;
  dependencies: string;
  required_assets: string;
  manifest: number;
  checked_at: number | null;
  manifest_due: number;
  check_attempts: number;
  check_retry_at: number;
  attempts: number;
  retry_at: number;
  reason: Reason | null;
  manifest_attempts: number;
  manifest_retry_at: number;
  manifest_reason: Reason | null;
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
export function* fence(tx: ReadTransaction, generation?: string, pageId?: string): Task<void> {
  if (yield* isLocked(tx)) throw new DownloadFenced();
  if (generation === undefined) return;
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || catalog.watermark.incarnation !== generation) throw new DownloadFenced();
  if (pageId && !(yield* hasDownloadTarget(tx, { kind: "page", id: pageId }))) throw new DownloadFenced();
}

export function* seedVisits(tx: WriteTransaction, now: number): Task<void> {
  yield* tx.run(
    { table: "download_visits" },
    `INSERT INTO download_visits(page_id, opened_at)
     SELECT json_extract(frame, '$.pageId'), min(?, CAST(unixepoch(json_extract(frame, '$.visitedAt'), 'subsec') * 1000 AS INTEGER))
     FROM sync_frames WHERE key >= 'recent:' AND key < ('recent' || char(59))
     ON CONFLICT(page_id) DO UPDATE SET opened_at = excluded.opened_at, removed = 0, budget_evicted = 0
     WHERE excluded.opened_at > min(download_visits.opened_at, ?)`,
    [now, now],
  );
}

const dirtyQuery = `SELECT page_id AS id FROM document_updates WHERE origin = 'local' AND acknowledged = 0
 UNION SELECT json_extract(command, '$.payload.id') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.databaseId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.source.pageId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.source.rowId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.source.databaseId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.parentId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT json_extract(command, '$.payload.newParentId') FROM sync_outbox WHERE state <> 'applied'
 UNION SELECT owner FROM replica_blob_owners o JOIN replica_blob_holds h USING(hash) WHERE h.reason = 'pending_upload' AND owner NOT LIKE 'download:%'
 UNION SELECT substr(owner, 10) FROM replica_blob_owners o JOIN replica_blob_holds h USING(hash) WHERE h.reason = 'pending_upload' AND owner LIKE 'download:%'
 UNION SELECT a.page_id FROM download_assets a JOIN replica_blob_holds h USING(hash) WHERE h.reason = 'pending_upload'`;

export function* dirtyPages(tx: ReadTransaction): Task<Set<string>> {
  return new Set((yield* tx.all<{ id: string | null }>(dirtyQuery)).flatMap(({ id }) => (id === null ? [] : [id])));
}

export type DownloadData = PlanningInput & {
  catalogSpaces: Map<string, SpaceFrame>;
  settings: Settings;
  blocked: boolean;
  locked: boolean;
  normalizeVisits: boolean;
  grantEpoch: number;
};
export function* readData(tx: ReadTransaction, now: number): Task<DownloadData> {
  const state = yield* readCatalogState(tx);
  const locked = !state || unknownGeneration(state.reset) || (yield* isLocked(tx));
  const blocked = locked || !!state?.reset;
  const catalog = new Map<string, DownloadFrame>();
  const catalogSpaces = new Map<string, SpaceFrame>();
  const visitRows = yield* tx.all<{ page_id: string; opened_at: number; removed: number; budget_evicted: number }>("SELECT * FROM download_visits");
  const normalizeVisits = visitRows.some(({ opened_at }) => opened_at > now);
  const visits = new Map(
    visitRows.map((row) => [row.page_id, { at: Math.min(now, row.opened_at), removed: !!row.removed, budgetEvicted: !!row.budget_evicted }]),
  );
  for (const frame of locked ? [] : yield* readFrames(tx)) {
    if (frame.type === "page") catalog.set(frame.id, frame);
    else if (frame.type === "space") catalogSpaces.set(frame.id, frame);
    else if (frame.type === "recent" && !visits.has(frame.pageId))
      visits.set(frame.pageId, { at: Math.min(now, Date.parse(frame.visitedAt)), removed: false, budgetEvicted: false });
  }
  // Include only rows opened or pinned on this device. A space pin must not
  // materialize every body in a large database.
  if (!blocked) {
    const rows = yield* tx.all<DownloadFrame>(
      `SELECT r.subject AS id, 'row' AS kind, r.body->>'$.row.pageType' AS pageType,
              r.body->>'$.row.title' AS title, db.frame->>'workspaceId' AS workspaceId
       ${readableRows} AND r.subject IN (
         SELECT page_id FROM download_visits UNION SELECT id FROM download_pins WHERE kind = 'page'
       )`,
    );
    for (const row of rows) if (!catalog.has(row.id)) catalog.set(row.id, row);
  }
  const dirty = locked ? new Set<string>() : yield* dirtyPages(tx);
  const rows = yield* tx.all<Selection & { dormant_at: number | null }>("SELECT kind, id, dormant_at FROM download_pins ORDER BY kind DESC, id");
  const pins = rows.filter(
    ({ kind, id, dormant_at }) =>
      (dormant_at === null || Math.min(now, dormant_at) + recentWindow > now) && (kind === "page" ? catalog.has(id) : catalogSpaces.has(id)),
  );
  const dormantExpiry = rows.reduce(
    (first, { dormant_at }) => (dormant_at === null ? first : Math.min(first, Math.min(now, dormant_at) + recentWindow)),
    Infinity,
  );
  const [values] = yield* tx.all<{ automatic: number; wifi: number; budget: number | null; grant_epoch: number }>(
    "SELECT automatic, wifi, budget, grant_epoch FROM download_settings",
  );
  const settings = { automatic: !!values!.automatic, wifiOnly: !!values!.wifi, budget: values!.budget };
  const assets = new Map<string, DownloadAsset[]>();
  if (!locked)
    for (const row of yield* tx.all<AssetRow>("SELECT * FROM download_assets ORDER BY page_id, asset_id")) {
      const list = assets.get(row.page_id) ?? [];
      list.push(assetFromRow(row));
      assets.set(row.page_id, list);
    }
  const stored = new Map<string, DownloadPage>();
  if (!locked)
    for (const row of yield* tx.all<PageRow>(`SELECT page_id, kind, generation, version, wanted_version, bytes, body_estimate, dependencies, required_assets,
    manifest, checked_at, manifest_due, check_attempts, check_retry_at, attempts, retry_at, reason, manifest_attempts, manifest_retry_at, manifest_reason FROM download_pages`)) {
      stored.set(row.page_id, {
        id: row.page_id,
        kind: row.kind,
        generation: row.generation,
        version: row.version,
        wantedVersion: row.wanted_version,
        bodyBytes: row.bytes,
        bodyEstimate: row.body_estimate,
        dependencies: JSON.parse(row.dependencies),
        requiredAssets: JSON.parse(row.required_assets),
        manifest: !!row.manifest,
        checkedAt: row.checked_at,
        manifestDue: !!row.manifest_due,
        checkAttempts: row.check_attempts,
        checkRetryAt: row.check_retry_at,
        manifestAttempts: row.manifest_attempts,
        manifestRetryAt: row.manifest_retry_at,
        manifestReason: row.manifest_reason,
        attempts: row.attempts,
        retryAt: row.retry_at,
        reason: row.reason,
        assets: assets.get(row.page_id) ?? [],
      });
    }
  return {
    now,
    catalog,
    catalogSpaces,
    pins,
    visits,
    stored,
    dirty,
    settings,
    automatic: settings.automatic,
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
  return JSON.stringify([state?.watermark.incarnation, state?.reset, yield* isLocked(tx)]);
}
