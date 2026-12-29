import { ConnectionError, canRetry } from "../connection/errors";
import type { FileImportJob } from "../reuse/fileImport";
import type { RefusedKeys } from "../reuse/rowKeys";
import type { StorageLimitReason } from "../reuse/storage";
import { maxCsvBytes } from "./csv";
import type { Destination } from "./destinations";
import { fileSelectionError } from "./sources";

export const maxUploadFiles = 1_000;
export const maxUploadMb = 500;
export const maxUploadBytes = maxUploadMb * 1024 * 1024;
const receiptLifetime = 30 * 24 * 60 * 60 * 1000;

export function uuid7(random: string, time: number) {
  const clock = time.toString(16).padStart(12, "0");
  return clock.slice(0, 8) + "-" + clock.slice(8) + "-7" + random.slice(15);
}

export function sourceLimit(files: readonly Source[], csv: boolean) {
  if (!files.length || files.length > (csv ? 1 : maxUploadFiles)) return "tooManyFiles";
  if (files.reduce((total, file) => total + file.size, 0) > (csv ? maxCsvBytes : maxUploadBytes)) return "uploadTooLarge";
}

type State = "sending" | "processing" | "review" | "done" | "failed" | "unknown" | "cancelled";
type Reason =
  | "offline"
  | "rateLimited"
  | "retrying"
  | "generationChanged"
  | "receiptExpired"
  | "jobUnavailable"
  | "permission"
  | "failed"
  | "tooLarge"
  | "damagedCopy"
  | "diskFull"
  | "cancelledUnknown";

export type Source = { name: string; size: number; hash?: string };
export type UndoResult = { job: FileImportJob; trashed: number; leftInPlace?: number };
export type CsvResult = { imported: number; createdColumns: string[]; ignoredColumns: string[]; /** Rows that kept the key the file has. */ keptKeys?: number };
export type WriteContext = { generation: string; session: string };
export type WriteAttempt = WriteContext & { key: string; startedAt: number };
export type ImportRecord = {
  id: string;
  account: string;
  destination: Destination;
  files: Source[];
  startedAt: number;
  createColumns?: boolean;
  /** A CSV: whether its rows keep the keys it has. Absent in jobs from before it was asked. */
  keepKeys?: boolean;
  attempt?: WriteAttempt;
  pendingUndo?: WriteAttempt;
  state: State;
  reason?: Reason;
  retryAt?: number;
  job?: FileImportJob;
  csv?: CsvResult;
  undoUnavailable?: boolean;
  undoCounts?: Omit<UndoResult, "job">;
  possiblySent?: boolean;
  previousAttemptMayHaveLanded?: boolean;
  reconcileUntil?: number;
  retries?: number;
  retryPaused?: boolean;
  limitMessage?: string;
  errorCode?: string;
  /** The keys the server refused: nothing was imported. */
  refusedKeys?: RefusedKeys;
  /** Which limit refused the upload itself. A job that failed later has its own `errorReason`. */
  errorReason?: StorageLimitReason;
};

class JournalError extends Error {}

type Journal = {
  read(): Promise<ImportRecord[]>;
  save(record: ImportRecord): Promise<void>;
  removeFiles(id: string): Promise<void>;
  end(preserve?: boolean): Promise<void>;
};

type Operations = {
  context(): Promise<WriteContext | undefined>;
  /** With the database a CSV went into: its rows too. */
  refresh(databaseId?: string): Promise<unknown>;
  submit(
    record: ImportRecord,
    signal: AbortSignal,
    progress: (percent: number) => void,
    dispatch: () => Promise<void>,
  ): Promise<{ job: FileImportJob } | { csv: CsvResult }>;
  status(workspaceId: string, signal: AbortSignal): Promise<FileImportJob | null>;
  undo(job: FileImportJob, attempt: WriteAttempt, signal: AbortSignal): Promise<UndoResult>;
  now(): number;
  key(now: number): string;
  id(): string;
};

export function importedContent(job: FileImportJob) {
  return job.report.pages + job.report.databases + job.report.rows > 0;
}

export function fileUndoAvailable(job: FileImportJob | undefined) {
  return !!job && job.status !== "running" && !job.undone && importedContent(job);
}

export function unfinishedImport(row: ImportRecord) {
  return row.state === "sending" || row.state === "processing" || row.state === "review" || !!row.pendingUndo;
}

export class ImportJobs {
  private records = new Map<string, ImportRecord>();
  private running = new Map<string, AbortController>();
  private observers = new Set<() => void>();
  private snapshot: readonly ImportRecord[] = [];
  private loading?: Promise<void>;
  private pumping?: Promise<void>;
  private progress = new Map<string, number>();
  private online = false;
  private ended = false;
  private blockedUntil = 0;

  constructor(
    private account: string,
    private journal: Journal,
    private api: Operations,
  ) {}

