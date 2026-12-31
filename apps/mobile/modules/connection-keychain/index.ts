import { requireNativeModule } from "expo";

type NativeFailure =
  "invalid_url" | "cancelled" | "timeout" | "tls" | "offline" | "invalid_request" | "response_too_large" | "request_too_large" | "storage";

type Failure = { error: NativeFailure; delivery?: "unsent" | "unknown" };
type Response = { status: number; headers: Record<string, string>; body: string };
export type ImageProfile = "link" | "document";
export type DisplayImage = { base64: string; mime: "image/jpeg" | "image/png"; width: number; height: number };
/** A file dropped on the app, as `FileDropView` copied it. */
export type DroppedFile = { path: string; filename: string; contentType: string };
type CopiedFiles = { files: { filename: string; contentType: string; size: number; hash: string; width?: number; height?: number }[] } | Failure | { error: "attachment_disk_full" };
type FilePart = { filename: string; contentType: string; base64: string };

export const connectionKeychain = requireNativeModule<{
  loadCatalog(): Promise<string | null>;
  saveCatalog(catalog: string): Promise<void>;
  loadCatalogBackup(): Promise<string | null>;
  restoreCatalog(catalog: string): Promise<void>;
  readCredential(key: string): Promise<string | null>;
  writeCredential(key: string, value: string): Promise<void>;
  removeCredential(key: string): Promise<void>;
  checkInput?(): string | null;
  preferredLanguages(): string[];
  downloadFreeBytes(): number;
  downloadNetwork(): { available: boolean };
  clock(): { elapsedMs: number; wallMs: number; bootId: string | null };
  request(
    id: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
    maxResponseBytes?: number,
  ): Promise<Response | Failure>;
  /** Opens a WebSocket under the rules of `request`. False: the address is not allowed. */
  openSocket(id: string, url: string): boolean;
  sendSocket(id: string, base64: string): void;
  /** Ends the socket with a close frame; no event follows. */
  closeSocket(id: string): void;
  addListener(event: "socketOpened", listener: (event: { id: string }) => void): { remove(): void };
  addListener(event: "socketMessage", listener: (event: { id: string; base64: string }) => void): { remove(): void };
  /** `code` 0 without a close frame: `error` is the failure then. */
  addListener(
    event: "socketClosed",
    listener: (event: { id: string; code: number; reason: string; error?: NativeFailure | null }) => void,
  ): { remove(): void };
  requestCardImage(
    id: string,
    url: string,
    host: string,
    timeoutMs: number,
    profile: ImageProfile,
  ): Promise<DisplayImage | Failure | { error: "malformed" | "server_error" | "throttled" }>;
  requestBinary(id: string, url: string, headers: Record<string, string>, timeoutMs: number): Promise<(Response & { base64?: string }) | Failure>;
  requestMultipart(
    id: string,
    url: string,
    headers: Record<string, string>,
    file: FilePart,
    fields: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<Response | Failure>;
  pickPagePDF(path: string): Promise<{ filename: string; contentType: string; size: number; hash: string } | Failure | { error: "pdf_disk_full" } | null>;
  prepareFilePage(file: Record<string, string>, fields: Record<string, string>):
    Promise<{ path: string; contentType: string } | { error: "pdf_copy_changed" | "pdf_stage_failed" | "pdf_disk_full" }>;
  prepareCoverMultipart(file: { path: string; temporaryDirectory: string; filename: string; contentType: string; size: string; hash: string }):
    Promise<{ path: string; contentType: string } | { error: "cover_local_missing" | "cover_stage_failed" }>;
  requestCoverMultipart(id: string, url: string, headers: Record<string, string>, path: string, contentType: string, timeoutMs: number): Promise<Response | Failure>;
  /** Sends bytes [offset, offset + length) of a file as an application/octet-stream PATCH body. copyChanged: the file is shorter than that. */
  requestUploadChunk(
    id: string,
    url: string,
    headers: Record<string, string>,
    path: string,
    offset: number,
    length: number,
    timeoutMs: number,
  ): Promise<Response | Failure | { copyChanged: true }>;
  /** Copies chosen files into the given protected paths, one file per path, and reports each copy's digest. */
  pickAttachments(
    source: "files" | "photos" | "camera",
    paths: string[],
    limit: number,
  ): Promise<CopiedFiles | { error: "camera_unavailable" } | null>;
  /** Whether this iPad has a camera. */
  cameraAvailable(): boolean;
  /** Copies of the files on the pasteboard, as `FileDropView` hands over dropped ones. */
  pastedFiles(): Promise<{ files: DroppedFile[]; failed: number }>;
  /** Copies files that `FileDropView` or `pastedFiles` received into the given protected paths, as `pickAttachments` does, and removes its own copies. */
  adoptDroppedFiles(files: readonly DroppedFile[], paths: string[], limit: number): Promise<CopiedFiles | null>;
  pickCoverImage(path: string, limit: number): Promise<{ filename: string; contentType: string; size: number; hash: string } | Failure | null>;
  pickAccountFile(mimeTypes: readonly string[]): Promise<FilePart | Failure | null>;
  pickImportFiles(
    directory: string,
    extensions: string[],
    maxFiles: number,
    limit: number,
  ): Promise<
    | { files: { name: string; size: number; hash: string }[] }
    | { error: "tooManyFiles" | "unsupportedFile" | "uploadTooLarge" | "pickFailed"; name?: string }
    | null
  >;
  readImportCsv(directory: string, limit: number, size: number, hash: string): Promise<{ csv: string } | { error: "import_copy_changed" }>;
  prepareImport(
    directory: string,
    workspace: string,
    parent: string | null,
    files: { name: string; size: string; hash: string }[],
    limit: number,
  ): Promise<{ path: string; contentType: string } | { error: "import_copy_changed" | "import_disk_full" | "import_stage_failed" }>;
  requestImport(id: string, url: string, headers: Record<string, string>, path: string, contentType: string, timeoutMs: number): Promise<Response | Failure>;
  addListener(event: "importUploadProgress", listener: (event: { id: string; percent: number }) => void): { remove(): void };
  cancelRequest(id: string): Promise<void>;
  addListener(event: "connectionPathChanged", listener: (event: { available: boolean }) => void): { remove(): void };
  acquireLock(key: string): Promise<string>;
  releaseLock(key: string, id: string): Promise<void>;
}>("ConnectionKeychain");
