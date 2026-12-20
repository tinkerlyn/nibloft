import { keptCopyChanged, type AuthoredFile } from "../../connection/assets";
import { ConnectionError } from "../../connection/errors";
import type { FileValue } from "../../reuse/database";
import type { MobileAssetFinalized, MobileAssetStage, MobileAssetStageInput, MobileAssetStart } from "../../reuse/contracts";
import { confirmBlobUpload, type Replica, type Task, type WriteTransaction } from "../../storage";
import { finishFilePurges, readCatalogState } from "../../sync/catalog";
import { discardNotSent, recoveryLocked } from "../../sync/outbox";
import { CellChanged, type DatabaseModel, type DatabaseSelection } from "../model";

/** The browser's file cell holds at most this many attachments (the shared cell schema). */
export const fileCellLimit = 50;
/** One choice in the pickers adds at most this many files. */
export const filePickLimit = 10;
/** A safety ceiling for one kept file. The server's own upload limit applies when it is sent. */
export const keptFileCeiling = 500 * 1024 * 1024;

const table = "database_file_uploads";
const columns = [
  "id",
  "selection",
  "database_id",
  "row_id",
  "property_id",
  "row_title",
  "property_name",
  "hash",
  "size",
  "filename",
  "media_type",
  "start_request",
  "finalize_request",
  "stage_id",
  "attachment_id",
  "command_id",
  "failure",
  "attempts",
  "retry_at",
] as const;

/** Sign-out and account deletion count kept files as unsent work and can export them. */
export const pendingFileCellWork = {
  owner: "D02",
  query: "SELECT 1 FROM database_file_uploads WHERE command_id IS NULL LIMIT 1",
  salvage: [{ table, columns: [...columns] }],
};

export type FileCellReason =
  "too_large" | "no_permission" | "row_unavailable" | "property_unavailable" | "locked" | "too_many_files" | "damaged_copy" | "refused";
export type FileCellFailure = { reason: FileCellReason; maxBytes?: number };
export type FileCellTarget = { selection: DatabaseSelection; rowId: string; propertyId: string; rowTitle: string; propertyName: string };
export type PickedFile = AuthoredFile & { stageId: string };

type Row = {
  [K in (typeof columns)[number]]: K extends "size" | "attempts" | "retry_at"
    ? number
    : K extends "stage_id" | "attachment_id" | "command_id" | "failure"
      ? string | null
      : string;
};

export type KeptFile = {
  id: string;
  databaseId: string;
  rowId: string;
  propertyId: string;
  rowTitle: string;
  propertyName: string;
  filename: string;
  size: number;
  mediaType: string;
  hash: string;
  attachmentId?: string;
  /** The cell edit naming the attachment is queued: the cell's value already lists it. */
  queued: boolean;
  /** waiting: not on the server yet. uploading: being sent now. saving: on the server, the cell edit is not confirmed yet. */
  state: "waiting" | "uploading" | "saving" | "failed" | "held";
  progress?: number;
  failure?: FileCellFailure;
  /** held: the queued cell edit the server refused, and why (an outbox reason such as `conflicted` or `locked`). */
  commandId?: string;
  heldReason?: string;
};

export type UploadSource = { path: string; offset: number; length: number };
export type UploadTransport = {
  start(input: MobileAssetStageInput, signal: AbortSignal): Promise<MobileAssetStart>;
  status(query: { incarnation: string; stageId: string }, signal: AbortSignal): Promise<MobileAssetStage>;
  chunk(query: { incarnation: string; stageId: string; offset: number }, source: UploadSource, signal: AbortSignal): Promise<MobileAssetStage>;
  finalize(input: { incarnation: string; stageId: string; requestId: string }, signal: AbortSignal): Promise<MobileAssetFinalized>;
};

export type FileCellDependencies = {
  transport: UploadTransport;
  model: Pick<DatabaseModel, "setCells" | "readLiveRow" | "refresh">;
  /** The account's current session and catalog generation, or nothing while it cannot write. */
  context: () => Promise<{ session: string; generation: string } | undefined>;
  /** Whether the account may use the network now (foreground, connected, signed in). */
  online: () => boolean;
  /** Whether the account is still open on this device. */
  available: () => boolean;
  /** Asks the account to send its queued edits. */
  send: () => void;
  requestId: () => string;
  now?: () => number;
  /** Wakes the uploader at the earliest retry time. */
  schedule?: (at: number) => void;
};

