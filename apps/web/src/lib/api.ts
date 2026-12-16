import { useSyncExternalStore } from "react";
import {
  t,
  intlLocale,
  type CellValue,
  type DatabaseRow,
  type FileBody,
  type KnownPageType,
  type NewRowValues,
  type PageDetail,
  type PageSummary,
  type RelatedRow,
} from "@nibloft/shared";

import { changingSession } from "./session-change";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The server couldn't be reached (no network, or the server is down behind its proxy). */
export const isOfflineError = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 0;

// Whether the last request reached the server. Answers served from the offline copy don't count.
let reachable = true;
const listeners = new Set<() => void>();
function setReachable(value: boolean) {
  if (value === reachable) return;
  reachable = value;
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  window.addEventListener("online", l);
  window.addEventListener("offline", l);
  return () => {
    listeners.delete(l);
    window.removeEventListener("online", l);
    window.removeEventListener("offline", l);
  };
};
export const isOnline = () => navigator.onLine && reachable;
/** False while the device is offline or the server can't be reached. */
export const useOnline = () => useSyncExternalStore(subscribe, isOnline);

/** Status codes of a reverse proxy whose server is down: same as being offline. */
const GATEWAY_ERRORS = new Set([502, 503, 504]);

interface RequestOptions {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  syncIncarnation?: string;
  signal?: AbortSignal;
}

export const instanceSettingsSaved = "nibloft:instance-settings-saved";

export async function api<T>(path: string, init: RequestOptions = {}): Promise<T> {
  return (await request<T>(path, init)).data as T;
}

export async function apiWithSource<T>(path: string, signal?: AbortSignal): Promise<{ data: T; fromOffline: boolean }> {
  const { data, fromOffline } = await request<T>(path, { signal });
  return { data: data as T, fromOffline };
}

/**
 * A GET answered "not modified" (data: null) when the server's version is still `etag`, so that refreshing a large
 * answer that didn't change costs neither the download nor the parsing.
 */
export function apiIfChanged<T>(path: string, etag: string | null | undefined) {
  return request<T>(path, { etag });
}

async function request<T>(path: string, init: RequestOptions & { etag?: string | null }) {
  const changesSession =
    (init.method === "POST" &&
      (["/auth/login", "/auth/login/2fa", "/auth/login/passkey", "/auth/logout", "/auth/logout-everywhere", "/setup"].includes(path) || /^\/invitations\/[^/]+\/accept$/.test(path))) ||
    (path === "/auth/me" && (init.method === "DELETE" || (init.method === "PATCH" && !!(init.body as { newPassword?: string } | undefined)?.newPassword)));
  let res: Response;
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.syncIncarnation) headers["X-Nibloft-Sync-Incarnation"] = init.syncIncarnation;
  if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
  if (init.etag) headers["if-none-match"] = init.etag;
  try {
    const send = () =>
      fetch(`/api${path}`, {
        method: init.method ?? "GET",
        credentials: "same-origin",
        cache: path === "/auth/me" ? "no-store" : undefined,
        headers,
        signal: init.signal,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    res = await (changesSession ? changingSession(send) : send());
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    setReachable(false);
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  const gateway = GATEWAY_ERRORS.has(res.status);
  const data = res.headers.get("content-type")?.includes("application/json") ? await (gateway ? res.json().catch(() => null) : res.json()) : null;
  // The server's own errors (a photo library or webhook that failed) carry a code; a proxy's don't.
  if (gateway && typeof data?.error !== "string") {
    setReachable(false);
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  // The service worker marks the answers it takes from its offline copy.
  const fromOffline = res.headers.has("x-nibloft-offline");
  setReachable(!fromOffline);
  if (res.status === 304 && init.etag) return { data: null, etag: init.etag, fromOffline };
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? "error", data?.message ?? t("common.errorStatus", { status: res.status }));
  }
  if (path === "/admin/settings" && init.method === "PUT") window.dispatchEvent(new Event(instanceSettingsSaved));
  return { data: data as T, etag: res.headers.get("etag"), fromOffline };
}

export type JsonPageType = Exclude<KnownPageType, "file">;

/** A creation error in the reader's language. The server's own message stays where it says more (a PDF's exact problem). */
export function creationError(error: ApiError, maxBytes?: number) {
  const message = (() => {
    switch (error.code) {
      case "offline":
        return t("typedCreate.offline");
      case "validation":
      case "invalid_input":
        return t("typedCreate.invalidInput");
      case "not_found":
      case "forbidden":
      case "destination_not_accessible":
        return t("typedCreate.noAccess");
      case "page_type_leaf":
        return t("error.pageTypeLeaf");
      case "page_type_space_synced":
        return t("error.pageTypeSpaceSynced");
      case "file_body_unavailable":
        return t("error.fileBodyUnavailable");
      case "pdf_validation_unavailable":
        return t("error.filePageParserUnavailable");
      case "page_type_disabled":
      case "unsupported_page_type":
        return t("typedCreate.disabled");
      case "idempotency_key_reused":
        return t("typedCreate.keyReused");
      case "file_too_large":
        return maxBytes
          ? t("typedCreate.tooLargeWithLimit", { limit: new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 2 }).format(maxBytes / 1024 ** 2) })
          : t("typedCreate.tooLarge");
      case "unsupported_file_type":
        return t("typedCreate.notPdf");
      case "invalid_pdf":
        // Truncated, unreadable or encrypted: the server says which.
        return error.message || t("typedCreate.invalidPdf");
      default:
        return error.message || t("common.errorStatus", { status: error.status });
    }
  })();
  return new ApiError(error.status, error.code, message);
}

