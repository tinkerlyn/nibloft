import { COVER_GRADIENTS, COVER_SOURCES, coverCreditSchema, coverPickInput, coverSchema, type CoverPick, type CoverSource } from "../reuse/covers";
import { coverAssetLimit, type CoverImage, type CoverUpload } from "../connection/assets";
import type { ConnectionClient, RequestOptions, RequestResult } from "../connection/client";
import { mobileApiPrefix } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { pageDeadlineCheck, visibleCommand } from "../policy/pending";
import { isStorageLimit, storedStorageLimit } from "../policy/storage-limit";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { classify, ReplicaError } from "../storage/errors";
import type { CommandContext } from "../sync/types";

// Same gradient values as the browser's PageCover.
export const coverGradients = {
  sunset: "linear-gradient(135deg, #f6d365, #fda085)",
  ocean: "linear-gradient(135deg, #89f7fe, #66a6ff)",
  forest: "linear-gradient(135deg, #c1e59f, #56ab2f)",
  dusk: "linear-gradient(135deg, #a18cd1, #fbc2eb)",
  peach: "linear-gradient(135deg, #ffecd2, #fcb69f)",
  slate: "linear-gradient(135deg, #8e9eab, #3f4c6b)",
} as const satisfies Record<(typeof COVER_GRADIENTS)[number], string>;

export const coverImageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"] as const;
export type StagedCover = CoverImage & { stageId: string };
export type CoverDraft = ({ kind: "file" } & CoverImage) | { kind: "photo"; source: CoverSource; id: string; thumb?: string };
/**
 * `operationId` names this preparation on the server: the ID of the queued cover command, kept with the draft. A retry
 * after a lost reply, a restart or an app kill sends it again and gets the same pending upload back.
 */
export type PrepareCover = (
  pageId: string,
  context: CommandContext,
  draft: CoverDraft,
  file?: CoverUpload,
  signal?: AbortSignal,
  operationId?: string,
  beforeSend?: RequestOptions["beforeSend"],
) => Promise<CoverPick>;
export type CoverPreparation = { id: string; pageId: string; draft: CoverDraft; readFailure?: unknown };
export const coverDraftBudget = 2 * coverAssetLimit;
export const coverPreparationLimit = 4;

/** A picture above the server's cover upload limit (discovery `assets.coverUploadMaxBytes`), refused before upload. */
export class CoverOverServerLimit extends Error {
  constructor(readonly maxBytes: number) {
    super("The image is larger than the server's cover upload limit.");
  }
}

/** The limit in whole megabytes for the message, rounded down so the number shown is never above the real one. */
export const coverLimitMegabytes = (maxBytes: number) => Math.max(0.1, Math.floor((maxBytes / (1024 * 1024)) * 10) / 10);

/** Narrow the picker's limit to the server's ceiling, and say so when the server's ceiling is what refused the file. */
export function withServerLimit<T extends CoverImage>(
  pick: (path: string, limit: number) => Promise<T | null>,
  serverMaxBytes: number | undefined,
): (path: string, limit: number) => Promise<T | null> {
  if (serverMaxBytes === undefined) return pick;
  return async (path, limit) => {
    const bounded = Math.min(limit, serverMaxBytes);
    const serverBound = serverMaxBytes < limit;
    let file: T | null;
    try {
      file = await pick(path, bounded);
    } catch (error) {
      if (serverBound && error instanceof ConnectionError && error.code === "request_too_large") throw new CoverOverServerLimit(serverMaxBytes);
      throw error;
    }
    if (file && serverBound && file.size > serverMaxBytes) throw new CoverOverServerLimit(serverMaxBytes);
    return file;
  };
}

export function assertCoverImage(file: CoverImage, limit = coverAssetLimit) {
  if (!(coverImageTypes as readonly string[]).includes(file.contentType) || !/^[a-f0-9]{64}$/.test(file.hash) || !file.filename) {
    throw new ConnectionError("invalid_request", { serverCode: "cover_not_image" });
  }
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > limit) {
    throw new ConnectionError("request_too_large", { serverCode: limit < coverAssetLimit ? "cover_storage_limit" : "cover_too_large" });
  }
}

function payload(result: RequestResult<unknown>) {
  if (result.notModified) throw new ConnectionError("malformed");
  return result.data;
}

function readPick(value: unknown): CoverPick {
  const { cover, credit, copied } = record(value);
  const url = coverSchema.unwrap().safeParse(cover);
  const attribution = coverCreditSchema.safeParse(credit);
  if (!url.success || !attribution.success || typeof copied !== "boolean") throw new ConnectionError("malformed");
  return { cover: url.data, credit: attribution.data, copied };
}

const allowedSource = (value: unknown): value is CoverSource => COVER_SOURCES.some((source) => source === value);

