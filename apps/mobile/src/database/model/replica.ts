import { propertyCommandSql } from "../schema/definition";
import { capturePropertyRevisions, retainedPropertyRevisions, type OpenPropertyRevisionReader, type PropertyRevisions } from "../schema/projection";
import { MOBILE_COMMAND_RETENTION_MS } from "../../reuse/contracts";
import { viewCommandSql, viewScopeSql, type ViewRevisions } from "../view-config/command";
import { canConfigureViews, capturedViewRevisions, storedViews } from "../view-config/projection";
import { ConnectionError, isTerminal } from "../../connection/errors";
import {
  mobileDatabaseFrameKey,
  mobileDatabaseRowOrder,
  type DatabaseViewInfo,
  type MobileDatabaseChange,
  type MobileDatabaseCursor,
  type MobileDatabaseFrame,
  type MobileDatabasePage,
} from "../../reuse/database";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import { clearDatabaseProjections, clearSelection, framesTable, purgeDatabasePage, receiptTable, revokeDatabaseGrants, unavailableSelectionKey } from "./purge";
import { sameCell } from "./overlay";
import { compareDatabaseWatermark, invalidProjection, selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport, RowFrame } from "./types";

export const pageSize = 128;
const maxSelections = 16;
const maxProjectionBytes = 16 * 1024 * 1024;
const maxAccountBytes = 64 * 1024 * 1024;
const maxChanges = 24_000;
const maxPages = 256;
const selectTable = { table: "database_selections" };
export const layoutSelectionKey = (key: string) => JSON.stringify(["layout", key]);

type Environment = Pick<MobileDatabasePage, "watermark" | "evaluatorRevision" | "locale" | "timeZone" | "evaluatedAt" | "staleDependencies"> & {
  viewRevisions?: ViewRevisions;
  propertyRevisions?: PropertyRevisions;
};
type StateRow = {
  key: string;
  registration: number;
  position: string | null;
  generation: string | null;
  session: string | null;
  state: string | null;
  fence: number;
};
export type ProjectionState = StateRow & { environment: Environment | null; cursor: MobileDatabaseCursor | undefined };
type FrameRow = { key: string; kind: string; subject: string; source: string; predecessor: string | null; body: string; bytes: number };
export type RowLink = { id: string; after: string | null };
type Batch = { environment: Environment; cursor: MobileDatabaseCursor; replace: boolean; changes: Map<string, MobileDatabaseChange>; settled: readonly string[] };

const encoder = new TextEncoder();
const lostSession = (error: ConnectionError) => isTerminal(error) || error.details.status === 401;
const commands = "json_extract(command, '$.type') IN ('row.create', 'row.setCells')";
// Property definitions belong to the unscoped source database and carry no view owner.
const definitionCommandSql = `(${viewCommandSql} OR ${propertyCommandSql})`;
const DB = "json_extract(sync_outbox.command, '$.payload.databaseId')";
const ROW = "json_extract(sync_outbox.command, '$.payload.id')";

export function* projectionState(tx: ReadTransaction, key: string): Task<ProjectionState | undefined> {
  const [row] = yield* tx.all<StateRow>("SELECT key, registration, position, generation, session, state, fence FROM database_selections WHERE key = ?", [key]);
  return (
    row && {
      ...row,
      environment: row.state ? (JSON.parse(row.state) as Environment) : null,
      cursor: row.generation && row.position ? { stream: "database", generation: row.generation, position: row.position } : undefined,
    }
  );
}

export function* readableProjection(tx: ReadTransaction, key: string): Task<ProjectionState | undefined> {
  if (yield* recoveryLocked(tx)) return;
  const state = yield* projectionState(tx, key);
  if (!state?.environment) return;
  const catalog = yield* readCatalogState(tx);
  if (catalog && (catalog.reset || catalog.session !== state.session || catalog.watermark.incarnation !== state.generation)) return;
  return state;
}

export function* frameBodies(tx: ReadTransaction, key: string, ids: readonly string[]): Task<MobileDatabaseFrame[]> {
  if (!ids.length) return [];
  const rows = yield* tx.all<{ body: string }>("SELECT body FROM database_frames WHERE selection = ? AND key IN (SELECT value FROM json_each(?))", [
    key,
    JSON.stringify(ids),
  ]);
  return rows.map(({ body }) => JSON.parse(body) as MobileDatabaseFrame);
}

export function* rowLinks(tx: ReadTransaction, key: string): Task<RowLink[]> {
  return yield* tx.all<RowLink>("SELECT subject AS id, predecessor AS after FROM database_frames WHERE selection = ? AND kind = 'row'", [key]);
}