async function createJson<T>(path: string, body: { pageType?: JsonPageType } & Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const typed = body.pageType && body.pageType !== "document";
  if (typed && !isOnline()) throw creationError(new ApiError(0, "offline", ""));
  try {
    return await api<T>(path, { method: "POST", body, idempotencyKey });
  } catch (error) {
    throw typed && error instanceof ApiError ? creationError(error) : error;
  }
}

export function createPage(body: { workspaceId: string; parentId: string | null; title: string; pageType?: JsonPageType }, idempotencyKey?: string) {
  return createJson<{ page: PageSummary }>("/pages", body, idempotencyKey);
}

export interface CreatedRow {
  row: DatabaseRow;
  related: Record<string, RelatedRow>;
  people: Record<string, string>;
}

/** The type to send with a new row. A File row needs its PDF (the upload dialog): without one, the row is an ordinary one. */
export const jsonRowType = (pageType: string | undefined): { pageType?: JsonPageType } =>
  pageType === "notebook" || pageType === "whiteboard" ? { pageType } : {};

export function createRow(databaseId: string, { values = {}, pageType, ...body }: Partial<NewRowValues> = {}, idempotencyKey?: string) {
  return createJson<CreatedRow>(`/databases/${databaseId}/rows`, { ...body, values, ...jsonRowType(pageType) }, idempotencyKey);
}

interface FilePageUpload {
  workspaceId?: string;
  parentId?: string;
  databaseId?: string;
  title?: string;
  props?: Record<string, CellValue>;
  file: File;
  idempotencyKey: string;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

export function createFilePage({ file, idempotencyKey, onProgress, signal, props, ...fields }: FilePageUpload): Promise<{ page: PageDetail; body: FileBody }> {
  if (!isOnline()) return Promise.reject(creationError(new ApiError(0, "offline", "")));
  if (signal?.aborted) return Promise.reject(signal.reason);
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) if (value !== undefined) form.append(field, value);
  if (props) form.append("props", JSON.stringify(props));
  form.append("file", file, file.name);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const offline = () => {
      setReachable(false);
      reject(creationError(new ApiError(0, "offline", "")));
    };
    xhr.open("POST", "/api/file-pages");
    xhr.responseType = "json";
    xhr.setRequestHeader("Idempotency-Key", idempotencyKey);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      const data = xhr.response as { page?: PageDetail; body?: FileBody; error?: string; message?: string; maxBytes?: number } | null;
      const status = xhr.status;
      if (GATEWAY_ERRORS.has(status) && !data?.error) return offline();
      setReachable(true);
      if (status >= 200 && status < 300 && data?.page && data.body) return resolve({ page: data.page, body: data.body });
      const fallbackCode = { 400: "validation", 403: "forbidden", 404: "not_found", 413: "file_too_large", 415: "unsupported_file_type", 422: "invalid_pdf" }[
        status
      ];
      reject(creationError(new ApiError(status, data?.error ?? fallbackCode ?? "error", data?.message ?? ""), data?.maxBytes));
    };
    xhr.onerror = offline;
    xhr.onabort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(form);
  });
}
