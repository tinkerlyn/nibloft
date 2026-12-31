import { ConnectionError } from "../connection/errors";
import type { AuthoredFile } from "../connection/assets";
import { FileCellRefusal, sendStaged, uploadFailure, type UploadTransport } from "../database/files/staged";
import { pageDeadlineCheck, visibleCommand } from "../policy/pending";
import { storedStorageLimit } from "../policy/storage-limit";
import { commentFileIdOf, commentFileSeed, type CommentFile } from "../reuse/personal";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import type { CommandContext } from "../sync/types";

/*
 * The pictures and files of comments written on this iPad (`comment_uploads`, see migration.ts). They are kept here with the
 * draft, belong to the comment's command once it is sent, and go to the server right before it: a comment never goes out
 * without them, and none of them waits there for a comment that is stuck here.
 */

const table = "comment_uploads";
const ownerOf = (id: string) => "comment-upload:" + id;
/** A comment that was sent with its files, and told that the server hasn't got them, is tried again with them this often. */
const MISSED_MAX = 3;
const RETRY_BASE = 5_000;
const RETRY_MOST = 10 * 60_000;

export type PickedCommentFile = AuthoredFile & { stageId: string; width?: number; height?: number };
type Row = {
  id: string;
  key: string;
  page_id: string;
  command_id: string | null;
  hash: string;
  size: number;
  filename: string;
  media_type: string;
  width: number | null;
  height: number | null;
  start_request: string;
  finalize_request: string;
  stage_id: string | null;
  attempts: number;
  retry_at: number;
};
type Making = { userId: string; digest(text: string): Promise<Uint8Array>; newKey(): string; requestId(): string; now(): number };

const infoOf = ({ id, filename, size, media_type: mimeType, width, height }: Row): CommentFile => ({
  id,
  filename,
  mimeType,
  size,
  width,
  height,
  url: `/api/comments/files/${id}`,
});
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Keeps files that were just picked for a comment that is being written. The bytes and the row of each are kept together, or neither. */
export async function keepCommentFiles(replica: Replica, pageId: string, picked: readonly PickedCommentFile[], make: Making): Promise<CommentFile[]> {
  const kept: CommentFile[] = [];
  for (const file of picked) {
    const key = make.newKey();
    const id = commentFileIdOf(hex(await make.digest(commentFileSeed(make.userId, key))));
    const row: Row = {
      id,
      key,
      page_id: pageId,
      command_id: null,
      hash: file.hash,
      size: file.size,
      filename: file.filename.replace(/[\\/\u0000-\u001f\u007f]/g, "_"),
      media_type: file.contentType || "application/octet-stream",
      width: file.width ?? null,
      height: file.height ?? null,
      start_request: make.requestId(),
      finalize_request: make.requestId(),
      stage_id: null,
      attempts: 0,
      retry_at: 0,
    };
    try {
      await replica.publishBlob(
        file.stageId,
        { hash: file.hash, size: file.size, owner: ownerOf(id), pendingUploadId: id },
        function* (tx) {
          if ((yield* tx.all("SELECT 1 FROM sync_recovery")).length) throw new ConnectionError("cancelled");
          const values = { ...row, created_at: make.now() };
          yield* tx.run(
            { table, key: id },
            `INSERT INTO comment_uploads (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).fill("?").join(", ")})`,
            Object.values(values),
          );
        },
        { onCleanupError: () => console.warn("Committed attachment stage cleanup deferred") },
      );
    } catch (error) {
      await replica.discardStaging(file.stageId).catch(() => replica.discardPickerStage(file.stageId));
      throw error;
    }
    kept.push(infoOf(row));
  }
  return kept;
}

