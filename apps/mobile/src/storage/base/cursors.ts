import { ReplicaError } from "../errors";
import { storageTransaction, type Task, type WriteTransaction } from "../transaction";
import type { Binding } from "../driver";

interface StreamScope {
  stream: string;
  scope: string;
  restoreGeneration?: string;
  epoch?: { incarnation: string; generation: number };
}

export interface StreamCursor extends StreamScope {
  cursor: string;
  /** A monotonic watermark from the stream contract. The cursor token stays opaque. */
  position: number;
}

const streamKey = (scope: StreamScope) => JSON.stringify([scope.stream, scope.scope]);

function epochBindings(scope: StreamScope): Binding[] {
  return [scope.restoreGeneration ?? null, scope.epoch?.incarnation ?? null, scope.epoch?.generation ?? null];
}

/** Resets the scope's cursor and fences its generation. Cached rows and unsent work stay in place. */
export function* resetStream(tx: WriteTransaction, scope: StreamScope): Task<void> {
  yield* storageTransaction(tx).runInternal(
    { table: "replica_cursors", key: streamKey(scope) },
    `INSERT INTO replica_cursors(stream, scope, restore_generation, epoch_incarnation, epoch_generation) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(stream, scope) DO UPDATE SET cursor = NULL, position = NULL,
       restore_generation = excluded.restore_generation, epoch_incarnation = excluded.epoch_incarnation,
       epoch_generation = excluded.epoch_generation
     WHERE excluded.restore_generation IS NOT replica_cursors.restore_generation
        OR excluded.epoch_incarnation IS NOT replica_cursors.epoch_incarnation
        OR excluded.epoch_generation IS NOT replica_cursors.epoch_generation`,
    [scope.stream, scope.scope, ...epochBindings(scope)],
  );
}

/** Advance after applying the covered data in this write. A completed retry is a no-op. */
export function* putCursor(tx: WriteTransaction, cursor: StreamCursor): Task<void> {
  if (!cursor.cursor || !Number.isSafeInteger(cursor.position) || cursor.position < 0) {
    throw new ReplicaError("cursor", "Expected an opaque cursor and a non-negative safe-integer position.");
  }
  const writer = storageTransaction(tx);
  const [current] = yield* tx.all<{
    cursor: string | null;
    position: number | null;
    restore_generation: string | null;
    epoch_incarnation: string | null;
    epoch_generation: number | null;
  }>("SELECT cursor, position, restore_generation, epoch_incarnation, epoch_generation FROM replica_cursors WHERE stream = ? AND scope = ?", [
    cursor.stream,
    cursor.scope,
  ]);
  const [restore, incarnation, generation] = epochBindings(cursor);
  if (current) {
    if (current.restore_generation !== restore || current.epoch_incarnation !== incarnation || current.epoch_generation !== generation) {
      throw new ReplicaError("cursor", "Reset the stream explicitly before changing its generation or epoch.");
    }
    if (current.position !== null && cursor.position <= current.position) {
      if (cursor.position === current.position && cursor.cursor === current.cursor) return;
      throw new ReplicaError("cursor", "A stream cursor cannot move backwards or change at the same position.");
    }
  }
  if (!writer.hasDataChanges) throw new ReplicaError("cursor", "Apply the covered data before advancing its cursor.");
  yield* writer.runInternal(
    { table: "replica_cursors", key: streamKey(cursor) },
    `INSERT INTO replica_cursors(stream, scope, cursor, position, restore_generation, epoch_incarnation, epoch_generation)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(stream, scope) DO UPDATE SET cursor = excluded.cursor, position = excluded.position`,
    [cursor.stream, cursor.scope, cursor.cursor, cursor.position, ...epochBindings(cursor)],
  );
}