  getSnapshot = () => this.snapshot;
  percent = (id: string) => this.progress.get(id);
  subscribe = (listener: () => void) => {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  };

  load() {
    return (this.loading ??= this.journal
      .read()
      .then((rows) => {
        if (this.ended) return;
        for (const row of rows) {
          this.records.set(row.id, row);
          if (row.reason === "rateLimited") this.blockedUntil = Math.max(this.blockedUntil, row.retryAt ?? 0);
        }
        this.publish();
      })
      .catch((error: unknown) => {
        this.loading = undefined;
        throw error;
      }));
  }

  connected(online: boolean) {
    this.online = online;
  }

  private publish() {
    this.snapshot = [...this.records.values()].sort((a, b) => b.startedAt - a.startedAt);
    for (const listener of this.observers) listener();
  }

  private async save(record: ImportRecord) {
    if (this.ended) return;
    await this.journal.save(record).catch((cause: unknown) => {
      throw new JournalError("Could not save an import.", { cause });
    });
    if (this.ended) return;
    this.records.set(record.id, record);
    this.publish();
  }

  private async finish(record: ImportRecord) {
    await this.save(record);
    if (this.ended) return;
    await this.journal.removeFiles(record.id).catch((cause: unknown) => {
      throw new JournalError("Could not remove import files.", { cause });
    });
  }

  private newAttempt(context: WriteContext): WriteAttempt {
    const startedAt = this.api.now();
    return { ...context, key: this.api.key(startedAt), startedAt };
  }