/** Forgets files that were taken out of a comment that is being written, or that it isn't sent with. */
export function* dropDraftFiles(tx: WriteTransaction, ids: readonly string[]): Task<void> {
  yield* tx.run({ table }, "DELETE FROM comment_uploads WHERE command_id IS NULL AND id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]);
}

/** Those of drafts that ended with the app: `since` is when it started. */
export async function dropOldDraftFiles(replica: Replica, since: number): Promise<boolean> {
  const old = "FROM comment_uploads WHERE command_id IS NULL AND created_at < ?";
  if (!(await replica.read(`SELECT 1 ${old} LIMIT 1`, [since])).length) return false;
  await replica.write((tx) => tx.run({ table }, `DELETE ${old}`, [since]));
  return true;
}

/** The files of a page's comments that haven't arrived. */
export function* pageUploads(tx: ReadTransaction, pageId: string): Task<CommentFile[]> {
  return (yield* tx.all<Row>("SELECT * FROM comment_uploads WHERE page_id = ? ORDER BY rowid", [pageId])).map(infoOf);
}

/**
 * Makes these the files of a command, those that aren't on the server already (`known`). Files it had besides are dropped. One
 * that is neither is of another comment, or gone: then nothing is queued.
 */
export function* giveFilesTo(tx: WriteTransaction, commandId: string, pageId: string, ids: readonly string[], known: ReadonlySet<string>): Task<void> {
  yield* tx.run({ table }, "DELETE FROM comment_uploads WHERE command_id = ? AND id NOT IN (SELECT value FROM json_each(?))", [commandId, JSON.stringify(ids)]);
  for (const id of ids) {
    const { changes } = yield* tx.run(
      { table, key: id },
      "UPDATE comment_uploads SET command_id = ? WHERE id = ? AND page_id = ? AND (command_id IS NULL OR command_id = ?)",
      [commandId, id, pageId, commandId],
    );
    if (!changes && !known.has(id)) throw new Error("A file of the comment is missing.");
  }
}

/** For a command that takes the place of another: `letGo` before that one is deleted, `take` once the new one is there. */
export function movedFiles(from: string, requestId: () => string) {
  let ids: string[] = [];
  return {
    *letGo(tx: WriteTransaction): Task<void> {
      ids = (yield* tx.all<{ id: string }>("SELECT id FROM comment_uploads WHERE command_id = ?", [from])).map(({ id }) => id);
      if (ids.length) yield* tx.run({ table }, "UPDATE comment_uploads SET command_id = NULL WHERE command_id = ?", [from]);
    },
    // With new requests: the server gives its answer to the old ones again, also a refusal.
    *take(tx: WriteTransaction, to: string): Task<void> {
      for (const id of ids)
        yield* tx.run(
          { table, key: id },
          `UPDATE comment_uploads SET command_id = ?, missed = 0, attempts = 0, retry_at = 0, stage_id = NULL, start_request = ?, finalize_request = ? WHERE id = ?`,
          [to, requestId(), requestId(), id],
        );
    },
  };
}

const queuedWithFiles = "SELECT 1 FROM sync_outbox WHERE state = 'queued' AND command->'$.payload.files' IS NOT NULL LIMIT 1";

/** The commands whose files aren't all on the server, with when they may be sent. */
export function* commandsWithFilesToSend(tx: ReadTransaction): Task<Map<string, number>> {
  if (!(yield* tx.all(queuedWithFiles)).length) return new Map();
  const rows = yield* tx.all<{ id: string; at: number }>(
    "SELECT command_id AS id, max(retry_at) AS at FROM comment_uploads WHERE uploaded = 0 AND command_id IS NOT NULL GROUP BY command_id",
  );
  return new Map(rows.map(({ id, at }) => [id, at]));
}

export async function nextCommentFileRetry(replica: Replica, now: number): Promise<number | undefined> {
  if (!(await replica.read(queuedWithFiles)).length) return undefined;
  const [row] = await replica.read<{ at: number | null }>(
    `SELECT min(retry_at) AS at FROM comment_uploads JOIN sync_outbox ON sync_outbox.id = command_id
     WHERE uploaded = 0 AND sync_outbox.state = 'queued' AND retry_at > ? AND ${visibleCommand}`,
    [now],
  );
  return row?.at ?? undefined;
}

/**
 * The server says that a file of the comment isn't there: it waited for more than a day. It is sent again, the same file under
 * the same id. False when that was tried often enough, or when the file isn't one of this iPad's.
 */
export function* sendFilesAgain(tx: WriteTransaction, commandId: string, requestId: () => string): Task<boolean> {
  const rows = yield* tx.all<{ id: string; missed: number }>("SELECT id, missed FROM comment_uploads WHERE command_id = ?", [commandId]);
  if (!rows.length || rows.some(({ missed }) => missed >= MISSED_MAX)) return false;
  for (const { id } of rows)
    yield* tx.run(
      { table, key: id },
      "UPDATE comment_uploads SET uploaded = 0, stage_id = NULL, start_request = ?, finalize_request = ?, missed = missed + 1, attempts = 0, retry_at = 0 WHERE id = ?",
      [requestId(), requestId(), id],
    );
  return true;
}

/** Why the comment can't be sent with its files, for "Changes not sent". */
export type CommentFileRefusal = "comment_file_too_large" | "comment_file_damaged" | "comment_file_refused" | ReturnType<typeof storedStorageLimit>;

/**
 * Sends the files of a queued comment. Returns why they can't be, or `mobile_generation_changed` for a server that was
 * restored; nothing when they are there, or when it is tried again later.
 */
export async function sendCommentFiles(
  replica: Replica,
  transport: UploadTransport | undefined,
  context: CommandContext,
  commandId: string,
  { now, requestId, signal }: { now(): number; requestId(): string; signal: AbortSignal },
): Promise<CommentFileRefusal | "mobile_generation_changed" | undefined> {
  if (!transport) return "comment_file_refused";
  const rows = await replica.read<Row>("SELECT * FROM comment_uploads WHERE command_id = ? AND uploaded = 0 ORDER BY rowid", [commandId]);
  for (const row of rows) {
    if (row.retry_at > now()) return;
    const check = function* (tx: ReadTransaction) {
      const queued = yield* tx.all(
        `SELECT 1 FROM comment_uploads JOIN sync_outbox ON sync_outbox.id = command_id JOIN sync_catalog ON sync_catalog.session = ?
         WHERE comment_uploads.id = ? AND command_id = ? AND start_request = ? AND sync_catalog.watermark->>'incarnation' = ?
           AND sync_catalog.reset IS NULL AND sync_outbox.state = 'queued' AND NOT EXISTS (SELECT 1 FROM sync_recovery) AND ${visibleCommand}`,
        [context.session, row.id, commandId, row.start_request, context.generation],
      );
      const permitted = yield* pageDeadlineCheck(tx, replica, row.page_id, context.session, undefined, true);
      return () => {
        if (signal.aborted || !queued.length || !permitted()) throw new ConnectionError("cancelled", { delivery: "unsent" });
      };
    };
    const update = (set: string, values: (string | number)[]) =>
      replica.write((tx) =>
        tx.run({ table, key: row.id }, `UPDATE comment_uploads SET ${set} WHERE id = ? AND command_id = ? AND start_request = ?`, [
          ...values,
          row.id,
          commandId,
          row.start_request,
        ]),
      );
    try {
      const answer = await sendStaged(
        {
          target: { kind: "commentFile", pageId: row.page_id, key: row.key },
          filename: row.filename,
          mediaType: row.media_type,
          size: row.size,
          hash: row.hash,
          startRequest: row.start_request,
          finalizeRequest: row.finalize_request,
          stageId: row.stage_id,
        },
        {
          transport,
          incarnation: context.generation,
          signal,
          check: async () => (await replica.readSnapshot(check))(),
          beforeSend: () => replica.prepareDispatch(check),
          saveStage: async (stageId) => {
            if (!(await update("stage_id = ?", [stageId])).changes) throw new ConnectionError("cancelled");
          },
          path: async () => {
            const source = await replica.authoredUploadSource(row.hash);
            if (!source) throw new FileCellRefusal({ reason: "damaged_copy" });
            return source.path;
          },
        },
      );
      if (!("commentFile" in answer) || answer.commentFile.id !== row.id) throw new ConnectionError("malformed");
      await update("uploaded = 1, stage_id = NULL, attempts = 0, retry_at = 0", []);
    } catch (error) {
      if (signal.aborted || (error instanceof ConnectionError && error.code === "cancelled")) return;
      const { status, serverCode } = error instanceof ConnectionError ? error.details : {};
      if (serverCode === "mobile_generation_changed") return serverCode;
      // The page is gone, or may not be commented on any more. The comment is asked for by itself, and answered as one without files.
      if (status === 403 || status === 404 || status === 410 || serverCode === "not_a_page") {
        await replica.write((tx) => tx.run({ table }, "UPDATE comment_uploads SET uploaded = 1 WHERE command_id = ?", [commandId]));
        return;
      }
      const outcome = uploadFailure(error);
      if ("refuse" in outcome) {
        const { reason, storageReason } = outcome.refuse;
        if (reason === "storage_limit") return storedStorageLimit(storageReason);
        return reason === "too_large" ? "comment_file_too_large" : reason === "damaged_copy" ? "comment_file_damaged" : "comment_file_refused";
      }
      const at = now() + Math.min(RETRY_MOST, Math.max("retry" in outcome ? outcome.retry : 0, RETRY_BASE * 2 ** Math.min(row.attempts, 8)));
      if ("restart" in outcome)
        await update("attempts = attempts + 1, retry_at = ?, stage_id = NULL, start_request = ?, finalize_request = ?", [at, requestId(), requestId()]);
      else await update("attempts = attempts + 1, retry_at = ?", [at]);
      return;
    }
  }
}
