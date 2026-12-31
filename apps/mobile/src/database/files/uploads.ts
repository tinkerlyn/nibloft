import type { RequestOptions } from "../../connection/client";
import { fileCellPermission, holdEdit, listedSpace, visibleFileCell } from "../../policy/pending";
import { keptCopyChanged, type AuthoredFile } from "../../connection/assets";
import { ConnectionError } from "../../connection/errors";
import type { FileValue } from "../../reuse/database";
import type { StorageLimitReason } from "../../reuse/storage";
import type { MobileAssetFinalized, MobileAssetStage, MobileAssetStageInput, MobileAssetStart, MobileFileCellFinalized, MobileFileCellStart } from "../../reuse/contracts";
import type { PageFile } from "../../reuse/page-files";
import { type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { finishFilePurges, readCatalogState } from "../../sync/catalog";
import { discardNotSent, recoveryLocked } from "../../sync/outbox";
import { CellChanged, type DatabaseModel, type DatabaseSelection } from "../model";
import { queueFileChange } from "./page/changes";
import { changeColumns, editPageFiles, fileChangesTable, pageFilesMigration } from "./page/store";

/** The browser's file cell holds at most this many attachments (the shared cell schema). */
export const fileCellLimit = 50;
/** One choice in the pickers adds at most this many files. */
export const filePickLimit = 10;
/** A safety ceiling for one kept file. The server's own upload limit applies when it is sent. */
export const keptFileCeiling = 500 * 1024 * 1024;

/** In the place of a property: the file is for the section "Files" of the item's page. It is attached by the upload itself, without a cell edit. */
export const pageFilesPlace = "";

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

/** Sign-out and account deletion count kept files, and files to be renamed or deleted, as unsent work and can export them. */
export const pendingFileCellWork = {
  owner: "D02",
  query: "SELECT 1 FROM database_file_uploads WHERE command_id IS NULL UNION ALL SELECT 1 FROM database_file_changes LIMIT 1",
  salvage: [
    { table, columns: [...columns] },
    { table: fileChangesTable, columns: [...changeColumns], migration: pageFilesMigration.id },
  ],
};

export type FileCellReason =
  "too_large" | "storage_limit" | "no_permission" | "row_unavailable" | "property_unavailable" | "locked" | "too_many_files" | "damaged_copy" | "refused";
/** `storageReason` is which limit a `storage_limit` refusal named, if the server said. */
export type FileCellFailure = { reason: FileCellReason; storageReason?: StorageLimitReason; maxBytes?: number };
export type FileCellTarget = { selection: DatabaseSelection; rowId: string; propertyId: string; rowTitle: string; propertyName: string };
export type PickedFile = AuthoredFile & { stageId: string };
type KeptSelection = DatabaseSelection & { fileCellWorkspaceId?: string };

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
  start(input: MobileAssetStageInput, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileFileCellStart | MobileAssetStart>;
  status(query: { incarnation: string; stageId: string }, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileAssetStage>;
  chunk(query: { incarnation: string; stageId: string; offset: number }, source: UploadSource, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileAssetStage>;
  finalize(input: { incarnation: string; stageId: string; requestId: string }, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileFileCellFinalized | MobileAssetFinalized>;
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
  /** Asks the server about a space again before a Retry after a storage refusal (`checkStorageRetry`). Throws to send nothing. */
  checkStorage?: (workspaceId: string | undefined) => Promise<void>;
  /** Who adds files here, for the list of a page's files until the server has said it. */
  me?: () => PageFile["createdBy"];
  /** A file has reached the section "Files" of an item. */
  added?: (rowId: string) => void;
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
  if (code === "asset_stage_unavailable" || code === "asset_request_expired" || code === "file_upload_unavailable" ||
      code === "file_upload_expired" || code === "id_reused" || code === "mobile_generation_changed") {
    return { restart: true };
  }
  if (code === "storage_limit") {
    const { storageReason } = error.details;
    return { refuse: { reason: "storage_limit", ...(storageReason && { storageReason }) } };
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
  const rows = await readableFiles<Row & { command_state: string; command_reason: string | null }>(replica,
    `SELECT d.*, o.state AS command_state, o.reason AS command_reason FROM database_file_uploads AS d
     JOIN sync_outbox AS o ON o.id = d.command_id WHERE o.state = 'not_sent' AND ${visibleFileCell('d')} ORDER BY d.rowid`,
  );
  return rows.map((row) => toKept(row));
}

function readableFiles<T extends { id: string }>(replica: Replica, sql: string, args: string[] = []) {
  return replica.readSnapshot(function* (tx) {
    const rows = yield* tx.all<T>(sql, args);
    const readable: T[] = [];
    for (const row of rows) if ((yield* fileCellPermission(tx, replica, row.id))()) readable.push(row);
    return readable;
  });
}

function* writableFile(tx: WriteTransaction, replica: Replica, id: string) {
  const permitted = yield* fileCellPermission(tx, replica, id);
  if (!permitted()) return false;
  guardCommit(tx, () => {
    if (!permitted()) throw new ConnectionError("cancelled");
  });
  return true;
}

/**
 * Add again: in one transaction the kept file lets go of its refused edit and the edit is discarded, so the next upload
 * pass queues a new addition to the cell as it is now, with the same checks.
 */
export async function addHeldFileAgain(replica: Replica, id: string): Promise<boolean> {
  return replica.write(function* (tx) {
    if ((yield* recoveryLocked(tx)) || !(yield* writableFile(tx, replica, id))) return false;
    const [row] = yield* tx.all<{ command_id: string }>(
      `SELECT d.command_id FROM database_file_uploads AS d JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.id = ? AND o.state = 'not_sent' AND ${visibleFileCell('d')}`,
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
    if ((yield* recoveryLocked(tx)) || !(yield* writableFile(tx, replica, id))) return false;
    const [row] = yield* tx.all<{ command_id: string }>(
      `SELECT d.command_id FROM database_file_uploads AS d JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.id = ? AND o.state = 'not_sent' AND ${visibleFileCell('d')}`,
      [id],
    );
    return !!row && (yield* discardNotSent(tx, row.command_id));
  });
  if (discarded) await finishFilePurges(replica);
  return discarded;
}

/** The item was made on this iPad, and the server does not have it yet. */
export function* creationPending(tx: ReadTransaction, rowId: string): Task<boolean> {
  const rows = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'row.create' AND json_extract(command, '$.payload.id') = ?
     AND state IN ('queued', 'sent') LIMIT 1`,
    [rowId],
  );
  return rows.length > 0;
}

function* selectionWithWorkspace(tx: WriteTransaction, selection: KeptSelection): Task<KeptSelection> {
  if (selection.fileCellWorkspaceId) return selection;
  const [database] = yield* tx.all<{ workspaceId: string }>(
    "SELECT frame->>'workspaceId' AS workspaceId FROM sync_frames WHERE key = ?", ["page:" + selection.databaseId],
  );
  return database?.workspaceId ? { ...selection, fileCellWorkspaceId: database.workspaceId } : selection;
}

/** The files of an item are kept for the item. A space is named only while the account has it: a guest of the item does not. */
function* pageFileSelection(tx: WriteTransaction, { selection, rowId }: FileCellTarget): Task<KeptSelection> {
  const fileCellWorkspaceId = yield* listedSpace(tx, rowId, selection.databaseId);
  return { ...selection, ...(fileCellWorkspaceId && { fileCellWorkspaceId }) };
}

/**
 * Files added to file cells and to the section "Files" of items, kept on this iPad until they are attached. One pass sends one file at a time: it starts
 * or resumes the server's upload stage, finalizes it, and queues the cell edit that names the new attachment in the
 * same transaction that records the edit's ID on the kept file. A file for the section "Files" is attached once finalized.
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
    const rows = await readableFiles<Row & { command_state: string | null }>(this.replica,
      `SELECT d.*, o.state AS command_state FROM database_file_uploads AS d LEFT JOIN sync_outbox AS o ON o.id = d.command_id
       WHERE d.database_id = ? AND d.row_id = ? AND d.property_id = ? AND d.failure IS NULL
         AND ${visibleFileCell('d')} AND (d.command_id IS NULL OR o.state IN ('queued', 'sent')) ORDER BY d.rowid`,
      [databaseId, rowId, propertyId],
    );
    return rows.map((row) => toKept(row, this.progress.get(row.id)));
  }

  /** Refused files, for Changes not sent. */
  async refused(): Promise<KeptFile[]> {
    const rows = await readableFiles<Row>(this.replica, `SELECT * FROM database_file_uploads WHERE failure IS NOT NULL AND ${visibleFileCell("database_file_uploads")} ORDER BY rowid`);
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
    const [row] = await this.replica.read<{ id: string; hash: string }>(
      `SELECT id, hash FROM database_file_uploads WHERE database_id = ? AND row_id = ? AND (id = ? OR attachment_id = ?) AND ${visibleFileCell("database_file_uploads")}`,
      [databaseId, rowId, attachmentOrKeptId, attachmentOrKeptId],
    );
    if (!row || !(await this.canUse(row.id))) return null;
    const path = await this.replica.originalPath(row.hash);
    return path && await this.canUse(row.id) ? path : null;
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
            const selection = target.propertyId === pageFilesPlace ? yield* pageFileSelection(tx, target) : yield* selectionWithWorkspace(tx, target.selection);
            yield* tx.run(
              { table, key: id },
              `INSERT INTO database_file_uploads (id, selection, database_id, row_id, property_id, row_title, property_name, hash, size, filename,
                 media_type, start_request, finalize_request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                id,
                JSON.stringify(selection),
                target.selection.databaseId,
                target.rowId,
                target.propertyId,
                target.rowTitle,
                target.propertyName,
                file.hash,
                file.size,
                file.filename.replace(/[\\/\u0000-\u001f\u007f]/g, "_"),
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
    const replica = this.replica;
    const result = await replica.write(function* (tx) {
      if (!(yield* writableFile(tx, replica, id))) return "missing" as const;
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
    const replica = this.replica;
    const [row] = await readableFiles<Row>(replica, "SELECT * FROM database_file_uploads WHERE id = ?", [id]);
    if (!row?.attachment_id || !row.command_id || !(await this.canUse(id))) return false;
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
          {
            checkAdvancedChoices: true, live: { [row.property_id]: current },
            project: function* (tx) {
              if (!(yield* writableFile(tx, replica, id))) throw new KeptFileGone();
            },
          },
        );
        this.deps.send();
        return true;
      } catch (error) {
        if (error instanceof KeptFileGone) return false;
        if (!(error instanceof CellChanged)) throw error;
      }
    }
    throw new CellChanged();
  }

  /** Changes not sent: forget a refused file and its kept bytes. */
  async discard(id: string) {
    const replica = this.replica;
    await replica.write(function* (tx) {
      if (!(yield* writableFile(tx, replica, id))) return;
      yield* tx.run({ table, key: id }, "DELETE FROM database_file_uploads WHERE id = ? AND failure IS NOT NULL", [id]);
    });
    await finishFilePurges(this.replica);
  }

  /** Changes not sent: try a refused file again. A fresh upload uses new request IDs; the server remembers refusals. */
  async retry(id: string) {
    const { deps, replica } = this;
    const [refused] = await readableFiles<Row>(replica, "SELECT * FROM database_file_uploads WHERE id = ? AND failure IS NOT NULL", [id]);
    if (!refused) return;
    if ((JSON.parse(refused.failure!) as FileCellFailure).reason === "storage_limit") {
      await deps.checkStorage?.(await replica.readSnapshot((tx) => listedSpace(tx, refused.database_id)));
    }
    await replica.write(function* (tx) {
      if (!(yield* writableFile(tx, replica, id))) return;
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
    const rows = await replica.read<Row>(`SELECT * FROM database_file_uploads WHERE failure IS NULL AND command_id IS NULL AND ${visibleFileCell("database_file_uploads")} ORDER BY rowid`);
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
      if (!(await this.canUse(row.id, true)) || await replica.readSnapshot((tx) => creationPending(tx, row.row_id))) continue;
      const delay = await this.process(row, context.generation, signal);
      if (delay !== undefined) next = Math.min(next ?? Infinity, delay);
    }
    await finishFilePurges(replica);
    if (next !== undefined && deps.schedule) deps.schedule(next);
  }

  /** Returns the next retry time when the file must wait. */
  private async process(row: Row, incarnation: string, signal: AbortSignal): Promise<number | undefined> {
    const forPage = row.property_id === pageFilesPlace;
    const current = forPage ? row : await this.upgrade(row);
    if (!current) return;
    const known = await this.precheck(current);
    if (known) return void (await this.refuse(current.id, known));
    let prepared: MobileFileCellFinalized["fileUpload"];
    try {
      const receipt = await this.upload(current, incarnation, signal);
      // Also after a cancellation: the file is on the page now.
      if ("filename" in receipt) return void (await this.settle(current, receipt));
      prepared = receipt;
      if (signal.aborted || !this.deps.online() || !(await this.recordAttachment(current, prepared))) return;
    } catch (error) {
      if (signal.aborted || (error instanceof ConnectionError && error.code === "cancelled")) return;
      if (["forbidden", "not_found", "guest_forbidden"].includes(codeOf(error) ?? "")) {
        return void (await this.refuse(current.id, { reason: "no_permission" }));
      }
      const outcome = uploadFailure(error);
      if ("restart" in outcome) {
        await this.restart(current.id);
        return this.defer(current, 0);
      }
      if ("refuse" in outcome) {
        return void (await this.refuse(current.id, outcome.refuse.reason === "row_unavailable" ? await this.explain(current) : outcome.refuse));
      }
      return this.defer(current, outcome.retry);
    } finally {
      if (this.progress.delete(current.id)) this.notify();
    }
    const attempts = current.attachment_id === prepared.attachmentId ? current.attempts : 0;
    const drafted = { ...current, attachment_id: prepared.attachmentId, attempts };
    try {
      if (await this.bind(drafted)) this.deps.send();
    } catch (error) {
      const outcome = bindFailure(error);
      if ("refuse" in outcome) return void (await this.refuse(current.id, outcome.refuse));
      if (attempts + 1 >= bindAttempts) return void (await this.refuse(current.id, { reason: "refused" }));
      return this.defer(drafted, 0);
    }
  }

  private async precheck(row: Row): Promise<FileCellFailure | undefined> {
    try {
      const live = await this.deps.model.readLiveRow(JSON.parse(row.selection) as DatabaseSelection, row.row_id);
      if (row.property_id === pageFilesPlace) return live.row ? undefined : { reason: "row_unavailable" };
      return cellFailure(live, row.property_id, row.attachment_id ?? undefined);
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

  private async canUse(id: string, replay = false) {
    const replica = this.replica;
    const permitted = await replica.readSnapshot((tx) => fileCellPermission(tx, replica, id, replay));
    return permitted();
  }

  /** Older drafts may name an open stage or a published row attachment. Resume only private stages. */
  private async upgrade(row: Row) {
    const selection = JSON.parse(row.selection) as KeptSelection;
    if (selection.fileCellWorkspaceId) return row;
    const { replica, deps } = this;
    return replica.write(function* (tx) {
      if (!(yield* fileCellPermission(tx, replica, row.id, true))()) return;
      const current = yield* selectionWithWorkspace(tx, selection);
      if (!current.fileCellWorkspaceId) return;
      const updated = {
        ...row,
        selection: JSON.stringify(current),
        filename: row.filename.replace(/[\\/\u0000-\u001f\u007f]/g, "_"),
        start_request: deps.requestId(),
        finalize_request: deps.requestId(),
        attachment_id: null,
        stage_id: null,
      };
      const saved = yield* tx.run(
        { table, key: row.id },
        `UPDATE database_file_uploads SET selection = ?, filename = ?, start_request = ?, finalize_request = ?,
          attachment_id = NULL, stage_id = NULL WHERE id = ? AND command_id IS NULL AND selection = ?`,
        [updated.selection, updated.filename, updated.start_request, updated.finalize_request, row.id, row.selection],
      );
      if (saved.changes) return updated;
    });
  }

  private async upload(row: Row, incarnation: string, signal: AbortSignal) {
    const check = async () => {
      if (signal.aborted || !(await this.canUse(row.id, true))) throw new ConnectionError("cancelled");
    };
    await check();
    const { transport } = this.deps;
    const replica = this.replica;
    const beforeSend = () => replica.prepareDispatch(function* (tx) {
      const permitted = yield* fileCellPermission(tx, replica, row.id, true);
      return () => {
        if (signal.aborted || !permitted()) throw new ConnectionError("cancelled", { delivery: "unsent" });
      };
    });
    const { fileCellWorkspaceId } = JSON.parse(row.selection) as KeptSelection;
    const forPage = row.property_id === pageFilesPlace;
    if (!forPage && !fileCellWorkspaceId) throw new ConnectionError("cancelled");
    const target: MobileAssetStageInput["target"] = forPage
      ? { kind: "attachment", pageId: row.row_id }
      : { kind: "fileCell", workspaceId: fileCellWorkspaceId!, databaseId: row.database_id, rowId: row.row_id, propertyId: row.property_id };
    const receipt = (result: MobileFileCellFinalized | MobileAssetFinalized) => {
      if (result.pageId !== row.row_id || forPage !== "asset" in result) throw new ConnectionError("malformed");
      if ("asset" in result) return result.asset;
      if (result.fileUpload.id !== row.start_request) throw new ConnectionError("malformed");
      return result.fileUpload;
    };
    let stage: MobileAssetStage | undefined;
    let missing: string | undefined;
    if (row.stage_id) {
      try {
        stage = await transport.status({ incarnation, stageId: row.stage_id }, signal, beforeSend);
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
        // Finalized after its reply was lost, or expired. The start request tells which.
        missing = row.stage_id;
      }
    }
    if (!stage) {
      await check();
      const started = await transport.start(
        {
          incarnation,
          requestId: row.start_request,
          target,
          filename: row.filename,
          mediaType: row.media_type,
          size: row.size,
          sha256: row.hash,
        },
        signal,
        beforeSend,
      );
      // A lost reply to an earlier finalize: the server saved the result under the start request.
      if ("status" in started) return receipt(started.result);
      // The receipt repeats a stage that no longer exists: start again with new request IDs.
      if (started.stageId === missing) throw new StageGone();
      stage = started;
      if (!(await this.saveStage(row, stage.stageId))) throw new ConnectionError("cancelled");
    }
    const stageId = stage.stageId;
    const source = await replica.authoredUploadSource(row.hash);
    if (!source) throw new FileCellRefusal({ reason: "damaged_copy" });
    const chunk = Math.max(1, Math.min(stage.maxChunkBytes, row.size));
    let offset = stage.offset;
    for (let resumed = 0; offset < row.size;) {
      await check();
      this.progress.set(row.id, offset / row.size);
      this.notify();
      try {
        offset = (await transport.chunk({ incarnation, stageId, offset }, { path: source.path, offset, length: Math.min(chunk, row.size - offset) }, signal, beforeSend))
          .offset;
      } catch (error) {
        // Another attempt reached the server first. Continue at the offset it acknowledged.
        if (codeOf(error) !== "asset_upload_offset" || ++resumed > 3) throw error;
        offset = (await transport.status({ incarnation, stageId }, signal, beforeSend)).offset;
      }
    }
    this.progress.set(row.id, 1);
    this.notify();
    try {
      await check();
      return receipt(await transport.finalize({ incarnation, stageId, requestId: row.finalize_request }, signal, beforeSend));
    } catch (error) {
      if (codeOf(error) === "asset_upload_incomplete") return this.retryLater(error);
      throw error;
    }
  }

  private retryLater(error: unknown): never {
    throw new ConnectionError("server_error", { status: statusOf(error), serverCode: codeOf(error) });
  }

  private async saveStage(row: Row, stageId: string) {
    return this.replica.write(function* (tx) {
      const result = yield* tx.run(
        { table, key: row.id },
        `UPDATE database_file_uploads SET stage_id = ?, attachment_id = CASE WHEN stage_id = ? THEN attachment_id ELSE NULL END
          WHERE id = ? AND start_request = ? AND command_id IS NULL`,
        [stageId, stageId, row.id, row.start_request],
      );
      return result.changes > 0;
    });
  }

  private async restart(id: string) {
    const { deps } = this;
    await this.replica.write(function* (tx) {
      yield* tx.run(
        { table, key: id },
        "UPDATE database_file_uploads SET stage_id = NULL, attachment_id = NULL, start_request = ?, finalize_request = ? WHERE id = ? AND command_id IS NULL",
        [deps.requestId(), deps.requestId(), id],
      );
    });
  }

  private async recordAttachment(row: Row, prepared: MobileFileCellFinalized["fileUpload"]) {
    const replica = this.replica;
    return replica.write(function* (tx) {
      if (!(yield* fileCellPermission(tx, replica, row.id, true))()) return false;
      const result = yield* tx.run(
        { table, key: row.id },
        `UPDATE database_file_uploads SET attachment_id = ?, attempts = CASE WHEN attachment_id = ? THEN attempts ELSE 0 END,
          retry_at = 0 WHERE id = ? AND command_id IS NULL AND start_request = ?`,
        [prepared.attachmentId, prepared.attachmentId, row.id, prepared.id],
      );
      return result.changes > 0;
    });
  }

  /**
   * The file is on the item's page. The kept copy goes and the list has the file, in one transaction, and what was asked of the
   * file meanwhile is asked of the attachment from now on: its new name, or, if it was removed here while the last request was
   * on its way, that it be deleted.
   */
  private async settle(row: Row, { id, filename, size, mediaType }: MobileAssetFinalized["asset"]) {
    const { deps } = this;
    const createdAt = new Date(this.now()).toISOString();
    await this.replica.write(function* (tx) {
      const kept = (yield* tx.all("SELECT 1 FROM database_file_uploads WHERE id = ?", [row.id])).length > 0;
      if (!kept) {
        const { selection, database_id: databaseId, row_id: rowId, row_title: rowTitle } = row;
        yield* queueFileChange(tx, { selection, databaseId, rowId, rowTitle }, { id, filename }, { used: false }, deps.requestId());
        return;
      }
      yield* tx.run({ table: fileChangesTable, key: row.row_id }, "UPDATE database_file_changes SET file_id = ? WHERE file_id = ?", [id, row.id]);
      yield* tx.run({ table, key: row.id }, "DELETE FROM database_file_uploads WHERE id = ?", [row.id]);
      const file: PageFile = {
        id,
        filename,
        size,
        mimeType: mediaType,
        url: `/api/attachments/${encodeURIComponent(id)}`,
        createdAt,
        createdBy: deps.me?.() ?? null,
        inText: false,
      };
      // The kept list can be newer than this answer (it was lost once): what it says of the file counts.
      yield* editPageFiles(tx, row.row_id, (files) => (files.some((other) => other.id === id) ? files : [file, ...files]));
    });
    deps.added?.(row.row_id);
  }

  private async refuse(id: string, failure: FileCellFailure) {
    await this.replica.write(function* (tx) {
      if (failure.reason === "no_permission" || failure.reason === "row_unavailable") yield* holdEdit(tx, "file-cell", id);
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
    if (!(await this.canUse(row.id, true))) return false;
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
          {
            checkAdvancedChoices: true,
            fileUploadId: row.start_request,
            live: { [row.property_id]: current },
            project: (tx, id) => claim(tx, this.replica, row, id),
          },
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

function* claim(tx: WriteTransaction, replica: Replica, row: Row, commandId: string): Task<void> {
  const { id, attachment_id, start_request } = row;
  const permitted = yield* fileCellPermission(tx, replica, id, true);
  if (!permitted()) throw new KeptFileGone();
  guardCommit(tx, () => {
    if (!permitted()) throw new KeptFileGone();
  });
  const result = yield* tx.run(
    { table, key: id },
    `UPDATE database_file_uploads SET command_id = ?, attempts = 0, retry_at = 0
      WHERE id = ? AND command_id IS NULL AND start_request = ? AND attachment_id = ? AND failure IS NULL`,
    [commandId, id, start_request, attachment_id],
  );
  // Removed meanwhile, refused, or already queued: queue nothing.
  if (!result.changes) throw new KeptFileGone();
}