/** A refusal a person can act on; nothing is retried until they do. */
export class FileCellRefusal extends Error {
  constructor(readonly failure: FileCellFailure) {
    super("The server refused this file: " + failure.reason);
    this.name = "FileCellRefusal";
  }
}

/** The server no longer has the stage: start a new upload. */
class StageGone extends Error {}

const retryBase = 5_000;
const retryCeiling = 10 * 60_000;
const bindAttempts = 5;

function toKept(row: Row & { command_state?: string | null; command_reason?: string | null }, progress?: number): KeptFile {
  const failure = row.failure ? (JSON.parse(row.failure) as FileCellFailure) : undefined;
  return {
    id: row.id,
    databaseId: row.database_id,
    rowId: row.row_id,
    propertyId: row.property_id,
    rowTitle: row.row_title,
    propertyName: row.property_name,
    filename: row.filename,
    size: row.size,
    mediaType: row.media_type,
    hash: row.hash,
    ...(row.attachment_id && { attachmentId: row.attachment_id }),
    queued: !!row.command_id,
    state: failure ? "failed" : row.command_state === "not_sent" ? "held" : row.attachment_id ? "saving" : progress !== undefined ? "uploading" : "waiting",
    ...(row.command_id && { commandId: row.command_id }),
    ...(row.command_state === "not_sent" && { heldReason: row.command_reason ?? "refused" }),
    ...(progress !== undefined && !row.attachment_id && { progress }),
    ...(failure && { failure }),
  };
}

const statusOf = (error: unknown) => (error instanceof ConnectionError ? error.details.status : undefined);
const codeOf = (error: unknown) => (error instanceof ConnectionError ? error.details.serverCode : undefined);

/** How an upload request failed: retry later, start the stage again, or tell the person. */
export function uploadFailure(error: unknown): { retry: number } | { restart: true } | { refuse: FileCellFailure } {
  if (error instanceof FileCellRefusal) return { refuse: error.failure };
  if (error instanceof StageGone) return { restart: true };
  if (!(error instanceof ConnectionError)) return { retry: 0 };
  const status = statusOf(error);
  const code = codeOf(error);
  if (code === "asset_stage_unavailable" || code === "asset_request_expired" || code === "id_reused" || code === "mobile_generation_changed") {
    return { restart: true };
  }
  if (status === 413 || code === "file_too_large" || error.code === "request_too_large") {
    return { refuse: { reason: "too_large", ...(error.details.maxBytes && { maxBytes: error.details.maxBytes }) } };
  }
  if (code === "asset_upload_mismatch" || code === keptCopyChanged) return { refuse: { reason: "damaged_copy" } };
  if (error.code === "locked" || status === 423) return { refuse: { reason: "locked" } };
  if (status === 404 || status === 410) return { refuse: { reason: "row_unavailable" } };
  if (error.code === "forbidden" || status === 403) return { refuse: { reason: "no_permission" } };
  if (status === 400 || status === 415 || status === 422) return { refuse: { reason: "refused" } };
  return { retry: error.details.retryAfterMs ?? 0 };
}

/** How queueing the cell edit failed. Local model errors name what changed on this iPad. */
export function bindFailure(error: unknown): { retry: true } | { refuse: FileCellFailure } {
  if (error instanceof FileCellRefusal) return { refuse: error.failure };
  const message = error instanceof Error ? error.message : "";
  if (error instanceof Error && error.name === "ZodError") return { refuse: { reason: "too_many_files" } };
  if (message === "This row is locked.") return { refuse: { reason: "locked" } };
  if (message === "This database does not permit edits." || message === "Advanced cells require access to the database.") {
    return { refuse: { reason: "no_permission" } };
  }
  if (message === "This property cannot be edited.") return { refuse: { reason: "property_unavailable" } };
  if (message === "The row is unavailable offline.") return { refuse: { reason: "row_unavailable" } };
  return { retry: true };
}

/**
 * Files whose cell edit the server refused after it was queued. Read from the replica alone, so Changes not sent can
 * list them, and keep them out of the generic list that offers Replace, before the upload runtime opens and on a
 * server without resumable uploads.
 */
export async function readHeldFiles(replica: Replica): Promise<KeptFile[]> {
  const rows = await replica.read<Row & { command_state: string; command_reason: string | null }>(
    `SELECT d.*, o.state AS command_state, o.reason AS command_reason FROM database_file_uploads AS d
     JOIN sync_outbox AS o ON o.id = d.command_id WHERE o.state = 'not_sent' ORDER BY d.rowid`,
  );
  return rows.map((row) => toKept(row));
}

