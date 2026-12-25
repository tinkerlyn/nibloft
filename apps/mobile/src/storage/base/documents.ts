import { encodeStateVectorFromUpdate, mergeUpdates } from "yjs";
import { documentEditsHeld } from "../../policy/document-access";
import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

/**
 * `written`: what an editor row's update wrote (`document_updates.written`, migration 608), or null for one without a
 * record. Every other row leaves it out, and its statement does not name the column.
 */
export function* appendDocumentUpdate(
  tx: WriteTransaction,
  update: { pageId: string; operationId: string; bytes: Uint8Array; origin: "local" | "remote"; written?: Uint8Array | null },
): Task<number> {
  const change = { table: "document_updates", key: update.pageId };
  const existing = yield* tx.all<{ sequence: number; bytes: Uint8Array; origin: string }>(
    "SELECT sequence, bytes, origin FROM document_updates WHERE page_id = ? AND operation_id = ?",
    [update.pageId, update.operationId],
  );
  if (existing[0]) {
    const stored = existing[0];
    if (stored.origin !== update.origin || stored.bytes.length !== update.bytes.length || !stored.bytes.every((byte, i) => byte === update.bytes[i])) {
      throw new Error("The document operation ID already identifies a different update.");
    }
    return stored.sequence;
  }
  const { written } = update;
  const result = yield* storageTransaction(tx).runInternal(
    change,
    `INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged${written === undefined ? "" : ", written"}) VALUES (?, ?, coalesce(?, x''), ?, ?${written === undefined ? "" : ", ?"})`,
    [update.pageId, update.operationId, update.bytes, update.origin, update.origin === "remote" ? 1 : 0, ...(written === undefined ? [] : [written])],
  );
  return result.lastInsertRowId;
}

export function* acknowledgeDocumentUpdate(tx: WriteTransaction, pageId: string, operationId: string): Task<void> {
  yield* storageTransaction(tx).runInternal(
    { table: "document_updates", key: pageId },
    "UPDATE document_updates SET acknowledged = 1 WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0",
    [pageId, operationId],
  );
}

/** Merges the exact rows read in this write, including every pending local update. */
export function* compactDocument(tx: WriteTransaction, pageId: string): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const [previous] = yield* tx.all<{ snapshot: Uint8Array; through_sequence: number }>(
    "SELECT snapshot, through_sequence FROM document_snapshots WHERE page_id = ?",
    [pageId],
  );
  const updates = yield* tx.all<{ sequence: number; bytes: Uint8Array }>("SELECT sequence, bytes FROM document_updates WHERE page_id = ? ORDER BY sequence", [
    pageId,
  ]);
  if (!updates.length) return;
  const throughSequence = Math.max(previous?.through_sequence ?? 0, updates.at(-1)!.sequence);
  const bytes = updates.map(({ bytes }) => bytes);
  if (previous) bytes.unshift(previous.snapshot);
  const snapshot = mergeUpdates(bytes);
  const stateVector = encodeStateVectorFromUpdate(snapshot);
  const writer = storageTransaction(tx);
  yield* writer.runInternal(
    { table: "document_snapshots", key: pageId },
    `INSERT INTO document_snapshots(page_id, snapshot, state_vector, through_sequence) VALUES (?, ?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET snapshot = excluded.snapshot, state_vector = excluded.state_vector,
       through_sequence = excluded.through_sequence`,
    [pageId, snapshot, stateVector, throughSequence],
  );
  // The writer is exclusive. No covered row can enter or be acknowledged after
  // the SELECT and before this deletion. Unacknowledged originals stay replayable.
  yield* writer.runInternal(
    { table: "document_updates", key: pageId },
    "DELETE FROM document_updates WHERE page_id = ? AND sequence <= ? AND acknowledged = 1",
    [pageId, throughSequence],
  );
}

type LocalRow = { sequence: number; operation_id: string; bytes: Uint8Array; written: Uint8Array | null };