export function coverGallery(remote: Pick<ReturnType<ConnectionClient["forAccount"]>, "request">) {
  return {
    async sources(signal: AbortSignal) {
      const { sources } = record(payload(await remote.request(mobileApiPrefix + "/covers/sources", { signal })));
      if (!Array.isArray(sources)) throw new ConnectionError("malformed");
      return sources.filter(allowedSource);
    },
    async search(source: CoverSource, query: string, page: number, signal: AbortSignal) {
      const params = new URLSearchParams({ source, q: query, page: String(page) });
      const { photos, more } = record(payload(await remote.request(mobileApiPrefix + "/covers/search?" + params, { signal })));
      if (!Array.isArray(photos) || typeof more !== "boolean") throw new ConnectionError("malformed");
      return {
        more,
        photos: photos.flatMap((photo: unknown) => {
          const { id, alt, thumb, credit } = record(photo);
          const chosen = coverPickInput.safeParse({ source, id });
          const attribution = coverCreditSchema.safeParse(credit);
          if (
            !chosen.success ||
            !attribution.success ||
            !attribution.data ||
            typeof alt !== "string" ||
            typeof thumb !== "string" ||
            !/^https:\/\/[^\s]+$/.test(thumb)
          )
            return [];
          return [{ ...chosen.data, alt, thumb, credit: attribution.data }];
        }),
      };
    },
  };
}

export function coverPreparation(
  remote: Pick<Awaited<ReturnType<ConnectionClient["pinAccount"]>>, "request" | "postCoverImage">,
  upload: boolean,
  gallery: boolean,
  replay = false,
): PrepareCover {
  return async (pageId, { generation }, draft, file, signal, operationId, beforeSend) => {
    // An older server refuses unknown query fields, so the ID goes only where discovery announces replay.
    const query = "?" + new URLSearchParams({ pageId, incarnation: generation, ...(replay && operationId && { operationId }) });
    if (draft.kind === "photo") {
      if (!gallery) throw new ConnectionError("api_error", { serverCode: "cover_unavailable" });
      const { source, id } = draft;
      return readPick(
        payload(
          await remote.request(mobileApiPrefix + "/covers/photo" + query, {
            method: "POST",
            body: { source, id },
            singleAttempt: true,
            signal,
            beforeSend,
          }),
        ),
      );
    }
    if (!upload) throw new ConnectionError("api_error", { serverCode: "cover_unavailable" });
    if (!file) throw new ConnectionError("api_error", { serverCode: "cover_local_missing" });
    return readPick(payload(await remote.postCoverImage(query, file, signal, beforeSend)));
  };
}

const coverRows = "json_extract(command, '$.type') = 'page.setCover' AND json_extract(command, '$.payload.id') = ?";

export function* latestCover(tx: ReadTransaction, pageId: string) {
  const [entry] = yield* tx.all<{ id: string; command: string; base_values: string; session: string; generation: string; replaceable: number }>(
    `SELECT id, command, base_values, session, generation, state = 'queued' AND wire_command IS NULL AS replaceable
     FROM sync_outbox WHERE ${coverRows} AND state IN ('queued', 'sent') AND ${visibleCommand} ORDER BY sequence DESC LIMIT 1`,
    [pageId],
  );
  return entry;
}

export function* coverRoom(tx: ReadTransaction, replacing?: string): Task<number> {
  const [row] = yield* tx.all<{ total: number }>("SELECT coalesce(sum(size), 0) AS total FROM page_cover_drafts WHERE command_id IS NOT ?", [
    replacing ?? null,
  ]);
  return Math.max(0, Math.min(coverAssetLimit, coverDraftBudget - row!.total));
}

export function* keepCoverDraft(tx: WriteTransaction, id: string, file?: StagedCover): Task<void> {
  if (file) assertCoverImage(file, yield* coverRoom(tx));
  yield* tx.run(
    { table: "page_cover_drafts", key: id },
    "INSERT INTO page_cover_drafts (command_id, hash, upload_id, size, filename, content_type) VALUES (?, ?, ?, ?, ?, ?)",
    [id, file?.hash ?? null, file?.stageId ?? null, file?.size ?? 0, file?.filename ?? null, file?.contentType ?? null],
  );
}

export function readCoverDraft(replica: Replica, id: string) {
  return replica.read<{ hash: string | null; prepared: string | null; retry_at: number }>(
    "SELECT hash, prepared, retry_at FROM page_cover_drafts WHERE command_id = ?",
    [id],
  ).then(([draft]) => draft);
}

export const readPreparedCover = (prepared: string) => readPick(JSON.parse(prepared));