  private async withJob(id: string, work: (signal: AbortSignal) => Promise<void>) {
    if (this.ended || this.running.has(id)) return;
    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      await work(controller.signal);
    } finally {
      this.running.delete(id);
      if (this.progress.delete(id)) this.publish();
    }
  }

  start(id: string, destination: Destination, files: Source[], createColumns?: boolean, keepKeys?: boolean) {
    return this.withJob(id, async (signal) => {
      await this.load();
      if (sourceLimit(files, !!destination.databaseId)) throw new Error("The files exceed the import limits.");
      if (!destination.databaseId && fileSelectionError(files)) throw new Error("The file selection is not supported.");
      if (!this.online || signal.aborted || this.records.has(id)) return;
      const context = await this.api.context();
      if (!context) throw new Error("The catalog is unavailable.");
      if (!this.online || signal.aborted) return;
      const attempt = this.newAttempt(context);
      const record: ImportRecord = {
        id,
        account: this.account,
        destination,
        files,
        startedAt: attempt.startedAt,
        createColumns,
        keepKeys,
        attempt,
        state: "sending",
        possiblySent: false,
      };
      // Persist the whole attempt before opening a network request.
      await this.save(record);
      if (this.online && this.blockedUntil <= this.api.now() && !signal.aborted) await this.advance(record, signal);
    });
  }

  tick() {
    return (this.pumping ??= this.pump().finally(() => {
      this.pumping = undefined;
    }));
  }

  private async pump() {
    if (!this.online || this.ended || this.blockedUntil > this.api.now()) return;
    await this.load();
    if (!this.online || this.ended) return;
    for (const record of this.snapshot) {
      if (!this.online || this.ended || this.blockedUntil > this.api.now()) break;
      if (record.retryPaused || (record.retryAt ?? 0) > this.api.now()) continue;
      if (record.reconcileUntil) {
        await this.withJob(record.id, () => this.checkStoppedImport(record));
      } else if (record.pendingUndo || record.state === "sending" || record.state === "processing") {
        await this.withJob(record.id, (signal) => this.advance(record, signal));
      }
    }
  }

  private async advance(record: ImportRecord, signal: AbortSignal) {
    if (signal.aborted || !this.online || this.ended) return;
    const previouslySent = record.possiblySent !== false;
    const undo = record.pendingUndo;
    try {
      if (undo || record.state === "sending") {
        const attempt = undo ?? record.attempt!;
        if (this.api.now() >= attempt.startedAt + receiptLifetime) {
          if (undo) await this.save({ ...record, pendingUndo: undefined, undoUnavailable: true, reason: "receiptExpired" });
          else await this.finish({ ...record, state: "unknown", reason: "receiptExpired" });
          return;
        }
        if (undo && record.job) {
          const { job, ...undoCounts } = await this.api.undo(record.job, undo, signal);
          if (!signal.aborted) {
            await this.save({ ...record, job, undoCounts, pendingUndo: undefined, reason: undefined, retryAt: undefined, retries: undefined });
            this.refreshCatalog();
          }
        } else {
          const answer = await this.api.submit(
            record,
            signal,
            (percent) => {
              if (signal.aborted) return;
              this.progress.set(record.id, percent);
              this.publish();
            },
            async () => {
              if (signal.aborted || this.ended) throw new ConnectionError("cancelled");
              if (record.possiblySent === false) {
                record = { ...record, possiblySent: true };
                await this.save(record);
              }
              if (signal.aborted || this.ended) throw new ConnectionError("cancelled");
            },
          );
          if (signal.aborted) return;
          const cleared = { ...record, reason: undefined, retryAt: undefined, retries: undefined, retryPaused: undefined };
          if ("csv" in answer) {
            await this.finish({ ...cleared, state: "done", csv: answer.csv });
            this.refreshCatalog(record.destination.databaseId);
          } else {
            await this.save({ ...cleared, state: "processing", job: answer.job, retryAt: this.api.now() + 1_500 });
          }
        }
      } else {
        const job = await this.api.status(record.destination.workspaceId, signal);
        if (signal.aborted) return;
        if (!job || job.id !== record.job?.id) {
          await this.finish({ ...record, state: "unknown", reason: "jobUnavailable", undoUnavailable: true });
          this.refreshCatalog();
        } else {
          const updated = { ...record, job, reason: undefined, retries: undefined };
          if (job.status === "running") await this.save({ ...updated, retryAt: this.api.now() + 1_500 });
          else {
            await this.finish({ ...updated, state: job.status, retryAt: undefined });
            this.refreshCatalog();
          }
        }
      }
    } catch (error) {
      if (error instanceof JournalError) throw error;
      if (!signal.aborted) {
        // A refusal before transport only proves this attempt was unsent.
        const unsent = error instanceof ConnectionError && error.details.delivery === "unsent" && !previouslySent;
        await this.refused(unsent ? { ...record, possiblySent: false } : record, error, signal);
      }
    }
  }

  private refreshCatalog(databaseId?: string) {
    void this.api.refresh(databaseId).catch(() => undefined);
  }

  private async refused(record: ImportRecord, error: unknown, signal: AbortSignal) {
    const fault = error instanceof ConnectionError ? error : undefined;
    const code = fault?.details.serverCode;
    if (fault?.code === "throttled") {
      const retryAt = this.api.now() + (fault.details.retryAfterMs ?? 5_000);
      this.blockedUntil = Math.max(this.blockedUntil, retryAt);
      return this.save({ ...record, retryAt, reason: "rateLimited" });
    }
    if (fault?.code === "server_error" || fault?.code === "malformed" || fault?.code === "response_too_large") {
      const retries = (record.retries ?? 0) + 1;
      const retryPaused = retries > 5;
      return this.save({
        ...record,
        retries,
        retryPaused,
        retryAt: retryPaused ? undefined : this.api.now() + Math.min(60_000, 5_000 * 2 ** (retries - 1)),
        reason: retryPaused ? "failed" : "retrying",
      });
    }
    if ((fault && canRetry(fault)) || code === "import_running") {
      const reason = fault?.code === "offline" || fault?.code === "timeout" ? "offline" : "retrying";
      return this.save({ ...record, retryAt: this.api.now() + 5_000, reason });
    }
    if (record.pendingUndo) {
      if (code === "mobile_generation_changed") this.refreshCatalog();
      return this.save({ ...record, pendingUndo: undefined, undoUnavailable: true, reason: "jobUnavailable" });
    }
    if (code === "mobile_generation_changed" && record.state === "sending") {
      await this.save({ ...record, state: "review", reason: "generationChanged", retryAt: undefined });
      this.refreshCatalog();
      return;
    }
    if (code === "import_session_changed" && record.possiblySent === false) {
      await this.api.refresh();
      const context = await this.api.context();
      if (signal.aborted) return;
      if (!context || context.session === record.attempt?.session) {
        return this.save({ ...record, reason: "retrying", retryAt: this.api.now() + 5_000 });
      }
      if (context.generation !== record.attempt?.generation) {
        return this.save({ ...record, state: "review", reason: "generationChanged" });
      }
      return this.save({ ...record, attempt: this.newAttempt(context), reason: undefined, retryAt: undefined });
    }
    if (code === "expired" || code === "import_session_changed" || code === "idempotency_key_reused") {
      return this.finish({ ...record, state: "unknown", reason: "receiptExpired", retryPaused: undefined });
    }
    if (code === "import_disk_full") {
      return this.save({ ...record, reason: "diskFull", retryPaused: true, retryAt: undefined });
    }
    if (code === "import_copy_changed") {
      const state = record.possiblySent !== false || record.previousAttemptMayHaveLanded ? "unknown" : "failed";
      return this.finish({ ...record, state, reason: "damagedCopy" });
    }
    const reason =
      fault?.details.status === 413
        ? "tooLarge"
        : fault?.details.status === 403 || fault?.details.status === 404 || fault?.details.status === 423
          ? "permission"
          : "failed";
    return this.finish({
      ...record,
      state: "failed",
      reason,
      errorCode: code,
      errorReason: fault?.details.storageReason,
      limitMessage: fault?.details.importLimitMessage ?? fault?.details.refusal,
      ...(fault?.details.refusedKeys?.total && { refusedKeys: fault.details.refusedKeys }),
    });
  }

  retry(id: string) {
    return this.withJob(id, async (signal) => {
      const record = this.records.get(id);
      if (!record?.retryPaused || !this.online) return;
      const updated = { ...record, reason: undefined, retryPaused: undefined, retries: undefined };
      await this.save(updated);
      if (this.blockedUntil <= this.api.now()) await this.advance(updated, signal);
    });
  }

  confirm(id: string, stillWritable: () => boolean | Promise<boolean>) {
    return this.withJob(id, async (signal) => {
      const record = this.records.get(id);
      if (!record || record.state !== "review" || !this.online) return;
      await this.api.refresh();
      const context = await this.api.context();
      if (!context || context.generation === record.attempt?.generation || !(await stillWritable()) || signal.aborted || !this.online) {
        throw new Error("The destination could not be confirmed.");
      }
      const updated = {
        ...record,
        state: "sending" as const,
        attempt: this.newAttempt(context),
        possiblySent: false,
        reason: undefined,
        previousAttemptMayHaveLanded: record.possiblySent !== false || record.previousAttemptMayHaveLanded,
      };
      await this.save(updated);
      if (this.blockedUntil <= this.api.now()) await this.advance(updated, signal);
    });
  }

  canCancel(row: ImportRecord) {
    return row.state === "review" || (row.state === "sending" && (this.percent(row.id) ?? 0) < 100);
  }

  async cancel(id: string) {
    const record = this.records.get(id);
    if (!record || !this.canCancel(record)) return;
    this.running.get(id)?.abort();
    const unknown = record.possiblySent !== false || record.previousAttemptMayHaveLanded;
    await this.finish({
      ...record,
      state: unknown ? "unknown" : "cancelled",
      reason: unknown ? "cancelledUnknown" : undefined,
      retryAt: undefined,
      retryPaused: undefined,
      reconcileUntil: unknown && !record.destination.databaseId ? this.api.now() + 60_000 : undefined,
    });
    this.refreshCatalog();
    void this.tick().catch(() => undefined);
  }

  private async checkStoppedImport(row: ImportRecord) {
    // Without a receipt the latest workspace job could belong to another device
    // of this account. Show confirmed server jobs separately in Recent imports.
    await this.discover(row.destination.workspaceId).catch(() => undefined);
    await this.save({
      ...row,
      retryAt: this.api.now() + 5_000,
      reconcileUntil: this.api.now() < row.reconcileUntil! ? row.reconcileUntil : undefined,
    });
  }

  undo(id: string) {
    return this.withJob(id, async (signal) => {
      const record = this.records.get(id);
      if (!record || !this.online || record.undoUnavailable || record.pendingUndo || !fileUndoAvailable(record.job)) return;
      const context = await this.api.context();
      if (!context) throw new Error("The catalog is unavailable.");
      if (!this.online || signal.aborted) return;
      const updated = { ...record, pendingUndo: this.newAttempt(context), reason: undefined, retryAt: undefined };
      await this.save(updated);
      if (this.blockedUntil <= this.api.now()) await this.advance(updated, signal);
    });
  }

  /** The server exposes one latest job per space. Keep earlier device receipts locally. */
  async discover(workspaceId: string) {
    if (!this.online || this.ended || this.blockedUntil > this.api.now()) return;
    await this.withJob("space:" + workspaceId, async (signal) => {
      await this.load();
      if (this.blockedUntil > this.api.now() || signal.aborted) return;
      if (this.snapshot.some((row) => row.destination.workspaceId === workspaceId && row.state === "sending")) return;
      try {
        const job = await this.api.status(workspaceId, signal);
        if (!job || signal.aborted || this.snapshot.some((row) => row.destination.workspaceId === workspaceId && row.state === "sending")) return;
        const known = this.snapshot.find((record) => record.job?.id === job.id);
        if (known) return;
        await this.save({
          id: this.api.id(),
          account: this.account,
          destination: { workspaceId, parentId: null },
          files: job.sources.map((name) => ({ name, size: 0 })),
          startedAt: job.startedAt,
          state: job.status === "running" ? "processing" : job.status,
          job,
        });
      } catch (error) {
        if (error instanceof ConnectionError && error.code === "throttled") this.blockedUntil = this.api.now() + (error.details.retryAfterMs ?? 5_000);
        throw error;
      }
    });
  }

  async end(preserve = false) {
    this.ended = true;
    for (const controller of this.running.values()) controller.abort();
    this.records.clear();
    this.publish();
    await this.journal.end(preserve);
  }
}
