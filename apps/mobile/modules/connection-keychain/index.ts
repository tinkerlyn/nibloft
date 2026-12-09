import { requireNativeModule } from "expo";

type NativeFailure = "invalid_url" | "cancelled" | "timeout" | "tls" | "offline" | "invalid_request" | "response_too_large";

export const connectionKeychain = requireNativeModule<{
  loadCatalog(): Promise<string | null>;
  saveCatalog(catalog: string): Promise<void>;
  loadCatalogBackup(): Promise<string | null>;
  restoreCatalog(catalog: string): Promise<void>;
  readCredential(key: string): Promise<string | null>;
  writeCredential(key: string, value: string): Promise<void>;
  removeCredential(key: string): Promise<void>;
  checkInput?(): string | null;
  clock(): { elapsedMs: number; wallMs: number; bootId: string | null };
  request(
    id: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
    maxResponseBytes?: number,
  ): Promise<{ status: number; headers: Record<string, string>; body: string } | { error: NativeFailure; delivery?: "unsent" | "unknown" }>;
  cancelRequest(id: string): Promise<void>;
  addListener(event: "connectionPathChanged", listener: (event: { available: boolean }) => void): { remove(): void };
  acquireLock(key: string): Promise<string>;
  releaseLock(key: string, id: string): Promise<void>;
}>("ConnectionKeychain");
