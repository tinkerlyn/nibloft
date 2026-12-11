import { requireNativeModule } from "expo";

type NativeFailure = "invalid_url" | "cancelled" | "timeout" | "tls" | "offline" | "invalid_request" | "response_too_large" | "request_too_large";

type Failure = { error: NativeFailure; delivery?: "unsent" | "unknown" };
type Response = { status: number; headers: Record<string, string>; body: string };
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
  downloadNetwork(): { available: boolean; wifi: boolean };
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
  requestBinary(id: string, url: string, headers: Record<string, string>, timeoutMs: number): Promise<(Response & { base64?: string }) | Failure>;
  requestMultipart(
    id: string,
    url: string,
    headers: Record<string, string>,
    file: FilePart,
    fields: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<Response | Failure>;
  pickAccountFile(mimeTypes: readonly string[]): Promise<FilePart | Failure | null>;
  cancelRequest(id: string): Promise<void>;
  addListener(event: "connectionPathChanged", listener: (event: { available: boolean; wifi: boolean }) => void): { remove(): void };
  acquireLock(key: string): Promise<string>;
  releaseLock(key: string, id: string): Promise<void>;
}>("ConnectionKeychain");
