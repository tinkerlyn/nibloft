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
  type StorageLimitReason,
} from "@nibloft/shared";

import { changingSession, sessionChanging, sessionStamp } from "./session-change";
import {
  accountAuthorization,
  authorizationNetwork,
  checkAuthorization,
  hasAuthorizationSession,
  invalidatePageAuthorization,
  invalidateWorkspaceAuthorization,
  lockGeneration,
  resourceGeneration,
  watchLosses,
} from "./offline-authorization";
import { offlineAccessMessage } from "./offline-access-message";
import { admitLiveResource, admitsPage, attachmentAccessId, attachmentInfoPath, mentions, offlineResponse, resourcesOf } from "./resource-authorization";
import {
  answeredAccount,
  expectPrincipalCheck,
  policyMessage,
  policyRequest,
  recheckStorage,
  refreshClientPolicy,
  retryDeadline,
  storageChanged,
  suspendWorkspacePluginPolicies,
} from "./client-policy";
import { forgetServerIdentity } from "./server-identity";
import { storageLimitReason } from "./storage-limit";
import { nameEdit } from "./live-stream";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryAt?: number,
    /** Which limit a `storage_limit` refusal reached, when the server says. */
    public reason?: StorageLimitReason,
    /** The server's whole answer: some refusals name what stands in the way (`several_entries`). */
    public data?: object,
  ) {
    super(message);
  }
}

type ErrorBody = { error?: string; message?: string; reason?: unknown; retryAfterSeconds?: number };
const cooldowns = new Map<string, ApiError>();
let cooldownSession: string | undefined;
let cooldownGeneration = 0;

export function clearApiCooldowns() {
  cooldownGeneration++;
  cooldowns.clear();
}

/** Shared error handling for JSON requests, streaming plugins and multipart uploads. */
export function beginApiOperation(path: string, method: string) {
  const stamp = sessionStamp();
  if (stamp !== cooldownSession) {
    cooldownSession = stamp;
    clearApiCooldowns();
  }
  const generation = cooldownGeneration;
  for (const [key, error] of cooldowns) if ((error.retryAt ?? 0) <= Date.now()) cooldowns.delete(key);
  const key = `${method} ${path}`;
  const blocked = cooldowns.get(key);
  if (blocked) throw blocked;
  const observe = policyRequest();
  // Public lookups deliberately disclose only their ordinary unavailable response.
  const privateOperation = !/^\/(?:public|forms)\//.test(path) && !/^\/auth\/(?!me\/)/.test(path);
  return (status: number, data: ErrorBody | null, retryAfter: string | null, fallbackCode = "error") => {
    const code = data?.error ?? fallbackCode;
    const reason = privateOperation && code === "storage_limit" ? storageLimitReason(data?.reason) : undefined;
    const localized = privateOperation ? policyMessage(code, reason) : undefined;
    // A busy server names a time too: what is read again by itself waits for it (busy-read.ts).
    const retryAt = status === 429 || (status === 503 && method === "GET") ? retryDeadline(retryAfter, data?.retryAfterSeconds) : undefined;
    const error = new ApiError(status, code, localized ?? data?.message ?? t("common.errorStatus", { status }), retryAt, reason, data ?? undefined);
    if (status === 429 && retryAt && retryAt > Date.now() && generation === cooldownGeneration && sessionStamp() === stamp) cooldowns.set(key, error);
    if (privateOperation) observe(code, status);
    return error;
  };
}

/** The server couldn't be reached (no network, or the server is down behind its proxy). */
export const isOfflineError = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 0;

