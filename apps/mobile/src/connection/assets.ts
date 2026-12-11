import { ConnectionError } from "./errors";
import { assertActive, isRedirect, type WireRequest, type WireResponse } from "./http";

export const accountAssetLimit = 2 * 1024 * 1024;
export type AccountAsset = { base64: string; contentType: string };
export type AssetChunk = AccountAsset & { contentRange?: string };
export type AccountAssetFile = AccountAsset & { filename: string };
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
  | { kind: "import"; upload: StagedImport }
  | { kind: "backup"; archiveId: string };
export type AssetRequest = WireRequest & { asset: AssetOperation };
export type AssetResponse = WireResponse & { asset?: AssetChunk };
export type AssetTransport = (request: AssetRequest) => Promise<AssetResponse>;
export const backupTotalTimeoutMs = 2 * 60 * 60 * 1000;

function decodedSize(base64: string) {
  return (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}

export async function exchangeAsset(transport: AssetTransport, request: AssetRequest): Promise<AssetResponse> {
  assertActive(request.signal);
  if (
    !Number.isFinite(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    request.timeoutMs > (request.asset.kind === "backup" ? backupTotalTimeoutMs : request.asset.kind === "import" ? 900_000 : 120_000)
  )
    throw new ConnectionError("invalid_request");
  if (request.asset.kind === "multipart" && decodedSize(request.asset.upload.file.base64) > accountAssetLimit) {
    throw new ConnectionError("request_too_large", { delivery: "unsent" });
  }
  const response = await transport(request);
  assertActive(request.signal);
  if (isRedirect(response.status)) throw new ConnectionError("redirect_blocked", { status: response.status });
  if (response.asset && decodedSize(response.asset.base64) > accountAssetLimit) throw new ConnectionError("response_too_large", { status: response.status });
  return response;
}
