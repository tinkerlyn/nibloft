import { authoredStages } from "./recovery";
import { holdBlob, type BlobHold } from "./base/blobs";
import { laterLogScrub } from "./base/log";
import type { FileFingerprint } from "./driver";
import type { Binding, ReplicaFiles, Row, SqlConnection } from "./driver";
import { classify, ReplicaError } from "./errors";
import { accountLayout, child, databaseName, originalHash, stagingId } from "./layout";
import {
  checkReadStatement,
  executeTask,
  Queue,
  storageTransaction,
  transactionContext,
  type Change,
  type ReadTransaction,
  type Task,
  type WriteTransaction,
} from "./transaction";

export interface BlobManifest {
  hash: string;
  size: number;
  owner: string;
  /** Stable operation ID of an authored upload that has yet to receive a receipt. */
  pendingUploadId?: string;
  hold?: BlobHold;
}

export interface Commit {
  readonly sequence: number;
  readonly changes: readonly Change[];
}

interface BlobRow extends Row {
  size: number;
  backed_up: number;
}

/**
 * Owners whose bytes the server still has and the app can fetch again: downloads, custom icons and files of comments. An original that
 * only they own needs no device backup. Every other owner (a cover, file cell or File page draft) is authored work.
 */
const onlyRegenerable = `NOT EXISTS (SELECT 1 FROM replica_blob_owners WHERE hash = ? AND NOT (owner GLOB 'download:*' OR owner GLOB 'custom-icon:*' OR owner GLOB 'comment-file:*'))
  AND NOT EXISTS (SELECT 1 FROM replica_blob_holds WHERE hash = ? AND reason = 'pending_upload')`;

/** The native cover upload body. `prepareCoverMultipart` writes it to the account's caches folder. */
const coverSpool = /^cover-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * No cover transfer lasts longer: preparation runs right before the upload, whose timeout is at most 15 minutes
 * (`coverUploadTimeoutMs`), and the upload runs in an in-process session that ends with the app.
 */
export const coverSpoolLifetimeMs = 20 * 60_000;