/**
 * Add again: in one transaction the kept file lets go of its refused edit and the edit is discarded, so the next upload
 * pass queues a new addition to the cell as it is now, with the same checks.
 */
export async function addHeldFileAgain(replica: Replica, id: string): Promise<boolean> {
  return replica.write(function* (tx) {
    if (yield* recoveryLocked(tx)) return false;
    const [row] = yield* tx.all<{ command_id: string }>(
      `SELECT d.command_id FROM database_file_uploads AS d JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.id = ? AND o.state = 'not_sent'`,
      [id],
    );
    if (!row) return false;
    yield* tx.run({ table, key: id }, "UPDATE database_file_uploads SET command_id = NULL, attempts = 0, retry_at = 0 WHERE id = ?", [id]);
    if (!(yield* discardNotSent(tx, row.command_id))) throw new Error("The edit is no longer available for review.");
    return true;
  });
}

/** Discards a held file's refused edit; the kept row and its bytes go with it. */
export async function discardHeldFile(replica: Replica, id: string): Promise<boolean> {
  const discarded = await replica.write(function* (tx) {
    if (yield* recoveryLocked(tx)) return false;
    const [row] = yield* tx.all<{ command_id: string }>(
      `SELECT d.command_id FROM database_file_uploads AS d JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.id = ? AND o.state = 'not_sent'`,
      [id],
    );
    return !!row && (yield* discardNotSent(tx, row.command_id));
  });
  if (discarded) await finishFilePurges(replica);
  return discarded;
}