export async function uploadCoverDraft(
  replica: Replica,
  upload: PrepareCover | undefined,
  context: CommandContext,
  { id, pageId, draft }: CoverPreparation,
  now: number,
  signal: AbortSignal,
) {
  const stored = await readCoverDraft(replica, id);
  if (!stored || stored.retry_at > now || stored.prepared || signal.aborted) return;
  if (!upload) throw new ConnectionError("api_error", { serverCode: "cover_unavailable" });
  const source = stored.hash ? await replica.authoredUploadSource(stored.hash) : undefined;
  if (draft.kind === "file" && !source) throw new ConnectionError("api_error", { serverCode: "cover_local_missing" });
  const check = function* (tx: ReadTransaction) {
    const [queued] = yield* tx.all(
      `SELECT 1 FROM sync_outbox JOIN sync_catalog ON sync_catalog.session = sync_outbox.session
       WHERE sync_outbox.id = ? AND sync_outbox.session = ? AND sync_outbox.generation = ?
         AND sync_catalog.watermark->>'incarnation' = sync_outbox.generation AND sync_catalog.reset IS NULL
         AND sync_outbox.state = 'queued' AND NOT EXISTS (SELECT 1 FROM sync_recovery) AND ${visibleCommand}`,
      [id, context.session, context.generation],
    );
    const permitted = yield* pageDeadlineCheck(tx, replica, pageId, context.session, undefined, true);
    return () => {
      if (signal.aborted || !queued || !permitted()) throw new ConnectionError("cancelled", { delivery: "unsent" });
    };
  };
  (await replica.readSnapshot(check))();
  // The command ID is stable for this draft: a replacement queues a new command, a retry keeps it.
  const file = draft.kind === "file" && source ? { ...draft, ...source } : undefined;
  return readPick(await upload(pageId, context, draft, file, signal, id, () => replica.prepareDispatch(check)));
}

export function coverRetryDelay(error: unknown): number | undefined {
  if (error instanceof ConnectionError) {
    if (error.details.serverCode !== "cover_draft_limit" && ["offline", "timeout", "server_error", "throttled"].includes(error.code)) {
      return error.details.retryAfterMs ?? 0;
    }
    return;
  }
  const storage = classify(error);
  if (storage instanceof ReplicaError && (storage.code === "busy" || storage.code === "file-io")) return 0;
}

export function* deferCover(tx: WriteTransaction, id: string, now: number, retryAfter: number): Task<boolean> {
  const [draft] = yield* tx.all<{ attempts: number }>("SELECT attempts FROM page_cover_drafts WHERE command_id = ?", [id]);
  if (!draft) return false;
  const attempts = draft.attempts + 1;
  const retryAt = attempts < coverPreparationLimit ? now + Math.max(retryAfter, 15_000 * 2 ** draft.attempts) : 0;
  yield* tx.run({ table: "page_cover_drafts", key: id }, "UPDATE page_cover_drafts SET attempts = ?, retry_at = ? WHERE command_id = ?", [attempts, retryAt, id]);
  return retryAt > 0;
}

export async function nextCoverRetry(replica: Replica, now: number) {
  const [row] = await replica.read<{ retry_at: number | null }>(
    `SELECT min(d.retry_at) AS retry_at FROM page_cover_drafts AS d JOIN sync_outbox ON sync_outbox.id = d.command_id
     WHERE sync_outbox.state IN ('queued', 'sent') AND d.retry_at > ? AND ${visibleCommand}`,
    [now],
  );
  return row?.retry_at;
}

export const canRetryCoverPreparation = (reason: string | null, kind?: CoverDraft["kind"]) =>
  isStorageLimit(reason) || reason === "cover_retry_exhausted" || reason === "cover_page_unavailable" || (reason === "cover_missing" && kind === "file");

export function coverFailure(error: unknown, kind?: CoverDraft["kind"]): string | undefined {
  if (!(error instanceof ConnectionError)) return "cover_local_missing";
  const { status, serverCode, storageReason } = error.details;
  // The space is full, whatever the picture's size. `cover_storage_limit` is this iPad's own room for pictures not sent yet.
  if (serverCode === "storage_limit") return storedStorageLimit(storageReason);
  if (
    serverCode === "cover_draft_expired" ||
    serverCode === "cover_draft_limit" ||
    serverCode === "cover_unavailable" ||
    serverCode === "cover_local_missing" ||
    serverCode === "cover_stage_failed" ||
    serverCode === "cover_storage_limit" ||
    serverCode === "cover_not_image"
  )
    return serverCode;
  if (error.code === "locked" || error.code === "forbidden") return error.code === "locked" ? "locked" : "no_permission";
  if (status === 404 || status === 410) return kind === "file" ? "cover_page_unavailable" : "cover_missing";
  if (status === 413 || error.code === "request_too_large") return "cover_too_large";
  if (status === 415) return "cover_not_image";
  if (status === 400 || status === 422 || ["malformed", "invalid_request", "response_too_large"].includes(error.code)) return "cover_refused";
}
