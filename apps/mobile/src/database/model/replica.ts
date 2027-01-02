import { cellDraftRetention } from "../draftRetention";
import { pinRoots, planDownloads, recentWindow, sourceVersion, type BodyKind } from "../../downloads/model";
import { suspendPageAssets } from "../../downloads/purge";
import { bodyBeforeSend, DownloadFailure, type Body, type BodyDownloader, type BodyRequest } from "../../downloads/wire";
import { completeCopy, DownloadFenced, readData, readableRows, sourceBytes } from "../../downloads/store";
import { canConfigureProperties } from "../schema/choices";
import { presentationCommandSql, type PresentationRevision } from "../presentation/command";
import { propertyCommandSql } from "../schema/definition";
import { mergedPropertyRevisions, provesColumns, type PropertyRevisions } from "../schema/projection";
import { MOBILE_COMMAND_RETENTION_MS, type MobileCommandTarget } from "../../reuse/contracts";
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
import { guardCommit } from "../../storage/transaction";
import { isGenerationReset, readCatalogState } from "../../sync/catalog";
import type { CommandContext } from "../../sync/types";
import { recoveryLocked } from "../../sync/outbox";
import { fenceReferencedInk, purgeSourceInk } from "../../ink/sync/cache";
import { endRowBodies } from "../../document/edit/rows";
import { forgetDirectories } from "../../people/store";
import { forgetUnreadablePageFiles } from "../files/page/store";
import { forgetUnreadableComments } from "../../sync/personal/store";
import { forgetUnreadableWatching } from "../../notices/watching/store";
import { forgetPageLinks, forgetUnreadablePageLinks } from "../../pageLinks/store";
import { copyFreshFor, copyStop, noteCopyStopped, noteCopyUpdated, readCopyRow } from "./copyState";
import { forgetMemberships, heldRows, pruneMemberships } from "./membershipStore";
import { forgetRelatedGroups } from "./relatedGroupsStore";
import { forgetActivityWithoutRow, forgetRowActivity } from "./rowActivityStore";
import { forgetSectionViews } from "./sectionViewsStore";
import { partlyGranted } from "../../policy/copies";
import { releaseCopiedEdits, visibleCommand } from "../../policy/pending";
import { clearDatabaseProjections, clearSelection, framesTable, purgeDatabasePage, receiptTable, revokeDatabaseGrants, suspendSourceAssets, unavailableSelectionKey } from "./purge";
import { sameCell } from "./overlay";
import { hasRowSql, manyRowsSql } from "../manyRows/command";
import { indexRowKeys } from "./rowKeys";
import { compareDatabaseWatermark, invalidProjection, selectionKey } from "./selection";
import type { BeforeSend, DatabaseSchema, DatabaseSelection, DatabaseTransport, RowFrame } from "./types";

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
  presentationRevision?: PresentationRevision;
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
type PresentationFrame = Extract<MobileDatabaseFrame, { type: "presentation" }>;
type FrameRow = { key: string; kind: string; subject: string; source: string; predecessor: string | null; body: string; bytes: number };
export type RowLink = { id: string; after: string | null };
type Batch = {
  environment: Environment;
  cursor: MobileDatabaseCursor;
  replace: boolean;
  changes: Map<string, MobileDatabaseChange>;
  settled: readonly string[];
  /** Those that came with the pages, to be merged with the kept ones. */
  proofs?: MobileDatabasePage["propertyRevisions"];
};

const encoder = new TextEncoder();
const lostSession = (error: ConnectionError) => isTerminal(error) || error.details.status === 401;
const commands = "json_extract(command, '$.type') IN ('row.create', 'row.setCells')";
// Property definitions and the presentation document belong to the unscoped source database and carry no view owner.
const definitionCommandSql = `(${viewCommandSql} OR ${propertyCommandSql} OR ${presentationCommandSql})`;
const DB = "json_extract(sync_outbox.command, '$.payload.databaseId')";
const ROW = "json_extract(sync_outbox.command, '$.payload.id')";
/** Edits of this database (`database`), and of this row if it is one (`row`): also those of many rows. */
const editsOf = (database: string, row: string) =>
  `((${commands} AND ${DB} = ${database} AND (${row} IS NULL OR ${ROW} = ${row})) OR (${manyRowsSql} AND ${DB} = ${database} AND (${row} IS NULL OR ${hasRowSql(row)})))`;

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
  const { databaseId, rowId } = selectionFromKey(key);
  if (
    rowId &&
    (yield* tx.all(
      `SELECT 1 FROM sync_frames WHERE key = ?
      AND (frame->>'kind' <> 'row' OR (frame->>'parentId' IS NOT NULL AND frame->>'parentId' <> ?))`,
      ["page:" + rowId, databaseId],
    )).length
  )
    return;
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

function connectionFrame(selection: DatabaseSelection, key: string, frame: MobileDatabaseFrame, twinRevisions?: Record<string, string>): FrameRow {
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
    case "presentation":
      if (frame.databaseId !== source) throw invalidProjection();
      break;
  }
  // Only local receipts can supply this metadata, never the incoming projection.
  const body = JSON.stringify(frame.type === "row" ? { ...frame, twinRevisions } : frame);
  return { key, kind: frame.type, subject, source, predecessor, body, bytes: encoder.encode(body).length };
}

type SettledReceipt = { id: string; view: number };