// Whether the last request reached the server. Answers served from the offline copy don't count.
let reachable = true;
const listeners = new Set<() => void>();
function setReachable(value: boolean) {
  if (!value) forgetServerIdentity();
  authorizationNetwork(value && navigator.onLine);
  if (value === reachable) return;
  reachable = value;
  if (value) void refreshClientPolicy();
  else suspendWorkspacePluginPolicies();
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

/**
 * Wait for this before sending again what storage refused, when the person asks for it. It throws, with nothing sent, if
 * the policy of the space (or their own, without one) can't be read now or their access ended. `ofPage` only where the
 * page itself is checked next (recheckStorage).
 */
export async function checkStorageRetry(workspaceId?: string, ofPage = false) {
  const answer = await recheckStorage(workspaceId, ofPage);
  if (answer === "unreachable") throw new ApiError(0, "offline", t("offline.unavailable"));
  if (answer === "denied") throw new ApiError(403, "forbidden", t("error.forbidden"));
}

/** Status codes of a reverse proxy whose server is down: same as being offline. */
const GATEWAY_ERRORS = new Set([502, 503, 504]);

/** Requests that add, free or reassign stored files without an upload. A page moved within its team changes nothing. */
const changesStorage = (path: string, method?: string) =>
  method === "POST"
    ? /^\/(?:pages\/[^/?]+\/(?:move|duplicate|cover\/(?:import|photo))|databases\/[^/?]+\/rows\/[^/?]+\/duplicate)$/.test(path)
    : method === "DELETE" && /^\/(?:pages\/[^/?]+\/(?:permanent|attachments\/[^/?]+(?:\?used=1)?)|workspaces\/[^/?]+\/content)$/.test(path);

interface RequestOptions {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  syncIncarnation?: string;
  ifMatch?: string;
  signal?: AbortSignal;
  /** The caller puts the answer in what is on screen: this tab need not read again what the change tells of (`isOwnEdit`). */
  showsAnswer?: boolean;
}

export const instanceSettingsSaved = "nibloft:instance-settings-saved";

export async function api<T>(path: string, init: RequestOptions = {}): Promise<T> {
  return (await request<T>(path, init)).data as T;
}

/** `account`: the one the server says the answer is for (answeredAccount). */
export async function apiWithSource<T>(path: string, signal?: AbortSignal): Promise<{ data: T; fromOffline: boolean; account?: string | null }> {
  const { data, fromOffline, account } = await request<T>(path, { signal });
  return { data: data as T, fromOffline, account };
}

export function apiWithTag<T>(path: string, init: RequestOptions = {}) {
  return request<T>(path, init);
}

/**
 * A GET answered "not modified" (data: null) when the server's version is still `etag`, so that refreshing a large
 * answer that didn't change costs neither the download nor the parsing.
 */
export function apiIfChanged<T>(path: string, etag: string | null | undefined, signal?: AbortSignal) {
  return request<T>(path, { etag, signal });
}

let ahead: (() => boolean) | undefined;

/**
 * Marks the requests that `start` sends at once as read ahead (lib/prefetch.ts): for something the person only points
 * at. As long as `unseen` says that nobody opened it, a refusal or a failure is only thrown: it takes nothing off the
 * screen and says nothing about the network. Opening it asks again, or finds the request under way, and does all that.
 */
export function readAhead<T>(unseen: () => boolean, start: () => T): T {
  ahead = unseen;
  try {
    return start();
  } finally {
    ahead = undefined;
  }
}

type Answer<T> = { data: T | null; etag: string | null; fromOffline: boolean; account?: string | null };

async function request<T>(path: string, options: RequestOptions & { etag?: string | null; unseen?: () => boolean }): Promise<Answer<T>> {
  // Taken before anything is waited for: `ahead` is only set meanwhile.
  const { unseen = ahead } = options;
  const init = { ...options, unseen };
  checkAuthorization();
  const stamp = sessionStamp();
  // A page lost elsewhere on the screen leaves this request alone, unless it is for that page or its answer names it.
  const resources = resourcesOf(path);
  const generation = resourceGeneration(...resources);
  const locks = lockGeneration(...resources);
  const lostSince = watchLosses();
  const read = !init.method || init.method === "GET";
  const privateData =
    /^\/auth\/me\/teams(?:\?|$)/.test(path) || (path !== "/setup" && path !== "/health" && !/^\/(?:public|forms|auth|invitations)(?:[/?#]|$)/.test(path));
  const stillCurrent = (editing = false) => {
    checkAuthorization();
    if (editing && locks !== lockGeneration(...resources)) return false;
    return stamp === sessionStamp() && generation === resourceGeneration(...resources) && !sessionChanging() && !init.signal?.aborted;
  };
  const locked = () => new ApiError(403, "offline_access_locked", offlineAccessMessage());
  if (privateData && sessionChanging()) throw locked();
  if (privateData && init.method && init.method !== "GET" && hasAuthorizationSession() && ["locked", "unknown"].includes(accountAuthorization()))
    throw locked();
  const onError = beginApiOperation(path, init.method ?? "GET");
  const changesSession =
    (init.method === "POST" &&
      (["/auth/login", "/auth/login/2fa", "/auth/login/passkey", "/auth/logout", "/auth/logout-everywhere", "/setup"].includes(path) ||
        /^\/invitations\/[^/]+\/accept$/.test(path))) ||
    (path === "/auth/me" && (init.method === "DELETE" || (init.method === "PATCH" && !!(init.body as { newPassword?: string } | undefined)?.newPassword)));
  let res: Response;
  const headers: Record<string, string> = {};
  if (!init.method || init.method === "GET") headers["x-nibloft-app-read"] = "1";
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.syncIncarnation) headers["X-Nibloft-Sync-Incarnation"] = init.syncIncarnation;
  if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
  if (init.ifMatch) headers["If-Match"] = init.ifMatch;
  if (init.showsAnswer) headers["x-nibloft-edit"] = nameEdit();
  if (init.etag) headers["if-none-match"] = init.etag;
  // For the service worker, which doesn't keep it for offline use before it is opened.
  if (unseen) headers["x-nibloft-ahead"] = "1";
  try {
    const send = () =>
      fetch(`/api${path}`, {
        method: init.method ?? "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers,
        signal: init.signal,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    const sent = changesSession ? changingSession(send) : send();
    if (read && !unseen && admitsPage(path)) expectPrincipalCheck();
    res = await sent;
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    if (!unseen?.()) setReachable(false);
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  const gateway = GATEWAY_ERRORS.has(res.status);
  const data = res.headers.get("content-type")?.includes("application/json") ? await (gateway ? res.json().catch(() => null) : res.json()) : null;
  // The service worker marks the answers it takes from its offline copy.
  const fromOffline = res.headers.has("x-nibloft-offline");
  const account = answeredAccount(res.headers);
  if (unseen?.() && (fromOffline || (!res.ok && ![304, 401].includes(res.status)))) {
    throw [403, 404].includes(res.status) ? locked() : new ApiError(fromOffline ? 0 : res.status, "unavailable", t("offline.unavailable"));
  }
  // The server's own errors (a photo library or webhook that failed) carry a code; a proxy's don't.
  if (gateway && typeof data?.error !== "string") {
    setReachable(false);
    throw new ApiError(0, "offline", t("offline.unavailable"));
  }
  if (privateData && !stillCurrent()) throw locked();
  setReachable(!fromOffline);
  if (privateData && !stillCurrent()) throw locked();
  if (privateData && res.ok && fromOffline) {
    const permitted = offlineResponse(path, data);
    if (!permitted || !stillCurrent()) throw locked();
    return { data: permitted.data as T, fromOffline, etag: res.headers.get("etag") };
  }
  if (privateData && res.ok && read && hasAuthorizationSession()) {
    if (accountAuthorization() === "locked") throw locked();
    const readPage = async (id: string) => {
      const host = await request<{ page: PageDetail }>(`/pages/${encodeURIComponent(id)}?offline-access=1`, { signal: init.signal, unseen });
      return host.fromOffline ? undefined : host.data!.page;
    };
    const allowed = await admitLiveResource(path, data, stillCurrent, readPage, account, unseen);
    // Locked since it was asked for: what the answer says of editing is out of date, and nothing else is.
    if (!allowed && stillCurrent() && !stillCurrent(true)) return request<T>(path, init);
    if (!allowed || !stillCurrent()) throw locked();
    // An answer that names what was lost in the meantime is from before the loss: it is dropped, and asked for again.
    if (mentions(data, lostSince())) return request<T>(path, init);
  }
  if (res.status === 304 && init.etag) {
    if (privateData && hasAuthorizationSession() && ["locked", "unknown"].includes(accountAuthorization())) throw locked();
    return { data: null, etag: init.etag, fromOffline };
  }
  if (!res.ok) {
    if (!fromOffline && [403, 404].includes(res.status) && !policyMessage(data?.error ?? "")) {
      const refusedPageEdit = res.status === 404 && init.method === "PATCH" && /^\/pages\/[^/?#]+$/.test(path);
      const id = (read || refusedPageEdit) && /^\/(?:pages|databases|synced-blocks)\/([^/?#]+)(?:\?|$)/.exec(path)?.[1];
      if (id) invalidatePageAuthorization(id);
      const attachment = read && attachmentInfoPath.exec(path)?.[1];
      if (attachment) invalidatePageAuthorization(attachmentAccessId(attachment));
      const workspace = /^\/workspaces\/([^/?#]+)(?:\/pages)?(?:\?|$)/.exec(path)?.[1];
      if (workspace && read) invalidateWorkspaceAuthorization(workspace);
    }
    throw onError(res.status, data, res.headers.get("retry-after"));
  }
  if (path === "/admin/settings" && init.method === "PUT") window.dispatchEvent(new Event(instanceSettingsSaved));
  if (changesStorage(path, init.method)) void storageChanged();
  return { data: data as T, etag: res.headers.get("etag"), fromOffline, account };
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
  return new ApiError(error.status, error.code, message, error.retryAt, error.reason);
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

export function createRow(
  databaseId: string,
  { values = {}, pageType, ...body }: Partial<NewRowValues> & { title?: string; after?: string } = {},
  idempotencyKey?: string,
) {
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
    const onError = beginApiOperation("/file-pages", "POST");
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
      const data = xhr.response as { page?: PageDetail; body?: FileBody; error?: string; message?: string; reason?: unknown; maxBytes?: number } | null;
      const status = xhr.status;
      if (GATEWAY_ERRORS.has(status) && !data?.error) return offline();
      setReachable(true);
      if (status >= 200 && status < 300 && data?.page && data.body) {
        void storageChanged();
        return resolve({ page: data.page, body: data.body });
      }
      const fallbackCode = { 400: "validation", 403: "forbidden", 404: "not_found", 413: "file_too_large", 415: "unsupported_file_type", 422: "invalid_pdf" }[
        status
      ];
      reject(creationError(onError(status, data, xhr.getResponseHeader("retry-after"), fallbackCode), data?.maxBytes));
    };
    xhr.onerror = offline;
    xhr.onabort = () => {
      // The server may have finished it all the same.
      void storageChanged();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(form);
  });
}