function* creationPending(tx: Parameters<Parameters<Replica["readSnapshot"]>[0]>[0], rowId: string) {
  const rows = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'row.create' AND json_extract(command, '$.payload.id') = ?
     AND state IN ('queued', 'sent') LIMIT 1`,
    [rowId],
  );
  return rows.length > 0;
}

/**
 * Files added to file cells, kept on this iPad until they are attached. One pass sends one file at a time: it starts
 * or resumes the server's upload stage, finalizes it, and queues the cell edit that names the new attachment in the
 * same transaction that records the edit's ID on the kept file.
 */
export class FileCellUploads {
  private work?: Promise<void>;
  private again = false;
  private controller?: AbortController;
  private readonly progress = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(
    private readonly replica: Replica,
    private readonly deps: FileCellDependencies,
  ) {
    this.now = deps.now ?? Date.now;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    const detach = this.replica.subscribe(({ changes }) => {
      if (changes.some((change) => change.table === table || change.table === "sync_outbox")) listener();
    });
    return () => {
      this.listeners.delete(listener);
      detach();
    };
  };

  private notify() {
    for (const listener of this.listeners) listener();
  }

  /** Files kept for a cell that the cell should show: not refused and not yet part of the cell's confirmed value. */
  async forCell(databaseId: string, rowId: string, propertyId: string): Promise<KeptFile[]> {
    const rows = await this.replica.read<Row & { command_state: string | null }>(
      `SELECT d.*, o.state AS command_state FROM database_file_uploads AS d LEFT JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.database_id = ? AND d.row_id = ? AND d.property_id = ? AND d.failure IS NULL
         AND (d.command_id IS NULL OR o.state IN ('queued', 'sent')) ORDER BY d.rowid`,
      [databaseId, rowId, propertyId],
    );
    return rows.map((row) => toKept(row, this.progress.get(row.id)));
  }

  /** Refused files, for Changes not sent. */
  async refused(): Promise<KeptFile[]> {
    const rows = await this.replica.read<Row>("SELECT * FROM database_file_uploads WHERE failure IS NOT NULL ORDER BY rowid");
    return rows.map((row) => toKept(row));
  }

  /**
   * Files whose cell edit the server refused (a conflict, a lock), for Changes not sent. They are offered Add again
   * and Discard, never the generic Replace, which would write this iPad's older list over someone else's change.
   */
  held(): Promise<KeptFile[]> {
    return readHeldFiles(this.replica);
  }

  /** Changes not sent: add a held file again, to the cell as it is now (`addHeldFileAgain`), then send it. */
  async addAgain(id: string): Promise<boolean> {
    const added = await addHeldFileAgain(this.replica, id);
    if (added) void this.run();
    return added;
  }

  /** Changes not sent: discard a held file. Discarding its edit releases the kept bytes. */
  discardHeld(id: string): Promise<boolean> {
    return discardHeldFile(this.replica, id);
  }

  /** Kept bytes for a cell entry, for preview before the attachment is downloaded. */
  async localFile(databaseId: string, rowId: string, attachmentOrKeptId: string) {
    const [row] = await this.replica.read<{ hash: string }>(
      "SELECT hash FROM database_file_uploads WHERE database_id = ? AND row_id = ? AND (id = ? OR attachment_id = ?)",
      [databaseId, rowId, attachmentOrKeptId, attachmentOrKeptId],
    );
    return row ? this.replica.originalPath(row.hash) : null;
  }

  /** Keeps chosen files for a cell. Each file's bytes and its row commit together, or the copy is discarded. */
  async keep(target: FileCellTarget, files: readonly PickedFile[]): Promise<string[]> {
    const { replica, deps } = this;
    const kept: string[] = [];
    for (const file of files) {
      const id = file.stageId;
      const requests = [deps.requestId(), deps.requestId()];
      let published = false;
      try {
        if (!deps.available() || !(await replica.hasProvisionalStage(id))) continue;
        await replica.publishBlob(
          id,
          { hash: file.hash, size: file.size, owner: "file-cell:" + id, pendingUploadId: id },
          function* (tx) {
            if (!deps.available() || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) throw new ConnectionError("cancelled");
            const state = yield* readCatalogState(tx);
            if (!state || state.reset) throw new ConnectionError("cancelled");
            yield* tx.run(
              { table, key: id },
              `INSERT INTO database_file_uploads (id, selection, database_id, row_id, property_id, row_title, property_name, hash, size, filename,
                 media_type, start_request, finalize_request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                id,
                JSON.stringify(target.selection),
                target.selection.databaseId,
                target.rowId,
                target.propertyId,
                target.rowTitle,
                target.propertyName,
                file.hash,
                file.size,
                file.filename,
                file.contentType || "application/octet-stream",
                requests[0]!,
                requests[1]!,
              ],
            );
          },
          { onCleanupError: () => console.warn("Committed attachment stage cleanup deferred") },
        );
        published = true;
        kept.push(id);
      } finally {
        if (!published) await replica.discardStaging(id).catch(() => replica.discardPickerStage(id));
      }
    }
    return kept;
  }

  /** Removes a kept file that is not part of a queued edit yet. A file already queued is removed by editing the cell. */
  async remove(id: string): Promise<"removed" | "queued" | "missing"> {
    const result = await this.replica.write(function* (tx) {
      const [row] = yield* tx.all<{ command_id: string | null }>("SELECT command_id FROM database_file_uploads WHERE id = ?", [id]);
      if (!row) return "missing" as const;
      if (row.command_id) return "queued" as const;
      yield* tx.run({ table, key: id }, "DELETE FROM database_file_uploads WHERE id = ?", [id]);
      return "removed" as const;
    });
    // Removing the bytes also ends an upload in progress: its next slice cannot be read.
    if (result === "removed") await finishFilePurges(this.replica);
    return result;
  }

  /**
   * Removes a file whose cell edit is already queued from the cell as it is now, as a cell edit of its own. An open
   * editor whose draft started before the file reached the cell removes it this way.
   */
  async removeFromCell(id: string): Promise<boolean> {
    const { model } = this.deps;
    const [row] = await this.replica.read<Row>("SELECT * FROM database_file_uploads WHERE id = ?", [id]);
    if (!row?.attachment_id || !row.command_id) return false;
    const attachmentId = row.attachment_id;
    const selection = JSON.parse(row.selection) as DatabaseSelection;
    for (let attempt = 0; attempt < 3; attempt++) {
      const live = (await model.readLiveRow(selection, row.row_id)).row;
      const current = (live?.values[row.property_id] ?? null) as FileValue[] | null;
      if (!current?.some((file) => file.id === attachmentId)) return true;
      const rest = current.filter((file) => file.id !== attachmentId);
      try {
        await model.setCells(
          selection,
          row.row_id,
          { [row.property_id]: rest.length ? rest : null },
          { checkAdvancedChoices: true, live: { [row.property_id]: current } },
        );
        this.deps.send();
        return true;
      } catch (error) {
        if (!(error instanceof CellChanged)) throw error;
      }
    }
    throw new CellChanged();
  }

  /** Changes not sent: forget a refused file and its kept bytes. */
  async discard(id: string) {
    await this.replica.write(function* (tx) {
      yield* tx.run({ table, key: id }, "DELETE FROM database_file_uploads WHERE id = ? AND failure IS NOT NULL", [id]);
    });
    await finishFilePurges(this.replica);
  }

  /** Changes not sent: try a refused file again. A fresh upload uses new request IDs; the server remembers refusals. */
  async retry(id: string) {
    const { deps } = this;
    await this.replica.write(function* (tx) {
      yield* tx.run(
        { table, key: id },
        `UPDATE database_file_uploads SET failure = NULL, attempts = 0, retry_at = 0,
           stage_id = CASE WHEN attachment_id IS NULL THEN NULL ELSE stage_id END,
           start_request = CASE WHEN attachment_id IS NULL THEN ? ELSE start_request END,
           finalize_request = CASE WHEN attachment_id IS NULL THEN ? ELSE finalize_request END
         WHERE id = ? AND failure IS NOT NULL`,
        [deps.requestId(), deps.requestId(), id],
      );
    });
    void this.run();
  }

  cancel() {
    this.controller?.abort();
  }

  drain() {
    return this.work;
  }

  /** Sends every kept file that is due. Calls during a pass run one more pass after it. */
  run(): Promise<void> {
    if (this.work) {
      this.again = true;
      return this.work;
    }
    const controller = (this.controller = new AbortController());
    const cancel = () => controller.abort();
    this.replica.closeSignal.addEventListener("abort", cancel);
    this.work = (async () => {
      do {
        this.again = false;
        await this.pass(controller.signal);
      } while (this.again && !controller.signal.aborted);
    })()
      .catch(() => {
        // Storage and model failures keep the durable row for the next pass.
        if (!controller.signal.aborted) console.warn("Attachment upload interrupted");
      })
      .finally(() => {
        this.replica.closeSignal.removeEventListener("abort", cancel);
        this.work = undefined;
        if (this.progress.size) {
          this.progress.clear();
          this.notify();
        }
      });
    return this.work;
  }

  private async pass(signal: AbortSignal) {
    const { replica, deps } = this;
    const live = () => !signal.aborted && deps.available() && deps.online();
    if (!live()) return;
    const context = await deps.context();
    if (!context || !live()) return;
    const rows = await replica.read<Row>("SELECT * FROM database_file_uploads WHERE failure IS NULL AND command_id IS NULL ORDER BY rowid");
    // Check each file against the server's current rows and properties, not what this iPad saw last.
    const due = rows.filter((row) => row.retry_at <= this.now());
    for (const selection of new Set(due.map((row) => row.selection))) {
      if (!live()) return;
      await deps.model.refresh(JSON.parse(selection) as DatabaseSelection).catch(() => undefined);
    }
    let next: number | undefined;
    for (const row of rows) {
      if (!live()) return;
      if (row.retry_at > this.now()) {
        next = Math.min(next ?? Infinity, row.retry_at);
        continue;
      }
      if (await replica.readSnapshot((tx) => creationPending(tx, row.row_id))) continue;
      const delay = await this.process(row, context.generation, signal);
      if (delay !== undefined) next = Math.min(next ?? Infinity, delay);
    }
    await finishFilePurges(replica);
    if (next !== undefined && deps.schedule) deps.schedule(next);
  }

  /** Returns the next retry time when the file must wait. */
  private async process(row: Row, incarnation: string, signal: AbortSignal): Promise<number | undefined> {
    let current = row;
    if (!current.attachment_id) {
      // What this iPad already knows refuses the file before anything is sent.
      const known = await this.precheck(current);
      if (known) return void (await this.refuse(current.id, known));
      try {
        const asset = await this.upload(current, incarnation, signal);
        if (signal.aborted) return;
        const recorded = await this.recordAttachment(current, asset);
        if (!recorded) return;
        // Recording the attachment reset the attempts, which counted upload tries: the cell edit starts its own count.
        current = { ...current, attachment_id: asset.id, filename: asset.filename || current.filename, attempts: 0, retry_at: 0 };
      } catch (error) {
        if (signal.aborted) return;
        const outcome = uploadFailure(error);
        if ("restart" in outcome) {
          await this.restart(current.id);
          return this.defer(current, 0);
        }
        if ("refuse" in outcome)
          return void (await this.refuse(current.id, outcome.refuse.reason === "row_unavailable" ? await this.explain(current) : outcome.refuse));
        return this.defer(current, outcome.retry);
      } finally {
        if (this.progress.delete(current.id)) this.notify();
      }
    }
    try {
      if (await this.bind(current)) this.deps.send();
    } catch (error) {
      const outcome = bindFailure(error);
      if ("refuse" in outcome) return void (await this.refuse(current.id, outcome.refuse));
      if (current.attempts + 1 >= bindAttempts) return void (await this.refuse(current.id, { reason: "refused" }));
      return this.defer(current, 0);
    }
  }

  private async precheck(row: Row): Promise<FileCellFailure | undefined> {
    try {
      const failure = cellFailure(await this.deps.model.readLiveRow(JSON.parse(row.selection) as DatabaseSelection, row.row_id), row.property_id);
      if (failure) return failure;
    } catch (error) {
      // A projection that is not readable now does not refuse the file: the cell edit checks again.
      const outcome = bindFailure(error);
      if ("refuse" in outcome) return outcome.refuse;
      return;
    }
  }

  /** The server answers 404 both for a deleted row and for one this person may no longer edit. The refreshed projection tells which. */
  private async explain(row: Row): Promise<FileCellFailure> {
    await this.deps.model.refresh(JSON.parse(row.selection) as DatabaseSelection).catch(() => undefined);
    return (await this.precheck(row)) ?? { reason: "row_unavailable" };
  }

  private async upload(row: Row, incarnation: string, signal: AbortSignal) {
    const { transport } = this.deps;
    const source = await this.replica.authoredUploadSource(row.hash);
    if (!source) throw new FileCellRefusal({ reason: "damaged_copy" });
    let stage: MobileAssetStage | undefined;
    let missing: string | undefined;
    if (row.stage_id) {
      try {
        stage = await transport.status({ incarnation, stageId: row.stage_id }, signal);
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
        // Finalized after its reply was lost, or expired. The start request tells which.
        missing = row.stage_id;
      }
    }
    if (!stage) {
      const started = await transport.start(
        {
          incarnation,
          requestId: row.start_request,
          target: { kind: "attachment", pageId: row.row_id },
          filename: row.filename,
          mediaType: row.media_type,
          size: row.size,
          sha256: row.hash,
        },
        signal,
      );
      // A lost reply to an earlier finalize: the server saved the result under the start request.
      if ("status" in started) return started.result.asset;
      // The receipt repeats a stage that no longer exists: start again with new request IDs.
      if (started.stageId === missing) throw new StageGone();
      stage = started;
      if (!(await this.saveStage(row.id, stage.stageId))) throw new ConnectionError("cancelled");
    }
    const stageId = stage.stageId;
    const chunk = Math.max(1, Math.min(stage.maxChunkBytes, row.size));
    let offset = stage.offset;
    for (let resumed = 0; offset < row.size;) {
      if (signal.aborted) throw new ConnectionError("cancelled");
      this.progress.set(row.id, offset / row.size);
      this.notify();
      try {
        offset = (await transport.chunk({ incarnation, stageId, offset }, { path: source.path, offset, length: Math.min(chunk, row.size - offset) }, signal))
          .offset;
      } catch (error) {
        // Another attempt reached the server first. Continue at the offset it acknowledged.
        if (codeOf(error) !== "asset_upload_offset" || ++resumed > 3) throw error;
        offset = (await transport.status({ incarnation, stageId }, signal)).offset;
      }
    }
    this.progress.set(row.id, 1);
    this.notify();
    try {
      return (await transport.finalize({ incarnation, stageId, requestId: row.finalize_request }, signal)).asset;
    } catch (error) {
      if (codeOf(error) === "asset_upload_incomplete") return this.retryLater(error);
      throw error;
    }
  }

  private retryLater(error: unknown): never {
    throw new ConnectionError("server_error", { status: statusOf(error), serverCode: codeOf(error) });
  }

  private async saveStage(id: string, stageId: string) {
    return this.replica.write(function* (tx) {
      const result = yield* tx.run({ table, key: id }, "UPDATE database_file_uploads SET stage_id = ? WHERE id = ? AND attachment_id IS NULL", [stageId, id]);
      return result.changes > 0;
    });
  }

  private async restart(id: string) {
    const { deps } = this;
    await this.replica.write(function* (tx) {
      yield* tx.run(
        { table, key: id },
        "UPDATE database_file_uploads SET stage_id = NULL, start_request = ?, finalize_request = ? WHERE id = ? AND attachment_id IS NULL",
        [deps.requestId(), deps.requestId(), id],
      );
    });
  }

  private async recordAttachment(row: Row, asset: { id: string; filename: string }) {
    return this.replica.write(function* (tx) {
      const result = yield* tx.run(
        { table, key: row.id },
        "UPDATE database_file_uploads SET attachment_id = ?, filename = ?, attempts = 0, retry_at = 0 WHERE id = ? AND attachment_id IS NULL",
        [asset.id, asset.filename || row.filename, row.id],
      );
      if (!result.changes) return false;
      // The server has the bytes now. The kept copy stays for previews until the cell edit settles.
      yield* confirmBlobUpload(tx, row.hash, row.id, asset.id);
      return true;
    });
  }

  private async refuse(id: string, failure: FileCellFailure) {
    await this.replica.write(function* (tx) {
      yield* tx.run({ table, key: id }, "UPDATE database_file_uploads SET failure = ? WHERE id = ? AND command_id IS NULL", [JSON.stringify(failure), id]);
    });
  }

  private async defer(row: Row, retryAfter: number) {
    const attempts = row.attempts + 1;
    const at = this.now() + Math.min(retryCeiling, Math.max(retryAfter, retryBase * 2 ** Math.min(row.attempts, 8)));
    await this.replica.write(function* (tx) {
      yield* tx.run({ table, key: row.id }, "UPDATE database_file_uploads SET attempts = ?, retry_at = ? WHERE id = ?", [attempts, at, row.id]);
    });
    return at;
  }

  /**
   * Queues the cell edit for an uploaded file: the cell's current value, local edits included, plus the attachment.
   * The kept file names the edit in the same transaction, and only while it names none, so it is queued once.
   */
  private async bind(row: Row): Promise<boolean> {
    const { model } = this.deps;
    const selection = JSON.parse(row.selection) as DatabaseSelection;
    const attachmentId = row.attachment_id!;
    // Start from the server's current value, so an attachment someone added in the browser meanwhile stays.
    if (this.deps.online()) await model.refresh(selection).catch(() => undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      const live = await model.readLiveRow(selection, row.row_id);
      const failure = cellFailure(live, row.property_id, attachmentId);
      if (failure) throw new FileCellRefusal(failure);
      const current = (live.row!.values[row.property_id] ?? null) as FileValue[] | null;
      const next: FileValue[] = [...(current ?? []).filter(({ id }) => id !== attachmentId), { id: attachmentId, name: row.filename }];
      try {
        await model.setCells(
          selection,
          row.row_id,
          { [row.property_id]: next },
          { checkAdvancedChoices: true, live: { [row.property_id]: current }, project: (tx, id) => claim(tx, row.id, attachmentId, id) },
        );
        return true;
      } catch (error) {
        if (error instanceof CellChanged) continue;
        if (error instanceof KeptFileGone) return false;
        throw error;
      }
    }
    throw new CellChanged();
  }
}

class KeptFileGone extends Error {}

/** Whether the cell can take one more attachment: the property is still a file property, the row exists, the cell is not full. */
function cellFailure(
  { schema, row }: Awaited<ReturnType<DatabaseModel["readLiveRow"]>>,
  propertyId: string,
  attachmentId?: string,
): FileCellFailure | undefined {
  const prop = schema.properties.find((property) => property.id === propertyId);
  if (!prop || prop.type !== "file") return { reason: "property_unavailable" };
  if (!row) return { reason: "row_unavailable" };
  const current = (row.values[propertyId] ?? []) as FileValue[];
  if (current.filter(({ id }) => id !== attachmentId).length >= fileCellLimit) return { reason: "too_many_files" };
}

function* claim(tx: WriteTransaction, id: string, attachmentId: string, commandId: string): Task<void> {
  const result = yield* tx.run(
    { table, key: id },
    "UPDATE database_file_uploads SET command_id = ?, attempts = 0, retry_at = 0 WHERE id = ? AND command_id IS NULL AND attachment_id = ? AND failure IS NULL",
    [commandId, id, attachmentId],
  );
  // Removed meanwhile, refused, or already queued: queue nothing.
  if (!result.changes) throw new KeptFileGone();
}
