export type ReplicaErrorCode =
  | "disk-full"
  | "file-io"
  | "blob-integrity"
  | "inaccessible"
  | "corrupt"
  | "update-app"
  | "migration"
  | "identity-mismatch"
  | "closed"
  | "nested-write"
  | "pending-work"
  | "cursor"
  | "busy"
  | "wal-reader-limit";

export class ReplicaError extends Error {
  constructor(
    readonly code: ReplicaErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "ReplicaError";
  }
}

export function classify(error: unknown, fileOperation = false): unknown {
  if (error instanceof ReplicaError) return error;
  const detail = error as { code?: string; errcode?: number; message?: string } | null;
  const message = detail?.message ?? String(error);
  const primary = (detail?.errcode ?? Number(/\bError code (\d+):/.exec(message)?.[1] ?? 0)) & 255;
  if (primary === 13 || /SQLITE_FULL|ENOSPC|database or disk is full|REPLICA_FULL/i.test(`${detail?.code} ${message}`)) {
    return new ReplicaError("disk-full", "The replica has run out of storage.", error);
  }
  if (primary === 5 || primary === 6 || /SQLITE_(?:BUSY|LOCKED)|database (?:table )?is locked/i.test(message)) {
    return new ReplicaError("busy", "The replica is busy. Retry when the active work finishes.", error);
  }
  if (primary === 11 || primary === 26 || /SQLITE_(?:CORRUPT|NOTADB)|database disk image is malformed|file is not a database/i.test(message)) {
    return new ReplicaError("corrupt", "The replica database is damaged.", error);
  }
  if (
    primary === 14 ||
    primary === 8 ||
    /REPLICA_INACCESSIBLE|EACCES|EPERM|unable to open database file|readonly database/i.test(`${detail?.code} ${message}`)
  ) {
    return new ReplicaError("inaccessible", "The replica is currently inaccessible.", error);
  }
  return fileOperation ? new ReplicaError("file-io", "A replica file operation failed.", error) : error;
}