export function manualRowIds(links: readonly RowLink[]): string[] {
  try {
    return mobileDatabaseRowOrder(links, ({ id }) => id).map(({ id }) => id);
  } catch {
    throw invalidProjection();
  }
}

export const frameKey = (kind: "row" | "view" | "relatedSchema" | "person", id: string) => JSON.stringify([kind, id]);
export const relatedKey = (db: string, row: string) => JSON.stringify(["relatedRow", db, row]);

function connectionFrame(selection: DatabaseSelection, key: string, frame: MobileDatabaseFrame): FrameRow {
  let predecessor: string | null = null;
  let source = selection.databaseId;
  let subject = source;
  switch (frame.type) {
    case "schema":
      if (
        frame.databaseId !== source ||
        (frame.linked?.pageId ?? null) !== (selection.owner?.pageId ?? null) ||
        (frame.linked?.blockId ?? null) !== (selection.owner?.blockId ?? null)
      )
        throw invalidProjection();
      break;
    case "row":
      subject = frame.row.id;
      predecessor = frame.after;
      if (selection.rowId && (selection.rowId !== subject || predecessor !== null)) throw invalidProjection();
      break;
    case "view":
      if (selection.rowId) throw invalidProjection();
      subject = frame.view.id;
      break;
    case "relatedSchema":
      source = frame.databaseId;
      subject = source;
      break;
    case "relatedRow":
      source = frame.databaseId;
      subject = frame.raw.id;
      if (frame.label.databaseId !== source) throw invalidProjection();
      break;
    case "person":
      subject = frame.id;
      break;
  }
  const body = JSON.stringify(frame);
  return { key, kind: frame.type, subject, source, predecessor, body, bytes: encoder.encode(body).length };
}

type SettledReceipt = { id: string; view: number };

function* settledReceipts(tx: ReadTransaction, selection: DatabaseSelection, state: ProjectionState, session: string): Task<SettledReceipt[]> {
  return yield* tx.all<SettledReceipt>(
    `SELECT id, ${viewCommandSql} AS view FROM sync_outbox
      WHERE ((${commands} AND ${DB} = ? AND (? IS NULL OR ${ROW} = ?)) OR (${definitionCommandSql} AND ${viewScopeSql} = ?))
      AND (state = 'applied' OR receipt_visible = 1)
      AND (? IS NULL OR generation = ?) AND session = ?
      AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?)`,
    [selection.databaseId, selection.rowId ?? null, selection.rowId ?? null, state.key, state.generation, state.generation, session, state.key],
  );
}

