import { encodeStateVectorFromUpdate, mergeUpdates } from "yjs";
import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

export function* appendDocumentUpdate(
  tx: WriteTransaction,
  update: { pageId: string; operationId: string; bytes: Uint8Array; origin: "local" | "remote" },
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
  const result = yield* storageTransaction(tx).runInternal(
    change,
    "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged) VALUES (?, ?, coalesce(?, x''), ?, ?)",
    [update.pageId, update.operationId, update.bytes, update.origin, update.origin === "remote" ? 1 : 0],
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
