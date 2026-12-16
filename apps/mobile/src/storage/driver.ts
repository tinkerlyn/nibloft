export type Binding = null | number | string | Uint8Array;
export type Row = Record<string, Binding>;

export interface SqlConnection {
  exec(sql: string): Promise<void>;
  /** Run check and COMMIT in the same JS turn, without yielding between them. */
  commitGuarded(check: () => void): Promise<void>;
  all<T extends Row>(sql: string, args?: readonly Binding[]): Promise<T[]>;
  run(sql: string, args?: readonly Binding[]): Promise<{ changes: number; lastInsertRowId: number }>;
  inTransaction(): Promise<boolean>;
  interrupt?(): void;
  close(): Promise<void>;
}

export interface SqlDriver {
  open(directory: string): Promise<SqlConnection>;
  /** Reads the committed user_version, without changing any source DB or sidecar. */
  version(directory: string): Promise<number>;
}

export type FileFingerprint = { size: number; modified: string; changed: string; inode: string };

export interface ReplicaFiles {
  root(): Promise<string>;
  mkdir(path: string, excluded: boolean): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<string[]>;
  remove(path: string): Promise<void>;
  move(source: string, destination: string): Promise<void>;
  replace(source: string, destination: string): Promise<void>;
  copy(source: string, destination: string, excluded: boolean): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, value: string, excluded: boolean): Promise<void>;
  /** Applies and reads back the protection class and backup policy. */
  protect(path: string, excluded: boolean): Promise<void>;
  create(path: string, excluded: boolean): Promise<void>;
  append(path: string, bytes: Uint8Array): Promise<void>;
  size(path: string): Promise<number>;
  modifiedAt?(path: string): Promise<number>;
  fingerprint?(path: string): Promise<FileFingerprint>;
  digest(path: string): Promise<{ hash: string; size: number }>;
  sync(path: string): Promise<void>;
  /** A process-wide lease held across JS runtimes. Runtime invalidation and process death release it. */
  lease(path: string): Promise<() => Promise<void>>;
  sha256(text: string): Promise<string>;
  randomId(): string;
}