function* pendingLocalRows(tx: WriteTransaction, pageId: string): Task<LocalRow[]> {
  return yield* tx.all<LocalRow>(
    "SELECT sequence, operation_id, bytes, written FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
    [pageId],
  );
}

/**
 * Replaces adjacent unacknowledged local rows of a page with one row at the first row's sequence, whose `written` says
 * what its bytes wrote.
 */
export function* replaceLocalDocumentUpdates(
  tx: WriteTransaction,
  pageId: string,
  operationIds: readonly string[],
  replacement: { operationId: string; bytes: Uint8Array; written: Uint8Array | null },
): Task<void> {
  const [first] = operationIds;
  if (first === undefined) throw new Error("Expected document operations to replace.");
  // The rows must be the page's next rows of any origin, so no other update moves across them.
  const rows = yield* tx.all<{ sequence: number; operation_id: string; origin: string; acknowledged: number }>(
    `SELECT sequence, operation_id, origin, acknowledged FROM document_updates
     WHERE page_id = ? AND sequence >= (SELECT sequence FROM document_updates WHERE page_id = ? AND operation_id = ?)
     ORDER BY sequence LIMIT ?`,
    [pageId, pageId, first, operationIds.length],
  );
  if (rows.length !== operationIds.length || rows.some((row, i) => row.operation_id !== operationIds[i] || row.origin !== "local" || row.acknowledged)) {
    throw new Error("The document operations are no longer adjacent pending rows.");
  }
  const writer = storageTransaction(tx);
  const change = { table: "document_updates", key: pageId };
  // The first row becomes the replacement and is never deleted, so the page has an unsent row at every step: a trigger
  // that acts once a page's last unsent row goes (migration 606's row holds) does not fire.
  for (const id of operationIds.slice(1)) {
    yield* writer.runInternal(change, "DELETE FROM document_updates WHERE page_id = ? AND operation_id = ?", [pageId, id]);
  }
  yield* writer.runInternal(change, "UPDATE document_updates SET operation_id = ?, bytes = ?, written = ? WHERE page_id = ? AND operation_id = ?", [
    replacement.operationId,
    replacement.bytes,
    replacement.written,
    pageId,
    first,
  ]);
}

/**
 * Gives a pending local row a new operation ID. Its bytes and sequence stay. A row that may have reached the server
 * gets one only when the server's refusal proves it holds no receipt for that row under its ID.
 */
export function* renumberLocalDocumentUpdate(tx: WriteTransaction, pageId: string, from: string, to: string): Task<void> {
  const result = yield* storageTransaction(tx).runInternal(
    { table: "document_updates", key: pageId },
    "UPDATE document_updates SET operation_id = ? WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0",
    [to, pageId, from],
  );
  if (!result.changes) throw new Error("The document operation is no longer pending.");
}

/**
 * Puts a new local row ahead of the page's pending local rows, which keep their IDs, bytes, records and order. The new row goes
 * in first and each pending row is deleted and inserted again after it, so the page has an unsent row at every step: a
 * trigger that acts once a page's last unsent row goes (migration 606's row holds) does not fire.
 */
export function* prependLocalDocumentUpdate(
  tx: WriteTransaction,
  pageId: string,
  update: { operationId: string; bytes: Uint8Array; written: Uint8Array | null },
): Task<void> {
  const rows = yield* pendingLocalRows(tx, pageId);
  const writer = storageTransaction(tx);
  const change = { table: "document_updates", key: pageId };
  const insert = "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged, written) VALUES (?, ?, ?, 'local', 0, ?)";
  yield* writer.runInternal(change, insert, [pageId, update.operationId, update.bytes, update.written]);
  for (const { operation_id, bytes, written } of rows) {
    yield* writer.runInternal(change, "DELETE FROM document_updates WHERE page_id = ? AND operation_id = ?", [pageId, operation_id]);
    yield* writer.runInternal(change, insert, [pageId, operation_id, bytes, written]);
  }
}
