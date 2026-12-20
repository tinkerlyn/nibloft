import { ConnectionError } from "./errors";
import { assertActive, isRedirect, type WireRequest, type WireResponse } from "./http";

export const accountAssetLimit = 2 * 1024 * 1024;
export const coverAssetLimit = 50 * 1024 * 1024;
/** The device upload routes take chunks of at most 1 MiB. */
export const uploadChunkLimit = 1024 * 1024;
/** The code of a chunk that could not be read in full from its kept file. */
export const keptCopyChanged = "kept_copy_changed";
export type AccountAsset = { base64: string; contentType: string };
export type AssetChunk = AccountAsset & { contentRange?: string };
export type AccountAssetFile = AccountAsset & { filename: string };
export type AuthoredFile = { filename: string; contentType: string; size: number; hash: string };
export type CoverImage = AuthoredFile;
export type StagedUpload = AuthoredFile & { path: string; temporaryDirectory: string };
export type CoverUpload = StagedUpload;
export type AccountMultipart = { file: AccountAssetFile; fields?: Readonly<Record<string, string>> };
export type StagedImport = {
  directory: string;
  workspaceId: string;
  parentId: string | null;
  files: { name: string; size: number; hash?: string }[];
  dispatch: () => Promise<void>;
  limit: number;
  progress?: (percent: number) => void;
};
export type AssetOperation =
  | { kind: "binary"; range?: { start: number; end: number; etag: string } }
  | { kind: "multipart"; upload: AccountMultipart }
  | { kind: "filePage"; upload: StagedUpload; fields: Record<string, string> }
  | { kind: "cover"; upload: CoverUpload }
  /** One slice of a kept file, sent as the raw body of a resumable upload request. */
  | { kind: "chunk"; upload: { path: string; offset: number; length: number } }
  | { kind: "import"; upload: StagedImport };
export type AssetRequest = WireRequest & { asset: AssetOperation };
export type AssetResponse = WireResponse & { asset?: AssetChunk };
export type AssetTransport = (request: AssetRequest) => Promise<AssetResponse>;
export const coverUploadTimeoutMs = (size: number) => Math.min(900_000, 60_000 + Math.ceil(size / (64 * 1024)) * 1000);

function decodedSize(base64: string) {
  return (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}

export async function exchangeAsset(transport: AssetTransport, request: AssetRequest): Promise<AssetResponse> {
  assertActive(request.signal);
  if (
    !Number.isFinite(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    request.timeoutMs > (request.asset.kind === "filePage" || request.asset.kind === "import" || request.asset.kind === "cover" ? 900_000 : 120_000)
  )
    throw new ConnectionError("invalid_request");
  if (request.asset.kind === "multipart" && decodedSize(request.asset.upload.file.base64) > accountAssetLimit) {
    throw new ConnectionError("request_too_large", { delivery: "unsent" });
  }
  if (
    request.asset.kind === "chunk" &&
    (!Number.isSafeInteger(request.asset.upload.offset) ||
      request.asset.upload.offset < 0 ||
      !Number.isSafeInteger(request.asset.upload.length) ||
      request.asset.upload.length < 1 ||
      request.asset.upload.length > uploadChunkLimit)
  ) {
    throw new ConnectionError("request_too_large", { delivery: "unsent" });
  }
  if (request.asset.kind === "cover" && (!Number.isSafeInteger(request.asset.upload.size) || request.asset.upload.size < 1 || request.asset.upload.size > coverAssetLimit)) {
    throw new ConnectionError("request_too_large", { delivery: "unsent" });
  }
  const response = await transport(request);
  assertActive(request.signal);
  if (isRedirect(response.status)) throw new ConnectionError("redirect_blocked", { status: response.status });
  if (response.asset && decodedSize(response.asset.base64) > accountAssetLimit) throw new ConnectionError("response_too_large", { status: response.status });
  return response;
}