function* hasUncoveredAppliedDefinition(tx: ReadTransaction, key: string, generation: string, session: string): Task<boolean> {
  const [uncovered] = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE ${definitionCommandSql} AND ${viewScopeSql} = ? AND generation = ? AND session = ?
     AND state = 'applied' AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) LIMIT 1`,
    [key, generation, session, key],
  );
  return !!uncovered;
}

const uncoveredReceipt = `EXISTS (
  SELECT 1 FROM database_selections AS s WHERE
  ((${commands} AND s.database_id = ${DB} AND (s.row_scope IS NULL OR s.row_scope = ${ROW})) OR (${definitionCommandSql} AND s.key = ${viewScopeSql}))
  AND s.state IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM database_receipt_coverage WHERE selection = s.key AND receipt = sync_outbox.id
  )
)`;

function* discardUnusedApplied(tx: WriteTransaction, selection: DatabaseSelection): Task<void> {
  const match = `((${commands} AND ${DB} = ? AND (? IS NULL OR ${ROW} = ?)) OR (${definitionCommandSql} AND ${viewScopeSql} = ?)) AND NOT ${uncoveredReceipt}`;
  const args = [selection.databaseId, selection.rowId ?? null, selection.rowId ?? null, selectionKey(selection)];
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE state = 'applied' AND ${match}`, args);
  yield* tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox SET receipt_visible = 0 WHERE receipt_visible = 1 AND state = 'not_sent' AND ${match}`, args);
}

type PendingDefinitionReceipt = { id: string; wire: string; target: string };

function* pendingDefinitionReceipts(tx: ReadTransaction, state: ProjectionState, session: string): Task<PendingDefinitionReceipt[]> {
  return yield* tx.all<PendingDefinitionReceipt>(
    `SELECT id, wire_command->>'id' AS wire, ${ROW} AS target FROM sync_outbox
     WHERE ${definitionCommandSql} AND ${viewScopeSql} = ? AND generation = ? AND session = ?
       AND state = 'sent' AND receipt IS NULL AND wire_command IS NOT NULL ORDER BY sequence LIMIT 16`,
    [state.key, state.generation, session],
  );
}

function* recoverDefinitionReceipts(tx: WriteTransaction, state: ProjectionState, pending: PendingDefinitionReceipt[], settled: readonly string[]): Task<void> {
  const found = new Set(settled);
  const scope = selectionFromKey(state.key);
  for (const { id, wire, target } of pending) {
    if (!found.has(wire)) continue;
    const change = { table: "sync_outbox", key: JSON.stringify(["database-view", state.key]) };
    const result = yield* tx.run(change,
      `DELETE FROM sync_outbox WHERE id = ? AND session = ? AND generation = ? AND state = 'sent' AND wire_command->>'id' = ?`,
      [id, state.session, state.generation, wire]);
    if (result.changes) {
      const issuedAt = Number.parseInt(wire.replaceAll("-", "").slice(0, 12), 16);
      yield* tx.run({ table: "sync_command_proofs" }, "INSERT OR REPLACE INTO sync_command_proofs (id, wire_id, generation, session, target_id, scope_id, adopted_bases, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [id, wire, state.generation, state.session, target, scope.databaseId, null, issuedAt + MOBILE_COMMAND_RETENTION_MS]);
    }
  }
}

function* coverReceipts(tx: WriteTransaction, key: string, receipts: readonly SettledReceipt[]): Task<void> {
  if (!receipts.length) return;
  const ids = JSON.stringify(receipts.map(({ id }) => id));
  const viewChange = receipts.some(({ view }) => view) ? JSON.stringify(["database-view", key]) : undefined;
  yield* tx.run(
    receiptTable,
    `INSERT OR IGNORE INTO database_receipt_coverage SELECT ?, id FROM sync_outbox
     WHERE id IN (SELECT value FROM json_each(?)) AND (state = 'applied' OR receipt_visible = 1)`,
    [key, ids],
  );
  yield* tx.run(
    { table: "sync_outbox", key: viewChange },
    `DELETE FROM sync_outbox WHERE id IN (SELECT value FROM json_each(?)) AND state = 'applied' AND NOT ${uncoveredReceipt}`,
    [ids],
  );
  yield* tx.run(
    { table: "sync_outbox" },
    `UPDATE sync_outbox SET receipt_visible = 0 WHERE id IN (SELECT value FROM json_each(?)) AND state = 'not_sent' AND NOT ${uncoveredReceipt}`,
    [ids],
  );
}

function chunk<T>(input: readonly T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < input.length; i += size) pages.push(input.slice(i, i + size));
  return pages;
}

function changeKey(key: string, sources: string[], structural = false, fields?: Record<string, string[]>): string {
  return JSON.stringify([key, sources, structural, fields]);
}

function changedRowFields(old: string, next: string): string[] {
  const prior = JSON.parse(old) as RowFrame;
  const frame = JSON.parse(next) as RowFrame;
  const fields = new Set([...Object.keys(prior.row.values), ...Object.keys(frame.row.values), ...Object.keys(prior.computed), ...Object.keys(frame.computed)]);
  const changed = [...fields].filter(
    (id) =>
      JSON.stringify(prior.row.values[id]) !== JSON.stringify(frame.row.values[id]) ||
      JSON.stringify(prior.computed[id]) !== JSON.stringify(frame.computed[id]),
  );
  if (prior.row.title !== frame.row.title) changed.push("$title");
  if (prior.row.pageType !== frame.row.pageType) changed.push("$pageType");
  return changed;
}

function* unchangedNonViewFrames(tx: ReadTransaction, key: string, frames: readonly FrameRow[]): Task<boolean> {
  const next = frames.filter(({ kind }) => kind !== "view");
  const [previous] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM database_frames WHERE selection = ? AND kind <> 'view'", [key]);
  if (previous?.count !== next.length) return false;
  for (const part of chunk(next, pageSize)) {
    const [changed] = yield* tx.all(
      `SELECT 1 FROM json_each(?) AS next LEFT JOIN database_frames AS prior
       ON prior.selection = ? AND prior.key = next.value->>'key'
       WHERE prior.body IS NOT (next.value->>'body') LIMIT 1`,
      [JSON.stringify(part.map(({ key, body }) => ({ key, body }))), key],
    );
    if (changed) return false;
  }
  return true;
}

function* putBatch(tx: WriteTransaction, selection: DatabaseSelection, key: string, batch: Batch, viewReceiptsOnly: boolean): Task<void> {
  const removals: string[] = [];
  let frames: FrameRow[] = [];
  for (const operation of batch.changes.values()) {
    if (operation.op === "remove") removals.push(operation.key);
    else frames.push(connectionFrame(selection, operation.key, operation.frame));
  }
  let replaceFrames = batch.replace;
  // A fresh snapshot covers view receipts. Keep unchanged stored rows and their cached
  // evaluation when the only frame difference is view metadata.
  if (replaceFrames && viewReceiptsOnly && (yield* unchangedNonViewFrames(tx, key, frames))) {
    const existing = yield* tx.all<Pick<FrameRow, "key" | "body">>("SELECT key, body FROM database_frames WHERE selection = ? AND kind = 'view'", [key]);
    const oldViews = new Map(existing.map(({ key, body }) => [key, body]));
    const nextViews = frames.filter(({ kind }) => kind === "view");
    const present = new Set(nextViews.map(({ key }) => key));
    removals.push(...existing.flatMap(({ key }) => present.has(key) ? [] : [key]));
    frames = nextViews.filter(({ key, body }) => oldViews.get(key) !== body);
    replaceFrames = false;
  }
  const oldRows = replaceFrames
    ? []
    : yield* tx.all<Pick<FrameRow, "key" | "subject" | "predecessor" | "kind" | "source" | "body">>(
        `SELECT key, subject, predecessor, kind, source, body FROM database_frames
     WHERE selection = ? AND kind IN ('row', 'relatedRow', 'relatedSchema') AND key IN (SELECT value FROM json_each(?))`,
        [key, JSON.stringify([...removals, ...frames.map(({ key }) => key)])],
      );
  const removed = new Set(removals);
  const old = new Map(oldRows.map((row) => [row.key, row]));

  if (replaceFrames) {
    yield* tx.run({ table: framesTable, key: changeKey(key, []) }, "DELETE FROM database_frames WHERE selection = ?", [key]);
  } else if (removals.length) {
    yield* tx.run(
      {
        table: framesTable,
        key: changeKey(
          key,
          removals,
          oldRows.some((row) => row.kind === "row" && removed.has(row.key)),
        ),
      },
      "DELETE FROM database_frames WHERE selection = ? AND key IN (SELECT value FROM json_each(?))",
      [key, JSON.stringify(removals)],
    );
    for (const row of oldRows) {
      // A source-row removal is authoritative for the database, including linked placements.
      if (row.kind === "row" && removed.has(row.key)) yield* purgeDatabasePage(tx, row.subject, key);
    }
  }
  for (const batch of chunk(frames, pageSize)) {
    yield* tx.run(
      {
        table: framesTable,
        key: changeKey(
          key,
          batch.map(({ key }) => key),
          batch.some((row) => row.kind === "row" && (!old.has(row.key) || old.get(row.key)?.predecessor !== row.predecessor)),
          Object.fromEntries(
            batch.flatMap((row) => {
              const previous = old.get(row.key);
              return row.kind === "row" && previous ? [[row.subject, changedRowFields(previous.body, row.body)]] : [];
            }),
          ),
        ),
      },
      `INSERT INTO database_frames(selection, key, kind, subject, source, predecessor, body, bytes)
       SELECT ?, value->>'key', value->>'kind', value->>'subject', value->>'source', value->>'predecessor', value->>'body', value->>'bytes'
       FROM json_each(?) WHERE true
       ON CONFLICT(selection, key) DO UPDATE SET kind = excluded.kind, subject = excluded.subject,
         source = excluded.source, predecessor = excluded.predecessor, body = excluded.body, bytes = excluded.bytes`,
      [key, JSON.stringify(batch)],
    );
  }
  if (
    replaceFrames ||
    oldRows.some((row) => row.kind === "row" && removed.has(row.key)) ||
    frames.some((row) => row.kind === "row" && (old.get(row.key)?.predecessor !== row.predecessor || !old.has(row.key)))
  ) {
    const rows = yield* rowLinks(tx, key);
    manualRowIds(rows);
    if (selection.rowId && rows.length !== 1) throw invalidProjection();
  }
  if (batch.replace) {
    // A grant reset does not identify which rows lost access. Once a full
    // scoped replacement is known, strip server values for its missing rows.
    yield* tx.run(
      { table: "sync_outbox" },
      `UPDATE sync_outbox SET base_values = '{}', review_values = '{}', receipt = NULL, receipt_visible = 0
       WHERE ${commands} AND ${DB} = ? AND (? IS NULL OR ${ROW} = ?)
         AND NOT EXISTS (SELECT 1 FROM database_frames WHERE selection = ? AND kind = 'row' AND subject = ${ROW})
         AND NOT EXISTS (SELECT 1 FROM sync_outbox AS creates WHERE
           json_extract(creates.command, '$.type') = 'row.create'
           AND json_extract(creates.command, '$.payload.id') = ${ROW}
           AND creates.state IN ('queued', 'sent', 'applied'))`,
      [selection.databaseId, selection.rowId ?? null, selection.rowId ?? null, key],
    );
  }
  const [size] = yield* tx.all<{ local: number; total: number }>(
    "SELECT bytes AS local, (SELECT sum(bytes) FROM database_selections) AS total FROM database_selections WHERE key = ?",
    [key],
  );
  if (size!.local > maxProjectionBytes || size!.total > maxAccountBytes) throw new RangeError("Database storage limit exceeded.");
  const [schema] = yield* tx.all("SELECT 1 FROM database_frames WHERE selection = ? AND key = 'schema'", [key]);
  if (!schema) throw invalidProjection();
}

async function pullPages(
  transport: DatabaseTransport,
  selection: DatabaseSelection,
  session: string,
  signal: AbortSignal,
  start?: MobileDatabaseCursor,
  pendingCommands?: readonly string[],
): Promise<Batch> {
  const mode = start ? "changes" : "projection";
  let cursor = start;
  let bytes = 0;
  let batch: Batch | undefined;
  const visited = new Set<string>();
  for (let i = 0; i < maxPages; i++) {
    const page = await transport.page(selection, mode, session, cursor, signal, pendingCommands);
    if (signal.aborted) throw new ConnectionError("cancelled");
    if (page.cursor.generation !== page.watermark.incarnation || (start && start.generation !== page.cursor.generation)) throw invalidProjection();
    const { evaluatorRevision, locale, timeZone, evaluatedAt, watermark } = page;
    const replace = mode === "projection" || page.replace === true;
    if (batch) {
      const first = batch.environment;
      if (
        compareDatabaseWatermark(first.watermark, watermark) !== 0 ||
        first.evaluatorRevision !== evaluatorRevision ||
        first.locale !== locale ||
        first.timeZone !== timeZone ||
        first.evaluatedAt !== evaluatedAt ||
        batch.replace !== replace
      )
        throw invalidProjection();
    } else {
      batch = {
        cursor: page.cursor,
        replace,
        changes: new Map(),
        settled: [],
        environment: { evaluatorRevision, locale, timeZone, evaluatedAt, watermark, staleDependencies: [] },
      };
    }
    if (visited.has(page.cursor.position) || (page.cursor.position === start?.position && (page.more || page.changes.length))) throw invalidProjection();
    visited.add(page.cursor.position);
    batch.cursor = page.cursor;
    batch.environment.staleDependencies = [...new Set([...batch.environment.staleDependencies, ...page.staleDependencies])];
    for (const change of page.changes) {
      if (
        batch.changes.has(change.key) ||
        (change.op === "upsert" && mobileDatabaseFrameKey(change.frame) !== change.key) ||
        (replace && change.op === "remove")
      )
        throw invalidProjection();
      batch.changes.set(change.key, change);
      bytes += encoder.encode(JSON.stringify(change)).length;
    }
    if (bytes > maxProjectionBytes || batch.changes.size > maxChanges) throw new RangeError("Database projection exceeds the device limit.");
    if (!page.more) {
      if (page.settledCommands?.some((id) => !pendingCommands?.includes(id))) throw invalidProjection();
      batch.settled = page.settledCommands ?? [];
      return batch;
    }
    cursor = page.cursor;
  }
  throw invalidProjection();
}

async function captureRevisions(
  transport: DatabaseTransport,
  selection: DatabaseSelection,
  session: string,
  signal: AbortSignal,
  batch: Batch,
  previous: { schema?: Extract<MobileDatabaseFrame, { type: "schema" }>; views: DatabaseViewInfo[]; revisions?: ViewRevisions },
  renew: boolean,
): Promise<void> {
  if (!transport.supportsViews?.() || !transport.viewRevisions || selection.rowId) return;
  const schemaChange = batch.changes.get("schema");
  const schema = schemaChange?.op === "upsert" && schemaChange.frame.type === "schema" ? schemaChange.frame : previous.schema;
  if (!schema || !canConfigureViews(selection, schema) || schema.linked?.inherited) return;
  const prior = new Map(previous.views.map((view) => [view.id, view]));
  const views = batch.replace ? new Map<string, DatabaseViewInfo>() : new Map(prior);
  for (const [key, change] of batch.changes) {
    if (change.op === "upsert" && change.frame.type === "view") {
      views.set(change.frame.view.id, change.frame.view);
    } else if (change.op === "remove" && key.startsWith('["view",')) {
      views.delete((JSON.parse(key) as [string, string])[1]);
    }
  }
  const captured: ViewRevisions = Object.create(null);
  for (const part of chunk([...views.values()], 4)) {
    await Promise.all(part.map(async (view) => {
      const old = previous.revisions?.[view.id];
      if (!renew && old && sameCell(prior.get(view.id), view)) {
        captured[view.id] = old;
        return;
      }
      try {
        const observation = await transport.viewRevisions!({ id: view.id, databaseId: selection.databaseId, owner: selection.owner }, session, signal);
        if (observation.id === view.id && observation.incarnation === batch.environment.watermark.incarnation) {
          const revisions = capturedViewRevisions(view, observation.fields);
          if (revisions) captured[view.id] = revisions;
        }
      } catch (error) {
        if (signal.aborted || (error instanceof ConnectionError && lostSession(error))) throw error;
        // A disappearing view or an unsupported revision read leaves its edit for review.
      }
    }));
  }
  batch.environment.viewRevisions = captured;
}

function sameReadBase(current: ProjectionState | undefined, previous: ProjectionState): boolean {
  return Boolean(
    current &&
    current.registration === previous.registration &&
    current.fence === previous.fence &&
    current.position === previous.position &&
    current.state === previous.state &&
    current.generation === previous.generation &&
    current.session === previous.session,
  );
}

export function selectionFromKey(key: string): DatabaseSelection {
  const [databaseId, rowId, pageId, blockId] = JSON.parse(key) as [string, string | null, string | null, string | null];
  return rowId ? { databaseId, rowId } : pageId && blockId ? { databaseId, owner: { pageId, blockId } } : { databaseId };
}

function* deleteSelection(tx: WriteTransaction, key: string): Task<void> {
  yield* tx.run({ ...selectTable, key: unavailableSelectionKey(key) }, "DELETE FROM database_selections WHERE key = ?", [key]);
  yield* discardUnusedApplied(tx, selectionFromKey(key));
}

function* trimViewingSelections(tx: WriteTransaction, active: readonly string[]): Task<string[]> {
  const [count] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM database_selections WHERE state IS NOT NULL");
  const excess = count!.count - maxSelections;
  if (excess <= 0) return [];
  // Page and space download pins protect the source, including scoped or linked copies.
  const removed = yield* tx.all<{ key: string }>(
    `SELECT s.key FROM database_selections s
       WHERE s.state IS NOT NULL AND s.key NOT IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM sync_outbox WHERE ((${commands} AND ${DB} = s.database_id) OR (${definitionCommandSql} AND ${viewScopeSql} = s.key)) AND state IN ('queued', 'sent', 'not_sent', 'applied'))
         AND NOT EXISTS (SELECT 1 FROM download_pins p WHERE p.dormant_at IS NULL AND (
           (p.kind = 'page' AND (p.id IN (s.database_id, s.owner_page, s.row_scope) OR
             (s.owner_page IS NULL AND s.row_scope IS NULL AND EXISTS (
               SELECT 1 FROM database_frames r WHERE r.selection = s.key AND r.kind = 'row' AND r.subject = p.id
             )))) OR
           (p.kind = 'space' AND EXISTS (SELECT 1 FROM sync_frames f
             WHERE f.key IN ('page:' || s.database_id, 'page:' || s.owner_page, 'page:' || s.row_scope)
               AND json_extract(f.frame, '$.workspaceId') = p.id))))
       ORDER BY s.viewed_order, s.registration LIMIT ?`,
    [JSON.stringify(active), excess],
  );
  for (const { key } of removed) yield* deleteSelection(tx, key);
  return removed.map(({ key }) => key);
}

export class DatabaseReplica {
  constructor(
    readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly openPropertyRevisionReader?: () => OpenPropertyRevisionReader | undefined,
  ) {}

  async follow(selection: DatabaseSelection): Promise<void> {
    const key = selectionKey(selection);
    await this.replica.write(function* (tx) {
      if (yield* recoveryLocked(tx)) throw new Error("Finish account recovery before following a database.");
      if (yield* projectionState(tx, key)) return;
      const [count] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM database_selections");
      if (count!.count >= maxSelections) throw new RangeError("Too many databases are kept offline.");
      yield* tx.run({ ...selectTable, key }, "INSERT INTO database_selections(key, database_id, owner_page, row_scope) VALUES (?, ?, ?, ?)", [
        key,
        selection.databaseId,
        selection.owner?.pageId ?? null,
        selection.rowId ?? null,
      ]);
    });
  }

  async followForViewing(selection: DatabaseSelection): Promise<void> {
    const key = selectionKey(selection);
    return this.replica.write(function* (tx) {
      if (yield* recoveryLocked(tx)) throw new Error("Finish account recovery before following a database.");
      const exists = yield* projectionState(tx, key);
      const [order] = yield* tx.all<{ next: number }>("SELECT coalesce(max(viewed_order), 0) + 1 AS next FROM database_selections");
      // A new registration borrows a slot until it has a readable projection.
      if (exists) yield* tx.run({ ...selectTable, key }, "UPDATE database_selections SET viewed_order = ? WHERE key = ?", [order!.next, key]);
      else
        yield* tx.run(
          { ...selectTable, key },
          "INSERT INTO database_selections(key, database_id, owner_page, row_scope, viewed_order) VALUES (?, ?, ?, ?, ?)",
          [key, selection.databaseId, selection.owner?.pageId ?? null, selection.rowId ?? null, order!.next],
        );
    });
  }

  trimViewing(active: () => readonly string[]): Promise<string[]> {
    return this.replica.write(function* (tx) {
      return (yield* recoveryLocked(tx)) ? [] : yield* trimViewingSelections(tx, active());
    });
  }

  releaseViewing(key: string, active: () => readonly string[]): Promise<string[]> {
    return this.replica.write(function* (tx) {
      if ((yield* recoveryLocked(tx)) || active().includes(key)) return [];
      const [selection] = yield* tx.all<{ state: string | null; viewed_order: number }>(
        "SELECT state, viewed_order FROM database_selections WHERE key = ?", [key],
      );
      if (!selection) return [];
      if (selection.state !== null) return yield* trimViewingSelections(tx, active());
      if (!selection.viewed_order) return [];
      yield* deleteSelection(tx, key);
      return [key];
    });
  }

  async unfollow(selection: DatabaseSelection): Promise<void> {
    await this.replica.write((tx) => deleteSelection(tx, selectionKey(selection)));
  }

  async refresh(selection: DatabaseSelection, signal = new AbortController().signal, renewViewRevisions = false): Promise<"current" | "unavailable" | "superseded"> {
    const { replica, transport } = this;
    const key = selectionKey(selection);
    let session: string;
    try {
      session = await this.transport.session(signal);
    } catch (error) {
      if (signal.aborted) return "superseded";
      if (error instanceof ConnectionError && lostSession(error)) await replica.write(clearDatabaseProjections);
      throw error;
    }
    const openPropertyRevisions = this.openPropertyRevisionReader?.();
    let recheckedDefinitions = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const request = await replica.write(function* (tx) {
        if (signal.aborted || replica.restoredFromBackup || (yield* recoveryLocked(tx))) return;
        let old = yield* projectionState(tx, key);
        if (!old) return;
        if (old.session && old.session !== session) {
          yield* clearDatabaseProjections(tx);
          old = (yield* projectionState(tx, key))!;
        }
        const receipts = yield* settledReceipts(tx, selection, old, session);
        const viewSupport = transport.supportsViews?.() && !selection.rowId;
        const propertySupport = !!openPropertyRevisions && !selection.rowId && !selection.owner;
        const supported = viewSupport || propertySupport;
        const pending = supported ? yield* pendingDefinitionReceipts(tx, old, session) : [];
        const [schema] = supported ? yield* frameBodies(tx, key, ["schema"]) : [];
        const views = viewSupport ? yield* storedViews(tx, key) : [];
        return { old, receipts, pending, previous: { schema: schema?.type === "schema" ? schema : undefined, views, revisions: old.environment?.viewRevisions } };
      });
      if (!request) return "superseded";
      const { old, receipts, pending, previous } = request;
      // A fresh start after acknowledgment can cover a receipt even when a server
      // edit overwrote the command. An old paged delta cannot prove that ordering.
      let batch: Batch;
      try {
        batch = await pullPages(
          this.transport,
          selection,
          session,
          signal,
          receipts.length || renewViewRevisions || attempt ? undefined : old.cursor,
          pending.map(({ wire }) => wire),
        );
        await captureRevisions(this.transport, selection, session, signal, batch, previous, renewViewRevisions);
      } catch (error) {
        if (signal.aborted) return "superseded";
        if (!(error instanceof ConnectionError)) throw error;
        const { status, serverCode, reason } = error.details;
        if (lostSession(error)) {
          await replica.write(clearDatabaseProjections);
          throw error;
        }
        if (status === 404 || status === 403 || status === 410 || serverCode === "database_projection_reset") {
          const denied = status === 404 || status === 403 || status === 410;
          if (denied || reason === "grants_changed" || reason === "generation_changed" || reason === "cursor_ahead") {
            await replica.write(function* (tx) {
              if (!sameReadBase(yield* projectionState(tx, key), old)) return;
              if (reason === "grants_changed") yield* revokeDatabaseGrants(tx);
              else if (reason === "generation_changed") yield* clearDatabaseProjections(tx);
              else if (denied && selection.rowId) yield* purgeDatabasePage(tx, selection.rowId);
              else {
                yield* clearSelection(tx, key);
                if (denied) yield* discardUnusedApplied(tx, selection);
              }
            });
          }
          if (denied) return "unavailable";
          if (attempt === 0) continue;
        }
        if (attempt === 0 && status === 400 && old.cursor) continue;
        throw error;
      }
      const schemaChange = batch.changes.get("schema");
      const nextSchema = schemaChange
        ? schemaChange.op === "upsert" && schemaChange.frame.type === "schema"
          ? schemaChange.frame
          : undefined
        : batch.replace
          ? undefined
          : previous.schema;
      const propertyContext = { session, generation: batch.environment.watermark.incarnation };
      const previousProperties =
        !renewViewRevisions && old.session && old.generation
          ? { session: old.session, generation: old.generation, schema: previous.schema, revisions: old.environment?.propertyRevisions }
          : undefined;
      if (openPropertyRevisions && nextSchema) {
        batch.environment.propertyRevisions = retainedPropertyRevisions(nextSchema, propertyContext, previousProperties);
      }
      try {
        const result = await replica.write(function* (tx) {
          if (signal.aborted || replica.restoredFromBackup || (yield* recoveryLocked(tx)) || !sameReadBase(yield* projectionState(tx, key), old))
            return "superseded";
          const { watermark } = batch.environment;
          const catalog = yield* readCatalogState(tx);
          if (catalog && (catalog.session !== session || catalog.reset || catalog.watermark.incarnation !== watermark.incarnation)) return "superseded";
          if (old.environment?.watermark.incarnation === watermark.incarnation && compareDatabaseWatermark(old.environment.watermark, watermark) > 0)
            return "superseded";
          if (old.generation && old.generation !== watermark.incarnation) yield* clearDatabaseProjections(tx);
          const viewReceiptsOnly = old.generation === watermark.incarnation && receipts.length > 0 && receipts.every(({ view }) => view);
          yield* putBatch(tx, selection, key, batch, viewReceiptsOnly);
          const state = JSON.stringify(batch.environment);
          const previous = old.environment;
          const layoutChanged =
            previous &&
            (previous.locale !== batch.environment.locale ||
              previous.timeZone !== batch.environment.timeZone ||
              previous.evaluatorRevision !== batch.environment.evaluatorRevision ||
              JSON.stringify(previous.staleDependencies) !== JSON.stringify(batch.environment.staleDependencies));
          yield* tx.run(
            { ...selectTable, key: layoutChanged ? layoutSelectionKey(key) : key },
            `UPDATE database_selections SET session = ?, generation = ?, position = ?, state = ?
           WHERE key = ? AND (state IS NOT ? OR position IS NOT ? OR session IS NOT ?)`,
            [session, watermark.incarnation, batch.cursor.position, state, key, state, batch.cursor.position, session],
          );
          yield* coverReceipts(tx, key, receipts);
          yield* recoverDefinitionReceipts(tx, old, pending, batch.settled);
          if (signal.aborted) throw new ConnectionError("cancelled");
          if (!selection.rowId && !recheckedDefinitions && (yield* hasUncoveredAppliedDefinition(tx, key, watermark.incarnation, session))) {
            return "recheck-definitions";
          }
          return { published: (yield* projectionState(tx, key))! };
        });
        if (typeof result === "object") {
          // Publish the data before making per-property requests. Keep proofs
          // only while this projection and its account lineage are current.
          let revisions: PropertyRevisions | undefined;
          try {
            revisions = await capturePropertyRevisions(openPropertyRevisions, selection, propertyContext, signal, nextSchema, previousProperties);
          } catch (error) {
            if (!signal.aborted && error instanceof ConnectionError && lostSession(error)) {
              await replica.write(function* (tx) {
                if (sameReadBase(yield* readableProjection(tx, key), result.published)) yield* clearDatabaseProjections(tx);
              });
            }
            throw error;
          }
          if (revisions && Object.keys(revisions).length !== Object.keys(batch.environment.propertyRevisions ?? {}).length) {
            await replica.write(function* (tx) {
              if (signal.aborted || replica.restoredFromBackup || !sameReadBase(yield* readableProjection(tx, key), result.published)) return;
              yield* tx.run({ ...selectTable, key }, "UPDATE database_selections SET state = ? WHERE key = ?", [
                JSON.stringify({ ...batch.environment, propertyRevisions: revisions }),
                key,
              ]);
            });
          }
          return "current";
        }
        if (result !== "recheck-definitions") return result;
        // The first pull cannot cover a receipt that arrived after it started.
        recheckedDefinitions = true;
        attempt = -1;
      } catch (error) {
        if (signal.aborted) return "superseded";
        if (attempt === 0 && error instanceof ConnectionError && error.code === "malformed" && old.cursor) continue;
        throw error;
      }
    }
    return "superseded";
  }
}
