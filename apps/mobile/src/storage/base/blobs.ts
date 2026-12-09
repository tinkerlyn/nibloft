import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

export interface BlobHolder {
  kind: string;
  id: string;
}

export interface BlobHold extends BlobHolder {
  reason: "offline_pin" | "recent";
}

function assertCacheHold(hold: BlobHold) {
  if (!hold.kind || !hold.id || (hold.reason !== "offline_pin" && hold.reason !== "recent")) {
    throw new TypeError("Expected a holder-scoped offline or recent hold.");
  }
}

export function* releaseBlobOwner(tx: WriteTransaction, hash: string, owner: string): Task<void> {
  yield* storageTransaction(tx).runInternal({ table: "replica_blob_owners", key: hash }, "DELETE FROM replica_blob_owners WHERE hash = ? AND owner = ?", [
    hash,
    owner,
  ]);
}

export function* holdBlob(tx: WriteTransaction, hash: string, hold: BlobHold): Task<void> {
  assertCacheHold(hold);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_holds", key: hash },
    "INSERT INTO replica_blob_holds(hash, holder_kind, holder_id, reason) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [hash, hold.kind, hold.id, hold.reason],
  );
}

export function* releaseBlobHold(tx: WriteTransaction, hash: string, hold: BlobHold): Task<void> {
  assertCacheHold(hold);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_holds", key: hash },
    "DELETE FROM replica_blob_holds WHERE hash = ? AND holder_kind = ? AND holder_id = ? AND reason = ?",
    [hash, hold.kind, hold.id, hold.reason],
  );
}

function* releasePendingUpload(tx: WriteTransaction, hash: string, uploadId: string): Task<void> {
  const released = yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_holds", key: hash },
    "DELETE FROM replica_blob_holds WHERE hash = ? AND holder_kind = 'upload' AND holder_id = ? AND reason = 'pending_upload'",
    [hash, uploadId],
  );
  if (!released.changes) throw new Error("No matching pending upload.");
}

/** Call with the durable receipt from the authorized upload response. */
export function* confirmBlobUpload(tx: WriteTransaction, hash: string, uploadId: string, receipt: string): Task<void> {
  if (!uploadId || !receipt) throw new TypeError("An upload ID and confirmed receipt are required.");
  const [previous] = yield* tx.all<{ receipt: string }>("SELECT receipt FROM replica_blob_upload_receipts WHERE hash = ? AND upload_id = ?", [hash, uploadId]);
  if (previous) {
    if (previous.receipt !== receipt) throw new Error("The confirmed upload receipt changed.");
    return;
  }
  yield* releasePendingUpload(tx, hash, uploadId);
  yield* storageTransaction(tx).runInternal({ table: "replica_blob_upload_receipts", key: hash }, "INSERT INTO replica_blob_upload_receipts VALUES (?, ?, ?)", [
    hash,
    uploadId,
    receipt,
  ]);
}

/** Discard a pending upload after the user deletes its owning content before it uploads. */
export function* abandonBlobUpload(tx: WriteTransaction, hash: string, uploadId: string, reason: string): Task<void> {
  if (!uploadId || !reason.trim()) throw new TypeError("An upload ID and abandonment reason are required.");
  const [previous] = yield* tx.all<{ reason: string }>("SELECT reason FROM replica_blob_upload_abandonments WHERE hash = ? AND upload_id = ?", [
    hash,
    uploadId,
  ]);
  if (previous) {
    if (previous.reason !== reason) throw new Error("The recorded abandonment reason changed.");
    return;
  }
  yield* releasePendingUpload(tx, hash, uploadId);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_upload_abandonments", key: hash },
    "INSERT INTO replica_blob_upload_abandonments VALUES (?, ?, ?)",
    [hash, uploadId, reason],
  );
}