/** Whether a write that deleted text left a log scrub owed (`oweLogScrub`). Older migration lists have no marker. */
async function owesLogScrub(db: SqlConnection): Promise<boolean> {
  if (!(await db.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'replica_log_scrub'")).length) return false;
  return (await db.all("SELECT 1 FROM replica_log_scrub")).length > 0;
}

export const walLimitBytes = 8 * 1024 * 1024;
export const walHardLimitBytes = 128 * 1024 * 1024;

export interface RestoreStatus {
  readonly restoredFromBackup: boolean;
  readonly installMarkerLost: boolean;
}

export interface SnapshotOptions {
  readonly onRefreshRequested?: () => void;
  readonly signal?: AbortSignal;
}

interface ReaderState extends SnapshotOptions {
  pressured: boolean;
}
export const reconcilePublications = Symbol("recover committed blob publications");
export const prepareReplicaDeletion = Symbol("fence replica admissions during deletion checks");
export const shutdownReplica = Symbol("close replica connections");

export class Replica {
  #writer: SqlConnection;
  #reader: SqlConnection;
  #files: ReplicaFiles;
  #layout: ReturnType<typeof accountLayout>;
  #closeNamespace: () => Promise<void>;
  #writes = new Queue();
  #reads = new Queue();
  #blobOperations = new Queue();
  #listeners = new Set<(commit: Commit) => void>();
  #sequence = 0;
  #committing?: readonly Change[];
  #inCallback = false;
  #callbackViolation?: ReplicaError;
  #closed = false;
  #lifetime = new AbortController();
  #deleting = false;
  #activeReader?: ReaderState;
  #restoreStatus: RestoreStatus;
  #shutdown?: Promise<void>;
  #failed?: ReplicaError;
  /** The replica's own reader held a snapshot when a log scrub was due: retry once that read ends. */
  #scrubAfterRead = false;

  constructor(
    writer: SqlConnection,
    reader: SqlConnection,
    files: ReplicaFiles,
    layout: ReturnType<typeof accountLayout>,
    closeNamespace: () => Promise<void>,
    restoreStatus: RestoreStatus,
    private readonly installId: string,
  ) {
    this.#writer = writer;
    this.#reader = reader;
    this.#files = files;
    this.#layout = layout;
    this.#closeNamespace = closeNamespace;
    this.#restoreStatus = restoreStatus;
  }

  get restoredFromBackup(): boolean {
    return this.#restoreStatus.restoredFromBackup;
  }

  get installMarkerLost(): boolean {
    return this.#restoreStatus.installMarkerLost;
  }

  get closeSignal(): AbortSignal {
    return this.#lifetime.signal;
  }

  /** SQLite may have committed while the native promise is still pending. */
  isCommitting(tables?: ReadonlySet<string> | ((change: Change) => boolean)): boolean {
    return this.#committing?.some(typeof tables === "function" ? tables : ({ table }) => !tables || tables.has(table)) ?? false;
  }

  /** Private, account-scoped files owned by a feature. */
  get accountDirectory(): string {
    this.#assertOpen();
    return this.#layout.directory;
  }

  /** Call after sync finishes reconciling this replica against the current install. */
  async acknowledgeRestore(): Promise<void> {
    const installId = this.installId;
    await this.#enqueueWrite(
      function* (tx) {
        const { changes } = yield* storageTransaction(tx).runInternal(
          { table: "replica_metadata" },
          "UPDATE replica_metadata SET install_id = ? WHERE singleton = 1",
          [installId],
        );
        if (changes !== 1) throw new ReplicaError("corrupt", "Missing replica install metadata.");
      },
      { restoredFromBackup: false, installMarkerLost: false },
    );
  }

  #assertOutsideCallback() {
    if (this.#inCallback) {
      this.#callbackViolation = new ReplicaError("nested-write", "Use the supplied transaction inside a replica callback.");
      throw this.#callbackViolation;
    }
  }

  #assertOpen() {
    this.#assertOutsideCallback();
    if (this.#failed) throw this.#failed;
    if (this.#closed) throw new ReplicaError("closed", "The replica is closed.");
    if (this.#deleting) throw new ReplicaError("busy", "The replica is being checked for deletion.");
  }

  #resume = <T>(fn: () => T): T => {
    this.#inCallback = true;
    try {
      const result = fn();
      if (this.#callbackViolation) throw this.#callbackViolation;
      return result;
    } finally {
      this.#callbackViolation = undefined;
      this.#inCallback = false;
    }
  };

  #enqueue<T>(queue: Queue, work: () => Promise<T>): Promise<T> {
    return queue.add(async () => {
      if (this.#failed) throw this.#failed;
      try {
        return await work();
      } catch (error) {
        throw classify(error);
      }
    });
  }

  async #file<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw classify(error, true);
    }
  }

  async #rollback(db: SqlConnection, originalError: unknown): Promise<never> {
    try {
      if (await db.inTransaction()) await db.exec("ROLLBACK");
    } catch (rollbackError) {
      this.#failed = new ReplicaError(
        "inaccessible",
        "Close and reopen the replica after transaction recovery failed.",
        new AggregateError([originalError, rollbackError]),
      );
    }
    throw this.#failed ?? classify(originalError);
  }

  async #write<T>(work: (tx: WriteTransaction) => Task<T>, restoreStatus?: RestoreStatus): Promise<T> {
    const changes = new Map<string, Change>();
    const tx = transactionContext(
      this.#writer,
      (change) => {
        changes.set(JSON.stringify([change.table, change.key]), Object.freeze({ ...change }));
      },
      true,
    );
    let result: T;
    let committed: readonly Change[] | undefined;
    try {
      await this.#limitWalGrowth();
      await this.#writer.exec("BEGIN IMMEDIATE");
      result = await executeTask(
        this.#resume(() => work(tx)),
        this.#resume,
      );
      const guards = storageTransaction(tx).commitGuards;
      if (changes.size) committed = Object.freeze([...changes.values()]);
      this.#committing = committed;
      if (guards && changes.size) {
        // The exclusive replica lease and a non-yielding check + commit keep
        // synchronous file checkpoints on one side of the durable deletion.
        await this.#writer.commitGuarded(() => this.#resume(() => guards.forEach((check) => check())));
      } else await this.#writer.exec("COMMIT");
    } catch (error) {
      return this.#rollback(this.#writer, error);
    } finally {
      this.#committing = undefined;
    }

    // Only the durable acknowledgement unlocks the catalog. Subscribers taking
    // a snapshot from this commit must already see the new install status.
    if (restoreStatus) this.#restoreStatus = restoreStatus;

    // Invalidate readers before WAL diagnostics yield. A concurrent snapshot
    // can still hold the old grants or pins after this commit.
    if (committed) {
      const commit = Object.freeze({ sequence: ++this.#sequence, changes: committed });
      for (const listener of [...this.#listeners]) {
        // Observers run in commit order. Their failures do not change the write result.
        try {
          void Promise.resolve(listener(commit)).catch(() => undefined);
        } catch {
          /* The commit is already durable. */
        }
      }
      // A write that deleted text owes a log scrub: pay it behind the writes already queued, outside this transaction.
      if (committed.some(({ table, key }) => table === "replica_log_scrub" && key !== laterLogScrub) && !this.#closed && !this.#deleting) {
        void this.#enqueue(this.#writes, () => this.#scrubLog()).catch(() => undefined);
      }
    }

    // A write can cross the soft threshold itself. Signal before returning, but
    // a diagnostic/stat error must never turn a durable commit into a rejection.
    const reader = this.#activeReader;
    if (reader && !reader.pressured) {
      try {
        this.#signalPressure(reader, await this.#walSize());
      } catch {
        // The next admission will check the WAL again.
      }
    }
    return result;
  }

  #request<T>(work: () => Promise<T>): Promise<T> {
    try {
      this.#assertOpen();
      return work();
    } catch (error) {
      const result = Promise.reject<T>(error);
      // A fire-and-forget nested request still aborts the outer callback.
      // Keep that ignored rejection from reaching the runtime as unhandled.
      if (this.#inCallback) void result.catch(() => undefined);
      return result;
    }
  }

  write<T>(work: (tx: WriteTransaction) => Task<T>): Promise<T> {
    return this.#enqueueWrite(work);
  }

  #enqueueWrite<T>(work: (tx: WriteTransaction) => Task<T>, restoreStatus?: RestoreStatus): Promise<T> {
    return this.#request(() => this.#enqueue(this.#writes, () => this.#write(work, restoreStatus)));
  }

  read<T extends Row>(sql: string, args?: readonly Binding[]): Promise<T[]> {
    return this.#request(() => {
      checkReadStatement(sql);
      return this.#read(() => this.#reader.all<T>(sql, args));
    });
  }

  #read<T>(work: () => Promise<T>, options: SnapshotOptions = {}): Promise<T> {
    return this.#reads.add(async () => {
      const reader = { ...options, pressured: false };
      this.#activeReader = reader;
      try {
        return await work();
      } catch (error) {
        throw classify(error);
      } finally {
        this.#activeReader = undefined;
        if (reader.pressured || this.#scrubAfterRead) await this.#trimAfterReader(reader.pressured);
      }
    });
  }

  async readSnapshot<T>(work: (tx: ReadTransaction) => Task<T>, options?: SnapshotOptions): Promise<T> {
    this.#assertOpen();
    return this.#read(async () => {
      const signal = options?.signal;
      if (signal?.aborted) throw new Error("Replica read cancelled.");
      const { all } = transactionContext(this.#reader, () => undefined);
      const interrupt = () => this.#reader.interrupt?.();
      // A synchronous driver resolves its SQL promises before timers can run.
      // Yield between statements so the caller can cancel that snapshot.
      const betweenSteps = signal && !this.#reader.interrupt ? () => new Promise<void>((resolve) => setTimeout(resolve, 0)) : undefined;
      signal?.addEventListener("abort", interrupt);
      try {
        await this.#reader.exec("BEGIN");
        const result = await executeTask(
          this.#resume(() => work({ all })),
          this.#resume,
          betweenSteps,
        );
        await this.#reader.exec("COMMIT");
        return result;
      } catch (error) {
        return this.#rollback(this.#reader, error);
      } finally {
        signal?.removeEventListener("abort", interrupt);
      }
    }, options);
  }

  /** Start an operation against a current snapshot. The returned check covers
   * non-SQL state (e.g. connectivity) in the same turn as dispatch. */
  async prepareDispatch(read: (tx: ReadTransaction) => Task<() => void>, tables?: ReadonlySet<string>) {
    const sequence = this.#sequence;
    const check = await this.readSnapshot(read);
    return async <T>(start: () => Promise<T>): Promise<T> => {
      this.#assertOpen();
      if (sequence === this.#sequence && !this.isCommitting(tables)) {
        check();
        return start();
      }
      // A commit overlapped the snapshot. Re-evaluate the exact selection once
      // on the writer lane, after releasing the reader. Never hold the writer
      // across the operation or even start it inside a transaction.
      const { pending } = await this.#enqueue(this.#writes, async () => {
        const current = await this.#write(({ all }) => read({ all }));
        this.#assertOpen();
        current();
        return { pending: start() };
      });
      return pending;
    };
  }

  subscribe(listener: (commit: Commit) => void): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async #checkpoint(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): Promise<{ busy: number; log: number; checkpointed: number }> {
    const [result] = await this.#writer.all<{ busy: number; log: number; checkpointed: number }>(`PRAGMA wal_checkpoint(${mode})`);
    if (!result) throw new Error("SQLite did not return the checkpoint status.");
    return result;
  }

  #walSize(): Promise<number> {
    const wal = child(this.#layout.directory, databaseName + "-wal");
    return this.#file(async () => ((await this.#files.exists(wal)) ? this.#files.size(wal) : 0));
  }

  #signalPressure(reader: ReaderState, bytes: number) {
    if (reader !== this.#activeReader || reader.pressured || bytes < walLimitBytes) return;
    reader.pressured = true;
    void Promise.resolve()
      .then(() => reader.onRefreshRequested?.())
      .catch(() => undefined);
  }

  async #limitWalGrowth() {
    const reader = this.#activeReader;
    if (!reader) return;
    const bytes = await this.#walSize();
    this.#signalPressure(reader, bytes);
    if (bytes < walHardLimitBytes || reader !== this.#activeReader) return;
    const { busy, log, checkpointed } = await this.#checkpoint();
    if (reader === this.#activeReader && (busy || checkpointed < log)) {
      throw new ReplicaError("wal-reader-limit", "A long-lived reader is pinning the replica WAL past the 128 MiB hard limit. Refresh the snapshot and retry.");
    }
  }

  #trimAfterReader(pressured: boolean) {
    // The reader has committed or rolled back, and its lane remains occupied
    // until the writer finishes maintenance.
    return this.#enqueue(this.#writes, async () => {
      this.#scrubAfterRead = false;
      // An owed log scrub truncates the log too.
      if (await owesLogScrub(this.#writer)) {
        await this.#scrubLog();
        return;
      }
      if (!pressured) return;
      await this.#writer.exec("PRAGMA busy_timeout = 0");
      try {
        await this.#checkpoint("TRUNCATE");
      } finally {
        await this.#writer.exec("PRAGMA busy_timeout = 2500");
      }
    }).catch(() => undefined);
  }

  async checkpoint(): Promise<{ busy: number; log: number; checkpointed: number }> {
    this.#assertOpen();
    return this.#enqueue(this.#writes, () => this.#checkpoint());
  }

  /**
   * Pays an owed log scrub (`oweLogScrub`): folds the write-ahead log into the database and truncates it to zero bytes,
   * so no earlier version of a page that held deleted text stays in the log file. On the writer lane, outside any
   * write transaction. Every commit that owes one queues it; the search removal worker calls it after its scrub, and
   * opening and closing pay what is still owed. A reader holding a snapshot keeps the log from being truncated: the
   * checkpoint returns busy at once, and the debt stays for the next try: as soon as the replica's next read ends (holding
   * its lane, as after WAL pressure), whichever reader made it busy. Returns whether nothing is owed any more.
   */
  async scrubLog(): Promise<boolean> {
    this.#assertOpen();
    // Most calls find nothing owed: answer from the reader, without a turn on the writer.
    if (!(await this.#read(() => owesLogScrub(this.#reader)))) return true;
    return this.#enqueue(this.#writes, () => this.#scrubLog());
  }

  async #scrubLog(): Promise<boolean> {
    if (!(await owesLogScrub(this.#writer))) return true;
    await this.#writer.exec("PRAGMA busy_timeout = 0");
    let busy: number;
    try {
      ({ busy } = await this.#checkpoint("TRUNCATE"));
    } finally {
      await this.#writer.exec("PRAGMA busy_timeout = 2500");
    }
    if (busy) {
      // Retried as the replica's next read ends, whatever reads now: the read that made it busy may have ended during
      // the awaits above, and another connection's snapshot ends unseen.
      this.#scrubAfterRead = true;
      return false;
    }
    // Only now, and on its own: a process killed before this checkpoints again at the next try. No commit is announced
    // for this bookkeeping row, and the frame it writes holds nothing of a page.
    await this.#writer.exec("DELETE FROM replica_log_scrub");
    return true;
  }

  async [prepareReplicaDeletion](authorize: (db: SqlConnection) => Promise<void>): Promise<void> {
    this.#assertOutsideCallback();
    if (this.#closed) throw new ReplicaError("closed", "The replica is closed.");
    this.#deleting = true;
    try {
      await this.#blobOperations.drain();
      await Promise.all([this.#writes.drain(), this.#reads.drain()]);
      await authorize(this.#reader);
      await this[shutdownReplica]();
    } finally {
      this.#deleting = false;
    }
  }

  close(): Promise<void> {
    this.#assertOutsideCallback();
    return this.#closeNamespace();
  }

  /** Manager only. Stops new admissions, then drains queued reads/writes before releasing the file lease. */
  [shutdownReplica](): Promise<void> {
    this.#closed = true;
    this.#lifetime.abort();
    this.#shutdown ??= (async () => {
      // Accepted file jobs may still need to publish their registry transaction.
      await this.#blobOperations.drain();
      await Promise.all([this.#writes.drain(), this.#reads.drain()]);
      this.#listeners.clear();
      await this.#reader.close();
      // With the reader closed, nothing keeps an owed scrub from truncating the log; closing the writer then removes it.
      if (!this.#failed) await this.#scrubLog().catch(() => undefined);
      await this.#writer.close();
    })();
    return this.#shutdown;
  }

  #stage(id: string): string {
    if (!stagingId.test(id)) throw new TypeError("Invalid replica staging ID.");
    return child(this.#layout.staging, id);
  }

  #original(hash: string): string {
    if (!originalHash.test(hash)) throw new TypeError("Expected a lowercase SHA-256 digest.");
    return child(this.#layout.originals, hash);
  }

  #blob<T>(work: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    return this.#enqueue(this.#blobOperations, work);
  }

  #authoredStage(id: string): string {
    return this.#stage(id) + ".authored";
  }

  async hasAuthoredStaging(): Promise<boolean> {
    return this.#blob(() =>
      this.#file(async () => {
        for await (const _stage of authoredStages(this.#files, this.#layout)) return true;
        return false;
      }),
    );
  }

  countAuthoredStaging(): Promise<number> {
    return this.#blob(() =>
      this.#file(async () => {
        let count = 0;
        for await (const _stage of authoredStages(this.#files, this.#layout)) count++;
        return count;
      }),
    );
  }

  async createStaging({ authored = false, resumeId }: { authored?: boolean; resumeId?: string } = {}): Promise<string> {
    if (authored && resumeId) throw new TypeError("Only download stages can be resumed here.");
    return this.#blob(() =>
      this.#file(async () => {
        const id = resumeId ?? this.#files.randomId();
        const path = this.#stage(id);
        if (resumeId && (await this.#files.exists(this.#authoredStage(id)))) {
          throw new ReplicaError("pending-work", "An authored stage cannot resume a download.");
        }
        if (!resumeId || !(await this.#files.exists(path))) await this.#files.create(path, true);
        if (authored) await this.#files.create(this.#authoredStage(id), true);
        return id;
      }),
    );
  }

  /** A picker copy is disposable until its feature commits a publication. */
  createAuthoredFile(): Promise<{ id: string; path: string }> {
    return this.#blob(() => this.#file(async () => {
      const id = this.#files.randomId();
      const path = this.#stage(id);
      await this.#files.create(path + ".provisional", true);
      await this.#files.sync(this.#layout.staging);
      await this.#files.create(path, true);
      return { id, path };
    }));
  }

  async hasProvisionalStage(id: string): Promise<boolean> {
    return !this.#closed && (await this.#file(() => this.#files.exists(this.#stage(id) + ".provisional"))) && !this.#closed;
  }

  /** The picker owns this copy until it becomes eligible for publication, even after the replica closes. */
  async discardPickerStage(id: string): Promise<void> {
    const path = this.#stage(id);
    await this.#file(async () => {
      await this.#files.remove(path);
      await this.#files.remove(path + ".provisional");
    });
  }

  async authoredUploadSource(hash: string) {
    const path = await this.originalPath(hash);
    return path ? { path, temporaryDirectory: this.#layout.caches } : undefined;
  }

  async appendStaging(id: string, bytes: Uint8Array): Promise<void> {
    const path = this.#stage(id);
    return this.#blob(async () => {
      const match = await this.#publication(id);
      if (match) throw new ReplicaError("blob-integrity", "The staging ID has already been published.");
      await this.#file(() => this.#files.append(path, bytes));
    });
  }

  async stagingSize(id: string): Promise<number> {
    const path = this.#stage(id);
    return this.#blob(() => this.#file(() => this.#files.size(path)));
  }

  /** What was staged, for bytes that the server lists no digest of. */
  async digestStaging(id: string): Promise<{ hash: string; size: number }> {
    const path = this.#stage(id);
    return this.#blob(() => this.#file(() => this.#files.digest(path)));
  }

  async discardStaging(id: string): Promise<void> {
    const path = this.#stage(id);
    return this.#blob(() =>
      this.#file(async () => {
        await this.#files.remove(path);
        await this.#files.remove(this.#authoredStage(id));
        await this.#files.remove(path + ".provisional");
      }),
    );
  }

  async discardDownloadedStaging(id: string): Promise<void> {
    const path = this.#stage(id);
    return this.#blob(() =>
      this.#file(async () => {
        if (!(await this.#files.exists(this.#authoredStage(id)))) await this.#files.remove(path);
      }),
    );
  }

  /** Run after the terminal storage transaction, with account producers fenced. */
  async removeDownloadedFiles(): Promise<void> {
    await this.#blob(async () => {
      const kept = new Set(
        (await this.#enqueue(this.#writes, () => this.#writer.all<{ hash: string }>("SELECT hash FROM replica_blobs"))).map(({ hash }) => hash),
      );
      await this.#file(async () => {
        for (const hash of await this.#files.list(this.#layout.originals)) {
          if (!kept.has(hash) && !(await this.#files.exists(child(this.#layout.authored, hash)))) {
            await this.#files.remove(child(this.#layout.originals, hash));
          }
        }
        for (const file of await this.#files.list(this.#layout.staging)) {
          if (file.endsWith(".authored") || file.endsWith(".provisional")) continue;
          if (!stagingId.test(file) || !(await this.#files.exists(this.#authoredStage(file)))) {
            await this.#files.remove(child(this.#layout.staging, file));
          }
        }
        await this.#files.remove(this.#layout.caches);
        await this.#files.mkdir(this.#layout.caches, true);
      });
    });
    const checkpoint = await this.#enqueue(this.#writes, () => this.#checkpoint("TRUNCATE"));
    if (checkpoint.busy) throw new ReplicaError("busy", "Retry clearing the recovery journal after readers finish.");
  }

  #publication(id: string): Promise<{ hash: string } | undefined> {
    return this.#enqueue(this.#writes, async () => {
      const [row] = await this.#writer.all<{ hash: string }>("SELECT hash FROM replica_blob_publications WHERE stage_id = ?", [id]);
      return row;
    });
  }

  async #clearPublication(id: string, hash: string) {
    await this.#file(async () => {
      await this.#files.remove(this.#stage(id));
      await this.#files.remove(this.#authoredStage(id));
      await this.#files.remove(this.#stage(id) + ".provisional");
    });
    await this.#enqueue(this.#writes, () =>
      this.#write((tx) =>
        storageTransaction(tx).runInternal({ table: "replica_blob_publications", key: hash }, "DELETE FROM replica_blob_publications WHERE stage_id = ?", [id]),
      ),
    );
  }

  /** Called under the startup lease, before a handle is exposed. */
  async [reconcilePublications](): Promise<void> {
    const leftovers = await this.#file(() => this.#files.list(this.#layout.staging));
    const rows = await this.#writer.all<{ stage_id: string; hash: string; size: number }>(
      `SELECT p.stage_id, p.hash, b.size FROM replica_blob_publications p JOIN replica_blobs b ON b.hash = p.hash`,
    );
    const registered = new Set((await this.#writer.all<{ hash: string }>("SELECT hash FROM replica_blobs")).map(({ hash }) => hash));
    const publications = new Set(rows.map(({ stage_id }) => stage_id));
    const names = new Set(leftovers);
    const bare = leftovers.filter((id) => stagingId.test(id) && !names.has(id + ".authored") && !names.has(id + ".provisional"));
    const modifiedAt = this.#files.modifiedAt?.bind(this.#files);
    const referenced = new Set(publications);
    if (bare.length && modifiedAt) {
      const tables = new Set((await this.#writer.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")).map(({ name }) => name));
      for (const [table, column] of [["download_assets", "stage"], ["sync_page_staging", "stage_id"], ["page_cover_drafts", "upload_id"]] as const) {
        if (!tables.has(table)) continue;
        for (const { id } of await this.#writer.all<{ id: string }>(`SELECT ${column} AS id FROM ${table} WHERE ${column} IS NOT NULL`)) referenced.add(id);
      }
    }
    for (const name of leftovers) {
      if (/^\.[a-f0-9]{32}\.publish$/.test(name)) await this.#file(() => this.#files.remove(child(this.#layout.staging, name)));
    }
    for (const row of rows) {
      const original = this.#original(row.hash);
      const staged = this.#stage(row.stage_id);
      if (await this.#file(() => this.#files.exists(staged))) {
        const verified = await this.#file(async () => (await this.#files.exists(original)) ? this.#files.digest(original) : undefined);
        if (verified?.hash !== row.hash || verified.size !== row.size) {
          // The committed stage is still the recoverable input if its original is damaged.
          await this.#file(() => this.#files.remove(staged + ".provisional"));
          continue;
        }
      }
      await this.#clearPublication(row.stage_id, row.hash);
    }
    for (const name of leftovers) {
      const id = name.slice(0, 32);
      if (/^[a-f0-9]{32}\.provisional$/.test(name) && !publications.has(id)) await this.discardStaging(id);
    }
    await this.#file(async () => {
      if (modifiedAt) {
        const cutoff = Date.now() - 86_400_000;
        for (const id of bare) {
          if (referenced.has(id)) continue;
          const path = this.#stage(id);
          if (await modifiedAt(path) < cutoff) await this.#files.remove(path);
        }
      }
      for (const directory of [this.#layout.originals, this.#layout.authored]) {
        for (const name of await this.#files.list(directory)) {
          if (originalHash.test(name) && !registered.has(name)) await this.#files.remove(child(directory, name));
        }
      }
      await this.#sweepCoverSpools(Date.now()).catch(() => undefined);
    });
  }

  async publishBlob(
    id: string,
    manifest: BlobManifest,
    commit?: (tx: WriteTransaction, fingerprint?: FileFingerprint) => Task<void>,
    options?: { onCleanupError: (error: unknown) => void },
  ): Promise<void> {
    const staged = this.#stage(id);
    const { hash, size, owner, pendingUploadId, hold } = manifest;
    const original = this.#original(hash);
    if (!Number.isSafeInteger(size) || size < 0 || !owner || pendingUploadId === "") throw new TypeError("Invalid original size or owner.");
    return this.#blob(async () => {
      const publication = await this.#publication(id);
      if (publication && publication.hash !== hash) throw new ReplicaError("blob-integrity", "The staging ID has already been published for another digest.");
      const [row] = await this.#enqueue(this.#writes, () =>
        this.#writer.all<BlobRow & { owned: number }>(
          `SELECT size, backed_up, EXISTS(SELECT 1 FROM replica_blob_owners WHERE hash = b.hash AND owner = ?) AS owned
         FROM replica_blobs b WHERE hash = ?`,
          [owner, hash],
        ),
      );
      const { hasStage, fingerprint } = await this.#file(async () => {
        if (row && row.size !== size) throw new ReplicaError("blob-integrity", "The saved original has a different size.");
        const hasOriginal = await this.#files.exists(original);
        const hasStage = await this.#files.exists(staged);
        if (!hasStage && (!hasOriginal || (!row?.owned && !(commit && row)))) throw new ReplicaError("blob-integrity", "The staged original is missing.");
        if (hasStage) {
          const marker = this.#authoredStage(id);
          if (pendingUploadId && !(await this.#files.exists(marker))) await this.#files.create(marker, true);
          if (!pendingUploadId && (await this.#files.exists(marker))) {
            throw new ReplicaError("pending-work", "Publishing an authored stage requires a pending upload ID.");
          }
        }
        const arrived = hasStage ? await this.#files.digest(staged) : undefined;
        if (arrived && (arrived.hash !== hash || arrived.size !== size)) {
          throw new ReplicaError("blob-integrity", "The stage does not match the advertised digest and size.");
        }
        const existing = hasOriginal ? await this.#files.digest(original) : undefined;
        const replace = existing && (existing.hash !== hash || existing.size !== size);
        if (replace && !(commit && arrived)) {
          throw new ReplicaError("blob-integrity", "The original does not match the advertised digest and size.");
        }
        if (hasStage) await this.#files.sync(staged);
        if (!hasOriginal || replace) {
          const temporary = child(this.#layout.staging, `.${id}.publish`);
          await this.#files.remove(temporary);
          // Keep the staging inode until the registry and ownership commit. APFS
          // clones share blocks, so a failed publication retains the only input.
          await this.#files.copy(staged, temporary, true);
          if (replace) await this.#files.replace(temporary, original);
          else await this.#files.move(temporary, original);
        }
        if (pendingUploadId || row?.backed_up) {
          const marker = child(this.#layout.authored, hash);
          if (!(await this.#files.exists(marker))) await this.#files.create(marker, false);
        }
        await this.#files.protect(original, !(pendingUploadId || row?.backed_up));
        await this.#files.sync(original);
        await this.#files.sync(this.#layout.originals);
        return { hasStage, fingerprint: commit ? await this.#files.fingerprint?.(original) : undefined };
      });
      await this.#enqueue(this.#writes, () =>
        this.#write(function* (tx) {
          if (commit) yield* commit(tx, fingerprint);
          const writer = storageTransaction(tx);
          yield* writer.runInternal(
            { table: "replica_blobs", key: hash },
            `INSERT INTO replica_blobs(hash, size, verified, backed_up) VALUES (?, ?, 1, ?)
           ON CONFLICT(hash) DO UPDATE SET backed_up = max(backed_up, excluded.backed_up)`,
            [hash, size, pendingUploadId ? 1 : 0],
          );
          yield* writer.runInternal(
            { table: "replica_blob_owners", key: hash },
            "INSERT INTO replica_blob_owners(hash, owner) VALUES (?, ?) ON CONFLICT DO NOTHING",
            [hash, owner],
          );
          if (hold) yield* holdBlob(tx, hash, hold);
          if (pendingUploadId) {
            yield* writer.runInternal(
              { table: "replica_blob_holds", key: hash },
              `INSERT INTO replica_blob_holds(hash, holder_kind, holder_id, reason)
             SELECT ?, 'upload', ?, 'pending_upload' WHERE NOT EXISTS (
               SELECT 1 FROM replica_blob_upload_receipts WHERE hash = ? AND upload_id = ?
               UNION ALL SELECT 1 FROM replica_blob_upload_abandonments WHERE hash = ? AND upload_id = ?
             ) ON CONFLICT DO NOTHING`,
              [hash, pendingUploadId, hash, pendingUploadId, hash, pendingUploadId],
            );
          }
          if (hasStage) {
            yield* writer.runInternal(
              { table: "replica_blob_publications", key: hash },
              "INSERT INTO replica_blob_publications VALUES (?, ?) ON CONFLICT DO NOTHING",
              [id, hash],
            );
          }
        }),
      );
      if (hasStage || publication) {
        try {
          await this.#clearPublication(id, hash);
        } catch (error) {
          if (!options) throw error;
          options.onCleanupError(error);
        }
      }
    });
  }

  /** A path is issued only for a registered, verified original in this namespace. */
  async originalPath(hash: string): Promise<string | null> {
    const path = this.#original(hash);
    return this.#blob(async () => {
      const [row] = await this.#enqueue(this.#writes, () => this.#writer.all("SELECT hash FROM replica_blobs WHERE hash = ? AND verified = 1", [hash]));
      return row && (await this.#file(() => this.#files.exists(path))) ? path : null;
    });
  }

  async collectBlob(hash: string): Promise<boolean> {
    const path = this.#original(hash);
    return this.#blob(async () => {
      const { deleted, referenced } = await this.#enqueue(this.#writes, async () => {
        const result = await this.#write((tx) =>
          storageTransaction(tx).runInternal(
            { table: "replica_blobs", key: hash },
            `DELETE FROM replica_blobs WHERE hash = ?
             AND NOT EXISTS (SELECT 1 FROM replica_blob_owners WHERE hash = ?)
             AND NOT EXISTS (SELECT 1 FROM replica_blob_holds WHERE hash = ?)`,
            [hash, hash, hash],
          ),
        );
        const stillRegistered = result.changes === 0 && (await this.#writer.all("SELECT hash FROM replica_blobs WHERE hash = ?", [hash])).length > 0;
        return { deleted: result.changes > 0, referenced: stillRegistered };
      });
      if (referenced) {
        await this.#restoreDownloadBackupPolicy(hash, path);
        return false;
      }
      const existed = await this.#file(async () => {
        await this.#files.remove(child(this.#layout.authored, hash));
        if (!(await this.#files.exists(path))) return false;
        await this.#files.remove(path);
        return true;
      });
      return existed || deleted;
    });
  }

  /**
   * Publishing an authored draft over a downloaded original brings the shared file into backup. Once the last authored
   * owner let go and only downloads or icons still need the file, exclude it from backup again, as a download alone
   * would have it. Runs on the blob queue, where every publication runs, so no authored owner can arrive meanwhile.
   */
  async #restoreDownloadBackupPolicy(hash: string, path: string) {
    const eligible = await this.#enqueue(this.#writes, () =>
      this.#writer.all(`SELECT 1 AS eligible FROM replica_blobs WHERE hash = ? AND backed_up = 1 AND ${onlyRegenerable}`, [hash, hash, hash]),
    );
    if (!eligible.length) return;
    const marker = child(this.#layout.authored, hash);
    // Exclude the file before the registry says so: an interruption leaves a re-runnable purge, never authored work outside backup.
    await this.#file(async () => {
      if (await this.#files.exists(path)) await this.#files.protect(path, true);
      await this.#files.remove(marker);
    });
    const updated = await this.#enqueue(this.#writes, () =>
      this.#write((tx) =>
        storageTransaction(tx).runInternal(
          { table: "replica_blobs", key: hash },
          `UPDATE replica_blobs SET backed_up = 0 WHERE hash = ? AND backed_up = 1 AND ${onlyRegenerable}`,
          [hash, hash, hash],
        ),
      ),
    );
    if (updated.changes) return;
    await this.#file(async () => {
      if (!(await this.#files.exists(marker))) await this.#files.create(marker, false);
      if (await this.#files.exists(path)) await this.#files.protect(path, false);
    });
  }

  /**
   * Remove cover upload bodies left behind when iPadOS ended the app during preparation or upload. A body younger
   * than the longest cover transfer may still be in use and stays. Drafts keep their bytes as originals, never here.
   */
  async #sweepCoverSpools(now: number) {
    const modifiedAt = this.#files.modifiedAt?.bind(this.#files);
    // Best effort: a leftover body only takes space until the next attempt or cache purge, so it never blocks opening.
    const names = modifiedAt && (await this.#files.exists(this.#layout.caches)) ? await this.#files.list(this.#layout.caches).catch(() => []) : [];
    for (const name of names) {
      if (!coverSpool.test(name)) continue;
      const path = child(this.#layout.caches, name);
      const modified = await modifiedAt!(path).catch(() => undefined);
      if (modified !== undefined && modified < now - coverSpoolLifetimeMs) await this.#files.remove(path).catch(() => undefined);
    }
  }

  async removeCaches(): Promise<void> {
    return this.#blob(() =>
      this.#file(async () => {
        await this.#files.remove(this.#layout.caches);
        await this.#files.mkdir(this.#layout.caches, true);
      }),
    );
  }
}
