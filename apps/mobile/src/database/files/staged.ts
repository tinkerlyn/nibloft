import { keptCopyChanged } from "../../connection/assets";
import type { RequestOptions } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import type { MobileAssetFinalized, MobileAssetStage, MobileAssetStageInput, MobileAssetStart, MobileCommentFileFinalized, MobileCommentFileStart, MobileFileCellFinalized, MobileFileCellStart } from "../../reuse/contracts";
import type { StorageLimitReason } from "../../reuse/storage";

/*
 * Without anything of the database, its types neither: the sync engine sends the files of comments with this, and is loaded before it.
 */

export type FileCellReason =
  "too_large" | "storage_limit" | "no_permission" | "row_unavailable" | "property_unavailable" | "locked" | "too_many_files" | "damaged_copy" | "refused";
/** `storageReason` is which limit a `storage_limit` refusal named, if the server said. */
export type FileCellFailure = { reason: FileCellReason; storageReason?: StorageLimitReason; maxBytes?: number };

export type UploadSource = { path: string; offset: number; length: number };
export type UploadTransport = {
  start(input: MobileAssetStageInput, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileFileCellStart | MobileAssetStart | MobileCommentFileStart>;
  status(query: { incarnation: string; stageId: string }, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileAssetStage>;
  chunk(query: { incarnation: string; stageId: string; offset: number }, source: UploadSource, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileAssetStage>;
  finalize(input: { incarnation: string; stageId: string; requestId: string }, signal: AbortSignal, beforeSend?: RequestOptions["beforeSend"]): Promise<MobileFileCellFinalized | MobileAssetFinalized | MobileCommentFileFinalized>;
};

/** A refusal a person can act on; nothing is retried until they do. */
export class FileCellRefusal extends Error {
  constructor(readonly failure: FileCellFailure) {
    super("The server refused this file: " + failure.reason);
    this.name = "FileCellRefusal";
  }
}

/** The server no longer has the stage: start a new upload. */
export class StageGone extends Error {}

export type StagedFile = {
  target: MobileAssetStageInput["target"];
  filename: string;
  mediaType: string;
  size: number;
  hash: string;
  /** The request IDs, kept before anything is sent: an answer that was lost is given again. */
  startRequest: string;
  finalizeRequest: string;
  /** Of an upload that was interrupted. */
  stageId: string | null;
};
type Finished = Awaited<ReturnType<UploadTransport["finalize"]>>;

const statusOf = (error: unknown) => (error instanceof ConnectionError ? error.details.status : undefined);
const codeOf = (error: unknown) => (error instanceof ConnectionError ? error.details.serverCode : undefined);

/** Brings a file through the server's upload stage, from where an earlier attempt left it, and returns the server's answer. */
export async function sendStaged(
  { target, filename, mediaType, size, hash, startRequest, finalizeRequest, stageId: known }: StagedFile,
  work: {
    transport: UploadTransport;
    incarnation: string;
    signal: AbortSignal;
    /** Throws when the file must not be sent any more. */
    check(): Promise<void>;
    beforeSend: RequestOptions["beforeSend"];
    /** Keeps the stage, so that the upload resumes there. */
    saveStage(stageId: string): Promise<void>;
    path(): Promise<string>;
    progress?(done: number): void;
  },
): Promise<Finished> {
  const { transport, incarnation, signal, check, beforeSend } = work;
  await check();
  let stage: MobileAssetStage | undefined;
  let missing: string | undefined;
  if (known) {
    try {
      stage = await transport.status({ incarnation, stageId: known }, signal, beforeSend);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      // Finalized after its reply was lost, or expired. The start request tells which.
      missing = known;
    }
  }
  if (!stage) {
    await check();
    const started = await transport.start({ incarnation, requestId: startRequest, target, filename, mediaType, size, sha256: hash }, signal, beforeSend);
    // A lost reply to an earlier finalize: the server saved the result under the start request.
    if ("status" in started) return started.result;
    // The receipt repeats a stage that no longer exists: start again with new request IDs.
    if (started.stageId === missing) throw new StageGone();
    stage = started;
    await work.saveStage(stage.stageId);
  }
  const { stageId, maxChunkBytes } = stage;
  const path = await work.path();
  const chunk = Math.max(1, Math.min(maxChunkBytes, size));
  let offset = stage.offset;
  for (let resumed = 0; offset < size;) {
    await check();
    work.progress?.(offset / size);
    try {
      offset = (await transport.chunk({ incarnation, stageId, offset }, { path, offset, length: Math.min(chunk, size - offset) }, signal, beforeSend)).offset;
    } catch (error) {
      // Another attempt reached the server first. Continue at the offset it acknowledged.
      if (codeOf(error) !== "asset_upload_offset" || ++resumed > 3) throw error;
      offset = (await transport.status({ incarnation, stageId }, signal, beforeSend)).offset;
    }
  }
  work.progress?.(1);
  try {
    await check();
    return await transport.finalize({ incarnation, stageId, requestId: finalizeRequest }, signal, beforeSend);
  } catch (error) {
    // Not all of it is there after all: asked again later.
    if (codeOf(error) === "asset_upload_incomplete") throw new ConnectionError("server_error", { status: statusOf(error), serverCode: codeOf(error) });
    throw error;
  }
}

/** How an upload request failed: retry later, start the stage again, or tell the person. */
export function uploadFailure(error: unknown): { retry: number } | { restart: true } | { refuse: FileCellFailure } {
  if (error instanceof FileCellRefusal) return { refuse: error.failure };
  if (error instanceof StageGone) return { restart: true };
  if (!(error instanceof ConnectionError)) return { retry: 0 };
  const status = statusOf(error);
  const code = codeOf(error);
  if (code === "asset_stage_unavailable" || code === "asset_request_expired" || code === "file_upload_unavailable" ||
      code === "file_upload_expired" || code === "id_reused" || code === "mobile_generation_changed" || code === "too_many_files") {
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