function* settledReceipts(tx: ReadTransaction, selection: DatabaseSelection, state: Pick<ProjectionState, "key" | "generation">, session: string, generation = state.generation): Task<SettledReceipt[]> {
  return yield* tx.all<SettledReceipt>(
    `SELECT id, ${viewCommandSql} AS view FROM sync_outbox
      WHERE (${editsOf("?1", "?2")} OR (${definitionCommandSql} AND ${viewScopeSql} = ?3))
      AND (state = 'applied' OR receipt_visible = 1)
      AND (?4 IS NULL OR generation = ?4) AND session = ?5
      AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?3)`,
    [selection.databaseId, selection.rowId ?? null, state.key, generation, session],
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
  (${editsOf("s.database_id", "s.row_scope")} OR (${definitionCommandSql} AND s.key = ${viewScopeSql}))
  AND s.state IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM database_receipt_coverage WHERE selection = s.key AND receipt = sync_outbox.id
  )
)`;

function* discardUnusedApplied(tx: WriteTransaction, selection: DatabaseSelection): Task<void> {
  const match = `(${editsOf("?1", "?2")} OR (${definitionCommandSql} AND ${viewScopeSql} = ?3)) AND NOT ${uncoveredReceipt}`;
  const args = [selection.databaseId, selection.rowId ?? null, selectionKey(selection)];
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE state = 'applied' AND ${match}`, args);
  yield* tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox SET receipt_visible = 0 WHERE receipt_visible = 1 AND state = 'not_sent' AND ${match}`, args);
}

type PendingDefinitionReceipt = { id: string; wire: string; target: string };

function* pendingDefinitionReceipts(tx: ReadTransaction, state: ProjectionState, session: string): Task<PendingDefinitionReceipt[]> {
  return yield* tx.all<PendingDefinitionReceipt>(
    `SELECT id, wire_command->>'id' AS wire, coalesce(${ROW}, ${DB}) AS target FROM sync_outbox
     WHERE ${definitionCommandSql} AND ${viewScopeSql} = ? AND generation = ? AND session = ?
       AND state = 'sent' AND receipt IS NULL AND wire_command IS NOT NULL ORDER BY sequence LIMIT 16`,
    [state.key, state.generation, session],
  );
}

// Read receipts before dispatch. A reply can only cover edits this request
// actually observed, including when a pin has no registration yet.
function* refreshInputs(
  tx: ReadTransaction, selection: DatabaseSelection, old: ProjectionState | undefined, session: string, generation: string | undefined,
  viewsSupported: boolean, propertiesSupported: boolean,
) {
  const key = selectionKey(selection);
  const receipts = yield* settledReceipts(tx, selection, old ?? { key, generation: null }, session, generation);
  const definitions = !selection.rowId && (viewsSupported || (propertiesSupported && !selection.owner));
  const pending = old && definitions ? yield* pendingDefinitionReceipts(tx, old, session) : [];
  const frames = old && !selection.rowId ? yield* frameBodies(tx, key, ["schema", "presentation"]) : [];
  const views = old && viewsSupported && !selection.rowId ? yield* storedViews(tx, key) : [];
  const previous = {
    schema: frames.find((frame) => frame.type === "schema"),
    presentation: frames.find((frame) => frame.type === "presentation"),
    views,
    revisions: old?.environment?.viewRevisions,
    presentationRevision: old?.environment?.presentationRevision,
  };
  return { receipts, pending, previous };
}

export type RefreshGuard = CommandContext & {
  controller?: AbortController;
  beforeSend: BeforeSend;
  check: () => undefined;
};

function guardRefreshCommit(tx: WriteTransaction, guard: RefreshGuard, signal: AbortSignal) {
  guardCommit(tx, () => {
    if (signal.aborted) throw new ConnectionError("cancelled");
    guard.check();
  });
}

// A pin belongs to the page being displayed. A shared row is never a pin
// for the source, and a linked placement needs both grants and its host pin.
function* pinnedAudience(tx: ReadTransaction, { databaseId, owner, rowId }: DatabaseSelection, state: Pick<ProjectionState, "state">, pinned: ReadonlySet<string>) {
  const page = rowId ?? owner?.pageId ?? databaseId;
  if (!pinned.has(page)) return false;
  const [frame] = yield* tx.all<{ kind: string; parent: string | null }>(
    "SELECT frame->>'kind' AS kind, frame->>'parentId' AS parent FROM sync_frames WHERE key = ?", ["page:" + page],
  );
  if (rowId) {
    // A directly shared row can hide its parent. Only a current, already
    // populated selector can prove the association in that case.
    if (frame) return frame.kind === "row" && (frame.parent === databaseId || (frame.parent === null && !!state.state));
    return !!(yield* tx.all(`SELECT 1 ${readableRows} AND s.database_id = ? AND r.subject = ? LIMIT 1`, [databaseId, rowId])).length;
  }
  if (!owner) return frame?.kind === "database";
  return !!frame && !!(yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ? AND frame->>'kind' = 'database'", ["page:" + databaseId])).length;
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
      prior.row.keys?.[id] !== frame.row.keys?.[id] ||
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

// A first snapshot or a replacement has no remove operation for a row that was
// only cached separately. Reconcile in the same commit, in either arrival order,
// so eviction of the database cannot bring the older editable copy back.
function* retireMissingRows(tx: WriteTransaction, selection: DatabaseSelection): Task<boolean> {
  const absent = yield* tx.all<{ key: string; individual: string; source: string }>(
    `SELECT r.key, r.state->>'$.watermark.seq' AS individual, d.state->>'$.watermark.seq' AS source
     FROM database_selections d JOIN database_selections r
       ON r.database_id = d.database_id AND r.generation = d.generation AND r.session = d.session
     WHERE d.key = ? AND r.row_scope IS NOT NULL AND (? IS NULL OR r.row_scope = ?)
       AND r.state IS NOT NULL AND d.state IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM database_frames f
         WHERE f.selection = d.key AND f.kind = 'row' AND f.subject = r.row_scope)`,
    [selectionKey({ databaseId: selection.databaseId }), selection.rowId ?? null, selection.rowId ?? null],
  );
  for (const { key, individual, source } of absent) {
    // An equally new explicit row grant can cover a row outside the source set.
    if (BigInt(source) <= BigInt(individual)) continue;
    yield* clearSelection(tx, key);
    if (selection.rowId) return true;
  }
  return false;
}

// A projection has no field clocks. Carry the original signed observation
// alongside an unchanged cell before covering its receipt. A later backlink
// can change the live revision before the next direct edit is dispatched.
// An equal value does not prove the revision is current. The planner uses this
// only after the live cell has moved away from the value the edit read.
function* projectedTwinRevisions(tx: ReadTransaction, key: string, batch: Batch, receipts: SettledReceipt[], session: string) {
  const result = new Map<string, Record<string, string>>();
  function retain(row: string, field: string, revision: string, value: unknown) {
    const rowKey = frameKey("row", row);
    const change = batch.changes.get(rowKey);
    if (change?.op !== "upsert" || change.frame.type !== "row") return;
    const { createdAt, values } = change.frame.row;
    if (Date.parse(createdAt) !== Number(revision.split(".")[1]) || !sameCell(values[field.slice(2)] ?? null, value)) {
      const prior = result.get(rowKey);
      if (prior) {
        delete prior[field];
        if (!Object.keys(prior).length) result.delete(rowKey);
      }
      return;
    }
    const fields = result.get(rowKey) ?? {};
    fields[field] = revision;
    result.set(rowKey, fields);
  }
  const rows = [...batch.changes.values()].flatMap((change) => (change.op === "upsert" && change.frame.type === "row" ? [change.key] : []));
  if (!rows.length) return result;
  const previous = yield* tx.all<{ body: string }>(
    `SELECT body FROM database_frames WHERE selection = ? AND key IN (SELECT value FROM json_each(?))
       AND body->'twinRevisions' IS NOT NULL`,
    [key, JSON.stringify(rows)],
  );
  for (const { body } of previous) {
    const { row, twinRevisions } = JSON.parse(body) as RowFrame;
    for (const [field, revision] of Object.entries(twinRevisions ?? {})) retain(row.id, field, revision, row.values[field.slice(2)] ?? null);
  }
  // Covering receipts always requests a fresh snapshot including the schema.
  const schema = batch.changes.get("schema");
  if (!receipts.length || schema?.op !== "upsert" || schema.frame.type !== "schema") return result;
  const twins = new Set(schema.frame.properties.filter((p) => p.type === "relation" && p.config.twinPropertyId).map((p) => "p:" + p.id));
  if (!twins.size) return result;
  const applied = yield* tx.all<{ target: string }>(
    `SELECT receipt->'target' AS target FROM sync_outbox WHERE id IN (SELECT value FROM json_each(?))
       AND generation = ? AND session = ? AND state = 'applied' AND ${commands}
       AND receipt->>'outcome' = 'applied' AND receipt->>'$.target.id' = ${ROW} ORDER BY sequence`,
    [JSON.stringify(receipts.map(({ id }) => id)), batch.environment.watermark.incarnation, session],
  );
  for (const { target } of applied) {
    const { id, fields } = JSON.parse(target) as MobileCommandTarget;
    for (const [field, cell] of Object.entries(fields)) if (twins.has(field)) retain(id, field, cell.revision, cell.value);
  }
  return result;
}

function* putBatch(
  tx: WriteTransaction,
  selection: DatabaseSelection,
  key: string,
  batch: Batch,
  viewReceiptsOnly: boolean,
  revisions: Map<string, Record<string, string>>,
): Task<void> {
  const removals: string[] = [];
  let frames: FrameRow[] = [];
  for (const operation of batch.changes.values()) {
    if (operation.op === "remove") removals.push(operation.key);
    else frames.push(connectionFrame(selection, operation.key, operation.frame, revisions.get(operation.key)));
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
      if (row.kind !== "row" || !removed.has(row.key)) continue;
      yield* purgeDatabasePage(tx, row.subject, key);
      yield* forgetUnreadableComments(tx, row.subject);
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
  if (replaceFrames) yield* forgetActivityWithoutRow(tx, key);
  if (batch.replace) {
    // A grant reset does not identify which rows lost access. Once a full
    // scoped replacement is known, strip server values for its missing rows.
    // A locked edit of a project that was lost keeps what it was based on, as one of a whole database does: it goes out if the project comes back.
    yield* tx.run(
      { table: "sync_outbox" },
      `UPDATE sync_outbox SET base_values = '{}', review_values = '{}', receipt = NULL, receipt_visible = 0
       WHERE ${commands} AND ${DB} = ? AND (? IS NULL OR ${ROW} = ?)
         AND NOT EXISTS (SELECT 1 FROM database_frames WHERE selection = ? AND kind = 'row' AND subject = ${ROW})
         AND NOT EXISTS (SELECT 1 FROM sync_outbox AS creates WHERE
           json_extract(creates.command, '$.type') = 'row.create'
           AND json_extract(creates.command, '$.payload.id') = ${ROW}
           AND creates.state IN ('queued', 'sent', 'applied'))
         AND (${visibleCommand} OR NOT EXISTS (SELECT 1 FROM database_frames WHERE selection = ? AND kind = 'schema' AND body->'$.part' IS NOT NULL))`,
      [selection.databaseId, selection.rowId ?? null, selection.rowId ?? null, key, key],
    );
  }
  const [size] = yield* tx.all<{ local: number; total: number }>(
    "SELECT bytes AS local, (SELECT sum(bytes) FROM database_selections) AS total FROM database_selections WHERE key = ?",
    [key],
  );
  if (size!.local > maxProjectionBytes || size!.total > maxAccountBytes) throw new RangeError("Database storage limit exceeded.");
  const [schema] = yield* frameBodies(tx, key, ["schema"]);
  if (schema?.type !== "schema") throw invalidProjection();
  // The columns say how a number is written: when they change, so may the key of every row.
  const changedRows = frames.flatMap(({ kind, subject }) => (kind === "row" ? [subject] : []));
  yield* indexRowKeys(tx, key, schema.properties, replaceFrames || frames.some(({ kind }) => kind === "schema") ? undefined : changedRows);
}

async function pullPages(
  transport: DatabaseTransport,
  selection: DatabaseSelection,
  session: string,
  signal: AbortSignal,
  start?: MobileDatabaseCursor,
  pendingCommands?: readonly string[],
  guard?: Pick<RefreshGuard, "beforeSend" | "generation">,
  proofs = false,
): Promise<Batch> {
  const beforeSend = guard?.beforeSend;
  const mode = start ? "changes" : "projection";
  let cursor = start;
  let bytes = 0;
  let batch: Batch | undefined;
  const visited = new Set<string>();
  for (let i = 0; i < maxPages; i++) {
    if (beforeSend) await beforeSend();
    const page = await transport.page(selection, mode, session, cursor, signal, pendingCommands, beforeSend, proofs);
    if (signal.aborted || (guard && page.cursor.generation !== guard.generation)) throw new ConnectionError("cancelled");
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
      batch.proofs = page.propertyRevisions;
      return batch;
    }
    cursor = page.cursor;
  }
  throw invalidProjection();
}

/** Whether the copy already is what the server answered, in every respect. */
function bringsNothing(batch: Batch, { cursor, environment }: ProjectionState): boolean {
  if (batch.replace || batch.changes.size || batch.proofs || !environment || cursor?.position !== batch.cursor.position) return false;
  return (["evaluatorRevision", "locale", "timeZone", "evaluatedAt", "watermark", "staleDependencies"] as const).every(
    (field) => JSON.stringify(environment[field]) === JSON.stringify(batch.environment[field]),
  );
}

async function captureRevisions(
  transport: DatabaseTransport,
  selection: DatabaseSelection,
  session: string,
  signal: AbortSignal,
  batch: Batch,
  previous: { schema?: Extract<MobileDatabaseFrame, { type: "schema" }>; views: DatabaseViewInfo[]; revisions?: ViewRevisions },
  renew: boolean,
  beforeSend?: BeforeSend,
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
      if (beforeSend) await beforeSend();
      try {
        const observation = await transport.viewRevisions!({ id: view.id, databaseId: selection.databaseId, owner: selection.owner }, session, signal, beforeSend);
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

// What a change of the presentation document made offline is based on. Read again only when its version changed.
async function capturePresentationRevision(
  transport: DatabaseTransport,
  selection: DatabaseSelection,
  session: string,
  signal: AbortSignal,
  batch: Batch,
  previous: { schema?: DatabaseSchema; presentation?: PresentationFrame; presentationRevision?: PresentationRevision },
  renew: boolean,
  beforeSend?: BeforeSend,
): Promise<void> {
  if (!transport.presentationRevision) return;
  const latest = (key: "schema" | "presentation") => {
    const change = batch.changes.get(key);
    return change ? (change.op === "upsert" ? change.frame : undefined) : batch.replace ? undefined : previous[key];
  };
  const schema = latest("schema");
  const frame = latest("presentation");
  if (schema?.type !== "schema" || !canConfigureProperties(selection, schema) || frame?.type !== "presentation" || frame.version === null) return;
  const { version } = frame;
  if (!renew && previous.presentationRevision?.version === version) {
    batch.environment.presentationRevision = previous.presentationRevision;
    return;
  }
  if (beforeSend) await beforeSend();
  try {
    const { id, incarnation, fields } = await transport.presentationRevision(selection.databaseId, session, signal, beforeSend);
    const observed = fields.presentation;
    if (id === selection.databaseId && incarnation === batch.environment.watermark.incarnation && observed?.value === version) {
      batch.environment.presentationRevision = { version, revision: observed.revision };
    }
  } catch (error) {
    if (signal.aborted || (error instanceof ConnectionError && lostSession(error))) throw error;
    // Without it the document can be read, and changed after the next refresh.
  }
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
  const selection = selectionFromKey(key);
  yield* discardUnusedApplied(tx, selection);
  // The foreign key removes the selection's saved-view lists too; this also covers a replica opened without it.
  yield* forgetMemberships(tx, key);
  yield* forgetRelatedGroups(tx, key);
  yield* forgetRowActivity(tx, key);
  yield* forgetSectionViews(tx, key);
  // The person directory is kept only as long as the database or row it was read for.
  if (selection.rowId) yield* forgetDirectories(tx, selection.rowId, "row");
  else if (!selection.owner) yield* forgetDirectories(tx, selection.databaseId, "database");
  yield* forgetUnreadablePageFiles(tx);
  yield* forgetUnreadableWatching(tx);
  yield* forgetUnreadablePageLinks(tx);
}

class DraftChanged extends Error {}
function skipChangedDraft(error: unknown): string[] {
  if (error instanceof DraftChanged) return [];
  throw error;
}

function* trimViewingSelections(tx: WriteTransaction, active: readonly string[], replica: Replica): Task<string[]> {
  const [count] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM database_selections WHERE state IS NOT NULL");
  const excess = count!.count - maxSelections;
  if (excess <= 0) return [];
  // Dropping a source projection can also drop the only grant for a row body.
  const drafts = cellDraftRetention(replica);
  const before = drafts.current;
  if (before.unresolved) return [];
  const data = yield* readData(tx, Date.now(), before);
  if (data.blocked) return [];
  // Pins themselves are matched below. Avoid expanding a whole space pin into
  // thousands of page IDs for each candidate projection.
  const { protectedPages, required } = planDownloads(data);
  const retained = new Set(data.dirty);
  for (const id of required) if (protectedPages.has(id)) retained.add(id);
  const removed = yield* tx.all<{ key: string }>(
    `SELECT s.key FROM database_selections s
       WHERE s.state IS NOT NULL AND s.key NOT IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM sync_outbox WHERE (((${commands} OR ${manyRowsSql}) AND ${DB} = s.database_id) OR (${definitionCommandSql} AND ${viewScopeSql} = s.key)) AND state IN ('queued', 'sent', 'not_sent', 'applied'))
         AND NOT EXISTS (SELECT 1 FROM (
           SELECT kind, id FROM download_pins WHERE dormant_at IS NULL
           UNION ALL SELECT 'page', value FROM json_each(?)
         ) p WHERE (
           (p.kind = 'page' AND (p.id IN (s.database_id, s.owner_page, s.row_scope) OR
             (s.owner_page IS NULL AND s.row_scope IS NULL AND EXISTS (
               SELECT 1 FROM database_frames r WHERE r.selection = s.key AND r.kind = 'row' AND r.subject = p.id
             )))) OR
           (p.kind = 'space' AND EXISTS (SELECT 1 FROM sync_frames f
             WHERE f.key IN ('page:' || s.database_id, 'page:' || s.owner_page, 'page:' || s.row_scope)
               AND json_extract(f.frame, '$.workspaceId') = p.id))))
       ORDER BY s.viewed_order, s.registration LIMIT ?`,
    [JSON.stringify(active), JSON.stringify([...retained]), excess],
  );
  for (const { key } of removed) yield* deleteSelection(tx, key);
  guardCommit(tx, () => {
    if (before !== drafts.current) throw new DraftChanged();
  });
  return removed.map(({ key }) => key);
}

function* requireSelectionSlot(tx: ReadTransaction) {
  const [count] = yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM database_selections");
  if (count!.n >= maxSelections) throw new DownloadFailure("storage");
}

function* invalidateProjection(
  tx: WriteTransaction, selection: DatabaseSelection, old: ProjectionState | undefined, reason: string | undefined, denied: boolean, session: string,
): Task<void> {
  const key = selectionKey(selection);
  const current = yield* projectionState(tx, key);
  if (old ? !sameReadBase(current, old) : current) return;
  const catalog = yield* readCatalogState(tx);
  // A denial can arrive after a cursor reset in the same incarnation.
  const currentSource =
    !selection.owner &&
    catalog?.session === session &&
    !isGenerationReset(catalog.reset) &&
    (!old?.generation || old.generation === catalog.watermark.incarnation);
  if (currentSource && (denied || reason === "grants_changed")) yield* fenceReferencedInk(tx, selection.databaseId, selection.rowId);
  if (selection.rowId && reason === "grants_changed") {
    yield* suspendPageAssets(tx, selection.rowId);
    if (current) yield* clearSelection(tx, key);
  } else if (reason === "grants_changed") yield* revokeDatabaseGrants(tx, selection);
  else if (reason === "generation_changed") {
    yield* purgeSourceInk(tx);
    yield* clearDatabaseProjections(tx);
  }
  else if (denied && selection.rowId) {
    yield* suspendPageAssets(tx, selection.rowId);
    yield* purgeDatabasePage(tx, selection.rowId);
    if (currentSource) yield* purgeSourceInk(tx, selection.databaseId, undefined, selection.rowId);
    if (currentSource) yield* endRowBodies(tx, Date.now(), { database: selection.databaseId, row: selection.rowId });
  } else if (denied || reason === "cursor_ahead") {
    yield* suspendSourceAssets(tx, selection);
    yield* clearSelection(tx, key);
    if (denied && currentSource) yield* purgeSourceInk(tx, selection.databaseId);
    if (denied && currentSource) yield* endRowBodies(tx, Date.now(), { database: selection.databaseId });
    if (denied && old) yield* discardUnusedApplied(tx, selection);
  } else if (reason === "projection_unavailable" && old?.cursor && !selection.rowId && !selection.owner) {
    // An expired checkpoint no longer selects sibling downloads. Editors
    // retain the previous snapshot until a replacement is published.
    yield* tx.run({ ...selectTable, key }, "UPDATE database_selections SET position = NULL WHERE key = ?", [key]);
  }
}

const fileColumns = (schema: DatabaseSchema) => schema.properties.filter(({ type }) => type === "file").map(({ id }) => id);

function rowFiles(schema: DatabaseSchema, row: RowFrame) {
  const ids = new Set<string>();
  for (const column of fileColumns(schema)) {
    const values = row.row.values[column];
    if (!Array.isArray(values)) continue;
    for (const file of values) {
      if (typeof file === "string" || !file.id) throw new DownloadFailure("integrity");
      ids.add(file.id);
    }
  }
  return ids;
}

function* storedFiles(tx: ReadTransaction, key: string, columns: string[], exclude = "[]"): Task<string[]> {
  if (!columns.length) return [];
  const files = yield* tx.all<{ id: string | null }>(
    `SELECT DISTINCT CASE WHEN item.type = 'object' THEN item.value->>'id' END AS id
     FROM database_frames r, json_each(r.body, '$.row.values') cell, json_each(cell.value) item
     WHERE r.selection = ? AND r.kind = 'row' AND r.key NOT IN (SELECT value FROM json_each(?))
       AND cell.key IN (SELECT value FROM json_each(?)) AND cell.type = 'array'`,
    [key, exclude, JSON.stringify(columns)],
  );
  return files.map(({ id }) => {
    if (typeof id !== "string" || !id) throw invalidProjection();
    return id;
  });
}

// A foreground or receipt refresh pays the source cost in the viewing cache.
// Advance an existing download in the same transaction. Only a manifest can
// grant newly required files or restore suspended originals.
function* reconcileSourceDownload(tx: WriteTransaction, old: ProjectionState, cursor: MobileDatabaseCursor, schema: DatabaseSchema, changed: boolean) {
  const [page] = yield* tx.all<{ required_assets: string }>(
    "SELECT required_assets FROM download_pages WHERE page_id = ? AND kind = 'database' AND generation = ? AND version GLOB 'source:*'",
    [schema.databaseId, cursor.generation],
  );
  if (!page) return;
  const assets = yield* storedFiles(tx, old.key, fileColumns(schema));
  const previous = new Set<string>(JSON.parse(page.required_assets));
  const recheck = !old.cursor || assets.length !== previous.size || assets.some((id) => !previous.has(id));
  yield* tx.run(
    { table: "download_pages", key: schema.databaseId },
    `UPDATE download_pages SET version = ?, required_assets = ?, bytes = (SELECT ${sourceBytes} FROM database_selections s WHERE key = ?),
       body_estimate = 0, wanted_version = NULL, reason = NULL, attempts = 0, retry_at = 0,
       copy_pending = max(copy_pending, ?),
       manifest_due = max(manifest_due, ?), manifest_retry_at = CASE WHEN ? THEN 0 ELSE manifest_retry_at END
     WHERE page_id = ?`,
    [sourceVersion(cursor.position), JSON.stringify(assets), old.key, Number(changed), Number(recheck), Number(recheck), schema.databaseId],
  );
  if (changed && !recheck) yield* completeCopy(tx, schema.databaseId, Date.now());
}

// Both refresh paths publish through the same writer. In particular a download
// must carry signed twin observations forward before covering any receipts.
function* publishProjection(
  tx: WriteTransaction, selection: DatabaseSelection, old: ProjectionState, batch: Batch, receipts: SettledReceipt[],
  pending: PendingDefinitionReceipt[], session: string, at: number,
): Task<boolean> {
  const { key } = old;
  const { watermark } = batch.environment;
  const viewReceiptsOnly = old.generation === watermark.incarnation && receipts.length > 0 && receipts.every(({ view }) => view);
  const revisions = yield* projectedTwinRevisions(tx, key, batch, receipts, session);
  const changesRows = batch.replace || batch.changes.size > 0;
  const held = changesRows ? yield* heldRows(tx, key) : undefined;
  yield* putBatch(tx, selection, key, batch, viewReceiptsOnly, revisions);
  if (batch.replace) yield* forgetUnreadablePageFiles(tx);
  if (changesRows) {
    yield* forgetUnreadableWatching(tx);
    yield* forgetUnreadablePageLinks(tx);
  }
  // A kept saved-view list never names a row this batch removed, and keeps showing the rows it brought.
  if (changesRows) yield* pruneMemberships(tx, key, held);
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
  if (!selection.owner && !selection.rowId && (batch.replace || batch.changes.size)) {
    yield* fenceReferencedInk(tx, selection.databaseId, undefined, key);
    yield* purgeSourceInk(tx, selection.databaseId, key);
  }
  if (!selection.owner && !selection.rowId) yield* endRowBodies(tx, Date.now(), { database: selection.databaseId, selection: key });
  if (!selection.owner && (batch.replace || previous?.watermark.seq !== watermark.seq) && (yield* retireMissingRows(tx, selection))) {
    return false;
  }
  yield* coverReceipts(tx, key, receipts);
  yield* recoverDefinitionReceipts(tx, old, pending, batch.settled);
  yield* noteCopyUpdated(tx, key, at);
  return true;
}

export class DatabaseReplica {
  constructor(
    readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly changesProperties: () => boolean = () => false,
    private readonly now: () => number = Date.now,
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
    const { replica } = this;
    return replica.write(function* (tx) {
      return (yield* recoveryLocked(tx)) ? [] : yield* trimViewingSelections(tx, active(), replica);
    }).catch(skipChangedDraft);
  }

  releaseViewing(key: string, active: () => readonly string[]): Promise<string[]> {
    const { replica } = this;
    return replica.write(function* (tx) {
      if ((yield* recoveryLocked(tx)) || active().includes(key)) return [];
      const [selection] = yield* tx.all<{ state: string | null; viewed_order: number }>(
        "SELECT state, viewed_order FROM database_selections WHERE key = ?", [key],
      );
      if (!selection) return [];
      if (selection.state !== null) return yield* trimViewingSelections(tx, active(), replica);
      if (!selection.viewed_order) return [];
      // A pane can close while the account loop is still loading a cold pin.
      // Keep that registration until the pin loses its own grant.
      if ((yield* tx.all("SELECT 1 FROM download_pins LIMIT 1")).length) {
        const data = yield* readData(tx, Date.now());
        if (!data.blocked && (yield* pinnedAudience(tx, selectionFromKey(key), selection, pinRoots(data).roots))) return [];
      }
      yield* deleteSelection(tx, key);
      return [key];
    }).catch(skipChangedDraft);
  }

  async unfollow(selection: DatabaseSelection): Promise<void> {
    await this.replica.write((tx) => deleteSelection(tx, selectionKey(selection)));
  }

  private sourcePinsInQueue = false;

  downloadAdapter(): BodyDownloader {
    this.sourcePinsInQueue = true;
    return {
      kind: "database",
      rowProperties: async (input, databaseId, pageType) => {
        try {
          return await this.downloadRowProperties(input, databaseId, pageType);
        } catch (error) {
          if (error instanceof RangeError) throw new DownloadFailure("storage");
          throw error;
        }
      },
      bytes: () => 0,
      verify: (body) => !!body.stage && /^source:.+/.test(body.version) && !body.bytes.length && body.requiredAssets.every(Boolean),
      fetch: async (input) => {
        try {
          return await this.downloadSource(input);
        } catch (error) {
          if (!input.signal.aborted) await this.noteStopped({ databaseId: input.pageId }, error);
          if (error instanceof RangeError) throw new DownloadFailure("storage");
          throw error;
        }
      },
    };
  }

  private async downloadRowProperties(input: BodyRequest, databaseId: string, pageType: BodyKind) {
    const { replica, transport, now } = this;
    const { pageId: rowId, generation, signal, beforeSend } = input;
    if (!beforeSend) throw new DownloadFenced();
    const selection = { databaseId, rowId };
    const key = selectionKey(selection);
    const rowKey = frameKey("row", rowId);
    const { old, session, receipts, previous, previousBytes } = await replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || catalog.watermark.incarnation !== generation || (yield* recoveryLocked(tx))) throw new DownloadFenced();
      const old = yield* projectionState(tx, key);
      if (!old) yield* requireSelectionSlot(tx);
      if (old && ((old.session && old.session !== catalog.session) || (old.generation && old.generation !== generation))) throw new DownloadFenced();
      const previous = old?.environment ? yield* frameBodies(tx, key, ["schema", "presentation", rowKey]) : [];
      const [size] = yield* tx.all<{ bytes: number }>(`SELECT ${sourceBytes} AS bytes FROM database_selections s WHERE key = ?`, [key]);
      return {
        old,
        session: catalog.session,
        previous,
        previousBytes: size?.bytes ?? 0,
        receipts: yield* settledReceipts(tx, selection, old ?? { key, generation: null }, catalog.session, generation),
      };
    });
    await beforeSend();
    if ((await transport.session(signal, beforeSend)) !== session) {
      throw new DownloadFailure("dependency_unavailable", false, undefined, clearDatabaseProjections);
    }
    const start = receipts.length || previous.length !== 3 ? undefined : old?.cursor;
    const pull = (cursor?: MobileDatabaseCursor) => pullPages(transport, selection, session, signal, cursor, undefined, { beforeSend, generation });
    let batch: Batch;
    try {
      batch = await pull(start).catch((error) => {
        if (start && error instanceof ConnectionError && error.details.status === 400) return pull();
        throw error;
      });
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      const { reason, status, serverCode } = error.details;
      const denied = status === 403 || status === 404 || status === 410;
      if (!denied && serverCode !== "database_projection_reset") throw error;
      throw new DownloadFailure("dependency_unavailable", false, undefined, function* (tx) {
        const current = yield* projectionState(tx, key);
        if (old ? !sameReadBase(current, old) : current) return;
        // A refusal of this scope leaves the source, body and authored
        // edits intact. The row manifest needs its own fresh grant.
        if (reason === "grants_changed" || reason === "generation_changed") yield* invalidateProjection(tx, selection, old, reason, false, session);
        else if (reason === "projection_unavailable" && current?.cursor) {
          yield* tx.run({ ...selectTable, key }, "UPDATE database_selections SET position = NULL WHERE key = ?", [key]);
        } else {
          if (denied) yield* suspendPageAssets(tx, rowId);
          if (current) yield* clearSelection(tx, key);
        }
      });
    }
    const selected = (id: string) => {
      const change = batch.changes.get(id);
      return change?.op === "upsert" ? change.frame : !change && !batch.replace ? previous.find((frame) => mobileDatabaseFrameKey(frame) === id) : undefined;
    };
    const schema = selected("schema");
    const row = selected(rowKey);
    const presentation = selected("presentation");
    if (
      schema?.type !== "schema" ||
      schema.databaseId !== databaseId ||
      schema.linked ||
      schema.database ||
      row?.type !== "row" ||
      row.row.id !== rowId ||
      row.after !== null ||
      presentation?.type !== "presentation" ||
      (row.row.pageType ?? "document") !== pageType
    )
      throw new DownloadFailure("integrity");
    if (old?.environment && compareDatabaseWatermark(old.environment.watermark, batch.environment.watermark) > 0) throw new DownloadFailure("integrity");
    if (batch.environment.staleDependencies.length) throw new DownloadFailure("dependency_unavailable");
    const files = rowFiles(schema, row);
    const previousSchema = previous.find((frame) => frame.type === "schema");
    const previousRow = previous.find((frame) => frame.type === "row");
    const same = (old: MobileDatabaseFrame | undefined, next: MobileDatabaseFrame) => JSON.stringify(old) === JSON.stringify(next);
    const oldFiles = previousSchema && previousRow ? rowFiles(previousSchema, previousRow) : new Set<string>();
    const filesChanged = files.size !== oldFiles.size || [...files].some((id) => !oldFiles.has(id));
    // Related evaluation inputs must describe this row's own references.
    const references = new Map<string, Set<string>>();
    for (const { id, type, config } of schema.properties) {
      if (type !== "relation" || !config.databaseId) continue;
      const ids = references.get(config.databaseId) ?? new Set<string>();
      const value = row.row.values[id];
      if (Array.isArray(value)) for (const related of value) if (typeof related === "string") ids.add(related);
      references.set(config.databaseId, ids);
    }
    for (const change of batch.changes.values()) {
      if (change.op === "remove") {
        if (change.key.startsWith('["row",') || change.key.startsWith('["view",')) throw new DownloadFailure("integrity");
        continue;
      }
      const { frame } = change;
      connectionFrame(selection, change.key, frame);
      if (
        (frame.type === "relatedRow" && !references.get(frame.databaseId)?.has(frame.raw.id)) ||
        (frame.type === "relatedSchema" && !references.has(frame.databaseId))
      )
        throw new DownloadFailure("integrity");
    }
    await beforeSend();
    const bytes = await replica.readSnapshot(function* (tx) {
      const revisions = yield* projectedTwinRevisions(tx, key, batch, receipts, session);
      let size = encoder.encode(JSON.stringify(batch.environment)).length;
      if (!batch.replace) {
        const [unchanged] = yield* tx.all<{ bytes: number }>(
          "SELECT coalesce(sum(bytes), 0) AS bytes FROM database_frames WHERE selection = ? AND key NOT IN (SELECT value FROM json_each(?))",
          [key, JSON.stringify([...batch.changes.keys()])],
        );
        size += unchanged!.bytes;
      }
      for (const change of batch.changes.values()) {
        if (change.op === "upsert") size += connectionFrame(selection, change.key, change.frame, revisions.get(change.key)).bytes;
      }
      return size;
    });
    return {
      bytes,
      previousBytes,
      changed: !(same(previousSchema, schema) && same(previousRow, row) && same(previous.find((frame) => frame.type === "presentation"), presentation)),
      filesChanged,
      *publish(tx: WriteTransaction) {
        const catalog = yield* readCatalogState(tx);
        const current = yield* projectionState(tx, key);
        if (!catalog || catalog.session !== session || (old ? !sameReadBase(current, old) : current)) throw new DownloadFenced();
        if (!current) {
          yield* requireSelectionSlot(tx);
          yield* tx.run({ ...selectTable, key }, "INSERT INTO database_selections(key, database_id, row_scope, download_owned) VALUES (?, ?, ?, 1)", [
            key,
            databaseId,
            rowId,
          ]);
        }
        try {
          const base = current ?? (yield* projectionState(tx, key))!;
          if (!(yield* publishProjection(tx, selection, base, batch, receipts, [], session, now()))) throw new DownloadFailure("dependency_unavailable");
        } catch (error) {
          if (error instanceof RangeError) throw new DownloadFailure("storage");
          throw error;
        }
        const [stored] = yield* tx.all<{ bytes: number }>(`SELECT ${sourceBytes} AS bytes FROM database_selections s WHERE key = ?`, [key]);
        if (stored?.bytes !== bytes) throw new DownloadFenced();
      },
    };
  }

  private async downloadSource(input: BodyRequest): Promise<Body> {
    const { replica, transport, now } = this;
    const { pageId: databaseId, generation, signal } = input;
    const selection = { databaseId };
    const key = selectionKey(selection);
    const beforeSend = bodyBeforeSend(input);
    if (!beforeSend) throw new DownloadFenced();
    const changesProperties = this.changesProperties();
    const { old, session, receipts, pending, previous } = await replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || catalog.watermark.incarnation !== generation || (yield* recoveryLocked(tx))) throw new DownloadFenced();
      const { session } = catalog;
      const old = yield* projectionState(tx, key);
      if (!old) yield* requireSelectionSlot(tx);
      else if (!(yield* tx.all(
        "SELECT 1 FROM database_selections WHERE key = ? AND database_id = ? AND row_scope IS NULL AND owner_page IS NULL", [key, databaseId],
      )).length) throw new DownloadFailure("integrity");
      if (old && ((old.session && old.session !== session) || (old.generation && old.generation !== generation))) throw new DownloadFailure("body_unavailable");
      return { old, session, ...(yield* refreshInputs(tx, selection, old, session, generation, !!transport.supportsViews?.(), changesProperties)) };
    });
    await beforeSend();
    if (await transport.session(signal, beforeSend) !== session) {
      throw new DownloadFailure("body_unavailable", false, undefined, clearDatabaseProjections);
    }
    const start = receipts.length || !previous.schema ? undefined : old?.cursor;
    const pull = (cursor?: MobileDatabaseCursor) =>
      pullPages(
        transport, selection, session, signal, cursor, pending.map(({ wire }) => wire), { beforeSend, generation }, this.lacksProofs(selection, old, previous.schema),
      );
    let batch: Batch;
    try {
      batch = await pull(start).catch((error) => {
        if (start && error instanceof ConnectionError && error.details.status === 400) return pull();
        throw error;
      });
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      const { reason, status, serverCode } = error.details;
      const denied = status === 403 || status === 404 || status === 410;
      if (denied || serverCode === "database_projection_reset") {
        // Fetch is read-only. Commit the refusal and the registration fence
        // together, then let the ordinary queue retry from a clean base.
        throw new DownloadFailure("body_unavailable", false, undefined, (tx) => invalidateProjection(tx, selection, old, reason, denied, session));
      }
      throw error;
    }
    const change = batch.changes.get("schema");
    const schema = change?.op === "upsert" && change.frame.type === "schema" ? change.frame : !change && !batch.replace ? previous.schema : undefined;
    if (!schema || schema.databaseId !== databaseId || schema.linked) throw new DownloadFailure("integrity");
    if (batch.replace) {
      manualRowIds([...batch.changes.values()].flatMap((op) =>
        op.op === "upsert" && op.frame.type === "row" ? [{ id: op.frame.row.id, after: op.frame.after }] : [],
      ));
    }
    if (old?.environment && compareDatabaseWatermark(old.environment.watermark, batch.environment.watermark) > 0) throw new DownloadFailure("integrity");
    await Promise.all([
      captureRevisions(transport, selection, session, signal, batch, previous, false, beforeSend),
      capturePresentationRevision(transport, selection, session, signal, batch, previous, false, beforeSend),
    ]);
    const context = { generation, session };
    batch.environment.propertyRevisions = mergedPropertyRevisions(batch.proofs, schema, context, {
      ...context, schema: previous.schema, revisions: old?.environment?.propertyRevisions,
    });
    await beforeSend();
    const files = fileColumns(schema);
    const assets = new Set<string>();
    const bytes = await replica.readSnapshot(function* (tx) {
      // Forecast exactly the persisted replacement, including unchanged frames
      // on a delta and signed twin observations carried by the writer.
      const revisions = yield* projectedTwinRevisions(tx, key, batch, receipts, session);
      let size = encoder.encode(JSON.stringify(batch.environment)).length;
      if (!batch.replace) {
        const keys = JSON.stringify([...batch.changes.keys()]);
        const [unchanged] = yield* tx.all<{ bytes: number }>(
          "SELECT coalesce(sum(bytes), 0) AS bytes FROM database_frames WHERE selection = ? AND key NOT IN (SELECT value FROM json_each(?))",
          [key, keys],
        );
        size += unchanged!.bytes;
        for (const id of yield* storedFiles(tx, key, files, keys)) assets.add(id);
      }
      for (const operation of batch.changes.values()) {
        if (operation.op !== "upsert") continue;
        const { key, frame } = operation;
        size += connectionFrame(selection, key, frame, revisions.get(key)).bytes;
        if (frame.type !== "row") continue;
        for (const column of files) {
          const values = frame.row.values[column];
          if (!Array.isArray(values)) continue;
          for (const file of values) {
            if (typeof file === "string" || !file.id) throw new DownloadFailure("integrity");
            assets.add(file.id);
          }
        }
      }
      return size;
    });
    return {
      version: sourceVersion(batch.cursor.position),
      bytes: new Uint8Array(),
      dependencies: [],
      requiredAssets: [...assets],
      stage: {
        bytes,
        *publish(tx) {
          const catalog = yield* readCatalogState(tx);
          const current = yield* projectionState(tx, key);
          if (!catalog || catalog.session !== session || (old ? !sameReadBase(current, old) : current)) throw new DownloadFenced();
          if (!current) {
            yield* requireSelectionSlot(tx);
            yield* tx.run({ ...selectTable, key }, "INSERT INTO database_selections(key, database_id) VALUES (?, ?)", [key, databaseId]);
          }
          const base = current ?? (yield* projectionState(tx, key))!;
          try {
            if (!(yield* publishProjection(tx, selection, base, batch, receipts, pending, session, now()))) throw new DownloadFenced();
          } catch (error) {
            if (error instanceof RangeError) throw new DownloadFailure("storage");
            throw error;
          }
          const [stored] = yield* tx.all<{ bytes: number }>(`SELECT ${sourceBytes} AS bytes FROM database_selections s WHERE key = ?`, [key]);
          if (stored?.bytes !== bytes) throw new DownloadFenced();
        },
      },
    };
  }

  async *periodicRefreshes(allowed: () => boolean, now: () => number) {
    const { replica, transport } = this;
    const queueOwnsSources = () => this.sourcePinsInQueue;
    let revision = 0;
    let pins:
      | {
          ids: ReadonlySet<string>;
          rowsInQueue: ReadonlySet<string>;
          expires: number;
        }
      | undefined;
    const pinInputs = new Set([
      "sync_frames", "sync_catalog", "sync_recovery", "download_pins", "download_pages", "download_settings", "database_frames", "database_selections",
    ]);
    const eligibilityInputs = new Set([...pinInputs, "sync_outbox", "database_receipt_coverage"]);
    const stop = replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => pinInputs.has(table))) pins = undefined;
      else if (!changes.some(({ table }) => eligibilityInputs.has(table))) return;
      revision++;
    });
    try {
      const registrations = await replica.read<CommandContext & { key: string; registration: number; fence: number; trim: number; downloadOwned: number }>(
        `SELECT s.key, s.registration, s.fence, s.state IS NULL AND s.viewed_order > 0 AS trim,
                c.session, c.watermark->>'incarnation' AS generation, ${queueOwnsSources() ? "s.download_owned AND s.viewed_order = 0" : "0"} AS downloadOwned
         FROM database_selections s JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL ORDER BY s.registration`,
      );
      for (const { key, registration, fence, trim, session, generation, downloadOwned } of registrations) {
        const selection = selectionFromKey(key);
        const supportsProperties = !selection.rowId && !selection.owner && this.changesProperties();
        const supportsDefinitions = supportsProperties || (!selection.rowId && transport.supportsViews?.());
        let checked = -1;
        let expires = Infinity;
        function* eligible(tx: ReadTransaction): Task<boolean> {
          const catalog = yield* readCatalogState(tx);
          if (!catalog || catalog.reset || catalog.session !== session || catalog.watermark.incarnation !== generation || (yield* recoveryLocked(tx))) return false;
          const state = yield* projectionState(tx, key);
          if (!state || state.registration !== registration || state.fence !== fence) return false;
          // Only loaded projections owe coverage. An empty registration must
          // not widen a row receipt to a previously unseen database.
          if (state.state !== null) {
            if (state.session !== session || state.generation !== generation) return false;
            if (
              (yield* settledReceipts(tx, selection, state, session)).length ||
              (supportsDefinitions && (yield* pendingDefinitionReceipts(tx, state, session)).length)
            ) {
              expires = Infinity;
              return true;
            }
          }
          // Receipt recovery above still belongs to account sync.
          if (queueOwnsSources() && ((!selection.rowId && !selection.owner) || downloadOwned)) return false;
          const at = now();
          if (!pins || at >= pins.expires) {
            if (!(yield* tx.all("SELECT 1 FROM download_pins LIMIT 1")).length) return false;
            const data = yield* readData(tx, at);
            if (data.blocked) return false;
            // The queue may not have deleted expired dormant pins yet.
            const [expiry] = yield* tx.all<{ at: number | null }>(
              "SELECT min(dormant_at) + ? AS at FROM download_pins WHERE dormant_at > ?", [recentWindow, at - recentWindow],
            );
            const rowsInQueue = new Set(data.parentRowProperties);
            if (queueOwnsSources()) {
              // The queue schedules visible individual pins even when a
              // foreground selector or an unpinned source supplied the base.
              for (const { kind, id } of data.pins) {
                const row = data.catalog.get(id);
                const parent = row?.parentId ? data.catalog.get(row.parentId) : undefined;
                if (
                  kind === "page" &&
                  row?.kind === "row" &&
                  parent?.kind === "database" &&
                  parent.workspaceId === row.workspaceId
                )
                  rowsInQueue.add(id);
              }
            }
            pins = { ids: pinRoots(data).roots, rowsInQueue, expires: expiry?.at ?? Infinity };
          }
          if (queueOwnsSources() && selection.rowId && pins.rowsInQueue.has(selection.rowId)) return false;
          expires = pins.expires;
          return yield* pinnedAudience(tx, selection, state, pins.ids);
        }
        // Reuse a decision only until a commit or pin expiry. The last check
        // runs synchronously at publication, under the SQLite writer lock.
        const check = (): undefined => {
          if (revision !== checked || now() >= expires || replica.restoredFromBackup || !allowed()) throw new ConnectionError("cancelled");
        };
        const checkAtDispatch = (): undefined => {
          // A native commit can already be visible before subscribers run.
          // Publication itself owns the writer and uses check() directly.
          if (replica.isCommitting(eligibilityInputs)) throw new ConnectionError("cancelled");
          check();
        };
        const beforeSend = () => {
          if (revision === checked && now() < expires) return checkAtDispatch();
          const start = revision;
          return replica.readSnapshot(eligible).then((valid) => {
            if (start !== revision) pins = undefined;
            if (!valid) throw new ConnectionError("cancelled");
            checked = start;
            checkAtDispatch();
          });
        };
        try {
          await beforeSend();
          const guarded = Object.assign(beforeSend, { checkAtDispatch });
          yield { selection, trim, guard: { session, generation, beforeSend: guarded, check } };
        } catch {
          // A changed or unavailable selection must not starve other registrations.
        }
      }
    } finally {
      stop();
    }
  }

  /** Whether the kept copy misses proofs of its columns: the next pull asks for them even when nothing changed. */
  private lacksProofs(selection: DatabaseSelection, old: ProjectionState | undefined, schema: DatabaseSchema | undefined) {
    return !!schema && this.changesProperties() && canConfigureProperties(selection, schema) && !provesColumns(old?.environment?.propertyRevisions, schema);
  }

  async foregroundRead(
    selection: DatabaseSelection,
    controller: AbortController,
    allowed: () => boolean,
    catalogRevision: () => number,
  ): Promise<RefreshGuard | undefined> {
    const { databaseId, rowId } = selection;
    const { replica } = this;
    let checked = catalogRevision();
    return replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
      const frames = yield* tx.all<{ id: string; kind: string; parent: string | null }>(
        "SELECT frame->>'id' AS id, frame->>'kind' AS kind, frame->>'parentId' AS parent FROM sync_frames WHERE key IN (?, ?)",
        ["page:" + databaseId, rowId ? "page:" + rowId : null],
      );
      const row = rowId && frames.find(({ id }) => id === rowId);
      if (row) {
        if (row.kind !== "row" || (row.parent !== null && row.parent !== databaseId)) return;
      } else if (!frames.some(({ id, kind }) => id === databaseId && kind === "database")) return;
      // A server 404 for a local-only row would invalidate the source editor.
      if (rowId && (yield* tx.all(
        `SELECT 1 FROM sync_outbox WHERE state IN ('queued','sent') AND ${DB} = ?
           AND ((command->>'type' = 'row.create' AND ${ROW} = ?) OR
                (command->>'type' = 'row.duplicate' AND command->>'$.payload.copyId' = ?)) LIMIT 1`,
        [databaseId, rowId, rowId],
      )).length) return;
      const check = (): undefined => {
        if (controller.signal.aborted || replica.restoredFromBackup || !allowed()) throw new ConnectionError("cancelled");
      };
      const inputs = new Set(["sync_catalog", "sync_frames", "sync_recovery", "download_settings"]);
      const checkAtDispatch = (): undefined => {
        if (checked !== catalogRevision() || replica.isCommitting(inputs)) throw new ConnectionError("cancelled");
        check();
      };
      // An ordinary catalog advance need not cancel a tap. Verify the same
      // account lineage again before dispatching any continuation or retry.
      const beforeSend = () => {
        const revision = catalogRevision();
        if (revision === checked) return checkAtDispatch();
        return replica.readSnapshot(readCatalogState).then((current) => {
          if (!current || current.reset || current.session !== catalog.session || current.watermark.incarnation !== catalog.watermark.incarnation) {
            throw new ConnectionError("cancelled");
          }
          checked = revision;
          checkAtDispatch();
        });
      };
      return {
        controller, session: catalog.session, generation: catalog.watermark.incarnation, check,
        beforeSend: Object.assign(beforeSend, { checkAtDispatch }),
      };
    });
  }

  /** Remember why the kept copy stands still. A failure to do so never hides the refresh's own failure. */
  private async noteStopped(selection: DatabaseSelection, error: unknown): Promise<void> {
    const stopped = copyStop(error);
    if (stopped) await this.replica.write((tx) => noteCopyStopped(tx, selectionKey(selection), stopped)).catch(() => undefined);
  }

  async refresh(
    selection: DatabaseSelection, signal = new AbortController().signal, renewViewRevisions = false, guard?: RefreshGuard,
  ): Promise<"current" | "unavailable" | "superseded"> {
    try {
      return await this.pull(selection, signal, renewViewRevisions, guard);
    } catch (error) {
      if (!signal.aborted) await this.noteStopped(selection, error);
      throw error;
    }
  }

  /**
   * A refresh of a copy that is on screen and was current a moment ago. When nothing changed it takes one request, writes
   * nothing and is "unchanged". Everything else goes the way of `refresh`.
   */
  async poll(selection: DatabaseSelection, signal: AbortSignal, guard: RefreshGuard) {
    try {
      return await this.pull(selection, signal, false, guard, true);
    } catch (error) {
      if (!signal.aborted) await this.noteStopped(selection, error);
      throw error;
    }
  }

  private async pull(
    selection: DatabaseSelection, signal: AbortSignal, renewViewRevisions: boolean, guard: RefreshGuard | undefined, polls: true,
  ): Promise<"current" | "unchanged" | "unavailable" | "superseded">;
  private async pull(
    selection: DatabaseSelection, signal: AbortSignal, renewViewRevisions: boolean, guard?: RefreshGuard,
  ): Promise<"current" | "unavailable" | "superseded">;
  private async pull(
    selection: DatabaseSelection, signal: AbortSignal, renewViewRevisions: boolean, guard?: RefreshGuard, polls = false,
  ): Promise<"current" | "unchanged" | "unavailable" | "superseded"> {
    const { replica, transport, now } = this;
    const key = selectionKey(selection);
    const beforeSend = guard?.beforeSend;
    let session: string;
    try {
      if (beforeSend) await beforeSend();
      const pinned = polls ? transport.pinnedSession?.() : undefined;
      session = pinned && pinned === guard?.session ? pinned : await transport.session(signal, beforeSend);
    } catch (error) {
      if (signal.aborted) return "superseded";
      if (error instanceof ConnectionError && lostSession(error)) await replica.write(clearDatabaseProjections);
      throw error;
    }
    const changesProperties = this.changesProperties();
    let recheckedDefinitions = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (beforeSend) await beforeSend();
      const request = await replica.write(function* (tx) {
        guard?.check();
        if (signal.aborted || replica.restoredFromBackup || (yield* recoveryLocked(tx))) return;
        if (guard) {
          const catalog = yield* readCatalogState(tx);
          if (!catalog || catalog.reset || catalog.session !== guard.session || catalog.watermark.incarnation !== guard.generation) return;
          if (guard.session !== session) {
            yield* clearDatabaseProjections(tx);
            return;
          }
        }
        let old = yield* projectionState(tx, key);
        if (!old) return;
        if (old.session && old.session !== session) {
          yield* clearDatabaseProjections(tx);
          old = (yield* projectionState(tx, key))!;
        }
        const copy = polls ? yield* readCopyRow(tx, key) : undefined;
        const fresh = !!copy && !copy.stopped && copy.updatedAt !== null && Math.abs(now() - copy.updatedAt) < copyFreshFor;
        return { old, fresh, ...(yield* refreshInputs(tx, selection, old, session, guard?.generation, !!transport.supportsViews?.(), changesProperties)) };
      });
      if (!request) return "superseded";
      const { old, fresh, receipts, pending, previous } = request;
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
          guard,
          this.lacksProofs(selection, old, previous.schema),
        );
        if (fresh && !receipts.length && !pending.length && bringsNothing(batch, old)) return "unchanged";
        await Promise.all([
          captureRevisions(this.transport, selection, session, signal, batch, previous, renewViewRevisions, beforeSend),
          capturePresentationRevision(this.transport, selection, session, signal, batch, previous, renewViewRevisions, beforeSend),
        ]);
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
          await replica.write((tx) => invalidateProjection(tx, selection, old, reason, denied, session));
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
      batch.environment.propertyRevisions = mergedPropertyRevisions(batch.proofs, nextSchema, propertyContext, previousProperties);
      try {
        if (beforeSend) await beforeSend();
        const result = await replica.write(function* (tx) {
          if (guard) guardRefreshCommit(tx, guard, signal);
          if (signal.aborted || replica.restoredFromBackup || (yield* recoveryLocked(tx)) || !sameReadBase(yield* projectionState(tx, key), old))
            return "superseded";
          const { watermark } = batch.environment;
          const catalog = yield* readCatalogState(tx);
          if (guard && (!catalog || guard.generation !== watermark.incarnation)) return "superseded";
          if (catalog && (catalog.session !== session || catalog.reset || catalog.watermark.incarnation !== watermark.incarnation)) return "superseded";
          if (old.environment?.watermark.incarnation === watermark.incarnation && compareDatabaseWatermark(old.environment.watermark, watermark) > 0)
            return "superseded";
          if (old.generation && old.generation !== watermark.incarnation) yield* clearDatabaseProjections(tx);
          if (!(yield* publishProjection(tx, selection, old, batch, receipts, pending, session, now()))) return "superseded";
          if (nextSchema && !selection.rowId && !selection.owner && (batch.replace || old.position !== batch.cursor.position)) {
            yield* reconcileSourceDownload(tx, old, batch.cursor, nextSchema, batch.changes.size > 0);
          }
          const whole = batch.replace && !selection.rowId && !selection.owner && nextSchema;
          if (whole && nextSchema.part) {
            // Since the last copy items may have left the projects, and nothing says which.
            yield* forgetUnreadableComments(tx);
            yield* forgetPageLinks(tx);
          }
          if (whole && (nextSchema.part || nextSchema.rights || (yield* partlyGranted(tx)).includes(selection.databaseId))) yield* releaseCopiedEdits(tx, replica, session, selection.databaseId);
          if (signal.aborted) throw new ConnectionError("cancelled");
          if (!selection.rowId && !recheckedDefinitions && (yield* hasUncoveredAppliedDefinition(tx, key, watermark.incarnation, session))) {
            return "recheck-definitions";
          }
          return "current";
        });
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
