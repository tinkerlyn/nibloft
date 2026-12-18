import { useSyncExternalStore } from "react";
import { t, type CellValue, type DatabaseData, type DatabaseRow, type PageDetail } from "@nibloft/shared";
import { api, ApiError, isOfflineError, isOnline } from "./api";
import { randomId } from "./browser";

/**
 * Changes made while the server can't be reached: database cells and page settings (title, icon, width).
 * They are kept in this browser, shown at once, and sent in order when the connection comes back.
 * Each one overwrites the value on the server: the last change of a cell wins.
 * Page content doesn't go through here: it is a Yjs document, kept on the device and merged by the editor.
 */
export interface QueuedChange {
  path: string;
  method: "PATCH";
  body: Record<string, unknown>;
}

const QUEUE_KEY = "nibloft-offline-queue";
const USER_KEY = "nibloft-offline-user";
const OFFLINE_PAUSED_KEY = "nibloft-offline-paused";
const API_CACHE = "nibloft-api";
const SESSION_CACHE = "nibloft-session";
const PENDING_SIGN_OUT = "/.nibloft/sign-out-pending";

let activeOwner: string | null = null;

function storedOwner() {
  try {
    return localStorage.getItem(USER_KEY);
  } catch {
    return activeOwner;
  }
}

export function isOfflineDataPaused() {
  try {
    return localStorage.getItem(OFFLINE_PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function hasExpiredOfflineSession() {
  return isOfflineDataPaused() && !!storedOwner();
}

export function subscribeToOfflinePause(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === OFFLINE_PAUSED_KEY && event.newValue === "1") listener();
  };
  window.addEventListener(OFFLINE_PAUSED_KEY, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(OFFLINE_PAUSED_KEY, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Applies the existing session fence to separate, account-keyed surface journals. */
export function canUseOfflineOwner(userId: string) {
  return canUseQueue(userId);
}

export function subscribeToOfflineOwner(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === USER_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

function canUseQueue(owner: string | null): owner is string {
  return !!owner && owner === activeOwner && storedOwner() === owner && !isOfflineDataPaused();
}

function load(): QueuedChange[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]") as QueuedChange[];
  } catch {
    return [];
  }
}

let queue = load();
let failures: string[] = [];
let state = { pending: queue.length, failures };
const listeners = new Set<() => void>();

function changed() {
  try {
    if (queue.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    else localStorage.removeItem(QUEUE_KEY);
  } catch {
    // Storage full or blocked: the queue still lives until the page is closed.
  }
  state = { pending: queue.length, failures };
  listeners.forEach((l) => l());
}

/** Number of changes waiting for the server, and the errors of those it refused. */
export function useOfflineQueue() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function dismissFailures() {
  failures = [];
  changed();
}

function enqueue(change: QueuedChange) {
  // Several edits of the same row or page in a row make one request.
  const last = queue[queue.length - 1];
  if (last && last.path === change.path) {
    const values = last.body.values && change.body.values ? { values: { ...(last.body.values as object), ...(change.body.values as object) } } : {};
    queue[queue.length - 1] = { ...last, body: { ...last.body, ...change.body, ...values } };
  } else queue.push(change);
  changed();
}

/**
 * Sends a change, or keeps it for later when the server can't be reached.
 * Returns the server's answer, or null when the change was queued.
 */
export async function sendOrQueue<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
  const owner = activeOwner;
  // Earlier changes go first, so the order is kept.
  if (!isOnline() || queue.length) {
    if (!canUseQueue(owner)) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
    enqueue({ path, method: "PATCH", body });
    void flush();
    return null;
  }
  try {
    return await api<T>(path, { method: "PATCH", body });
  } catch (e) {
    if (!isOfflineError(e) || !canUseQueue(owner)) throw e;
    enqueue({ path, method: "PATCH", body });
    return null;
  }
}

let flushing: Promise<void> | null = null;
let onFlushed: () => void = () => {};

/** Called once queued changes have reached the server, to reload what they changed. */
export function setFlushedHandler(fn: () => void) {
  onFlushed = fn;
}

/** Sends the queued changes in order. Stops at the first one that can't reach the server. */
export function flush(): Promise<void> {
  if (flushing) return flushing;
  const owner = activeOwner;
  if (!queue.length || !navigator.onLine || !canUseQueue(owner)) return Promise.resolve();
  flushing = (async () => {
    // The cookie may have expired or changed in another tab while these edits were waiting.
    const session = await api<{ user: { id: string } }>("/auth/me").catch(async (e: unknown) => {
      if (e instanceof ApiError && e.status === 401 && canUseQueue(owner)) await clearOfflineData({ keepEdits: true });
      return null;
    });
    if (session?.user.id !== owner || !isOnline()) return;
    let sent = 0;
    while (queue.length && canUseQueue(owner)) {
      const change = queue[0];
      try {
        await api(change.path, { method: change.method, body: change.body });
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || isOfflineError(e))) break;
        // Refused (deleted row, access taken away…): dropped, and the user is told.
        failures = [...failures, e instanceof ApiError ? e.message : String(e)];
      }
      if (!canUseQueue(owner) || queue[0] !== change) break;
      queue = queue.slice(1);
      sent++;
      changed();
    }
    if (sent) onFlushed();
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** Tries again when the device comes back online, and every few seconds while changes are waiting. */
export function startOfflineSync() {
  window.addEventListener("online", () => void flush());
  window.setInterval(() => {
    if (queue.length) void flush();
    // Tells whether the server is back, even when nothing on screen asks it.
    else if (!isOnline() && navigator.onLine) void api("/health").catch(() => {});
  }, 10_000);
  void flush();
}

const ROW_PATH = /^\/databases\/([^/]+)\/rows\/([^/]+)$/;
const PAGE_PATH = /^\/pages\/([^/]+)$/;

/** Queued values of a row, by property. */
function queuedValues(databaseId: string, rowId: string): Record<string, CellValue> | null {
  let out: Record<string, CellValue> | null = null;
  for (const c of queue) {
    const m = ROW_PATH.exec(c.path);
    if (m && m[1] === databaseId && m[2] === rowId) out = { ...(out ?? {}), ...(c.body.values as Record<string, CellValue>) };
  }
  return out;
}

/** A row with the changes still waiting for the server. */
export function withQueuedRow(databaseId: string, row: DatabaseRow, titleProp?: string): DatabaseRow {
  const values = queuedValues(databaseId, row.id);
  if (!values) return row;
  const title = titleProp && titleProp in values ? String(values[titleProp] ?? "") : row.title;
  return { ...row, title, values: { ...row.values, ...values } };
}

/** A database with the cell changes still waiting for the server. */
export function withQueuedChanges(data: DatabaseData): DatabaseData {
  if (!queue.length) return data;
  const titleProp = data.properties.find((p) => p.type === "title")?.id;
  return { ...data, rows: data.rows.map((r) => withQueuedRow(data.id, r, titleProp)) };
}

/** Page lists (sidebar) with the titles and icons changed offline. */
export function withQueuedPages<T extends { id: string; title: string; icon: string | null }>(pages: T[]): T[] {
  if (!queue.some((c) => PAGE_PATH.test(c.path))) return pages;
  return pages.map((p) => {
    let out = p;
    for (const c of queue) {
      const m = PAGE_PATH.exec(c.path);
      if (m && m[1] === p.id) out = { ...out, ...("title" in c.body ? { title: c.body.title } : {}), ...("icon" in c.body ? { icon: c.body.icon } : {}) };
    }
    return out;
  });
}

/** A page with the settings changes still waiting for the server. */
export function withQueuedPage(page: PageDetail): PageDetail {
  let out = page;
  for (const c of queue) {
    const m = PAGE_PATH.exec(c.path);
    if (m && m[1] === page.id) out = { ...out, ...(c.body as Partial<PageDetail>) };
  }
  return out;
}

function clearQueue() {
  queue = [];
  failures = [];
  changed();
  try {
    localStorage.removeItem(USER_KEY);
  } catch {
    // Nothing saved.
  }
}

/** Clears saved API answers and locks any retained editor documents and outbox to their owner. */
export async function clearOfflineData({ keepEdits = false, pendingSignOut = false } = {}) {
  const keepOwnedEdits = keepEdits && !!storedOwner();
  activeOwner = null;
  try {
    localStorage.setItem(OFFLINE_PAUSED_KEY, "1");
  } catch {
    // The current tab still stops replaying the queue.
  }
  window.dispatchEvent(new Event(OFFLINE_PAUSED_KEY));
  if (!keepOwnedEdits) clearQueue();

  await Promise.allSettled([
    endWorkerSession(),
    clearApiData(pendingSignOut),
    keepOwnedEdits ? undefined : clearPageData(),
    keepOwnedEdits ? undefined : clearSurfaceCaches(),
  ]);
}

async function endWorkerSession() {
  const sw = navigator.serviceWorker;
  const worker = sw?.controller ?? (await sw?.getRegistration())?.active;
  worker?.postMessage({ type: "nibloft:session-ended" });
}

async function clearApiData(pendingSignOut: boolean) {
  if (typeof caches === "undefined") return;
  try {
    if (pendingSignOut) await (await caches.open(SESSION_CACHE)).put(PENDING_SIGN_OUT, new Response());
  } finally {
    await caches.delete(API_CACHE);
  }
}

export async function finishOfflineSignOut() {
  if (typeof caches !== "undefined") await caches.delete(SESSION_CACHE);
}

async function clearPageData() {
  if (typeof indexedDB === "undefined") return;
  const dbs = (await indexedDB.databases?.()) ?? [];
  await Promise.all(dbs.filter((d) => d.name?.startsWith(PAGE_DB_PREFIX)).map((d) => deleteDb(d.name!)));
}

export const PAGE_DB_PREFIX = "nibloft-page-";

/**
 * Removes what Notebook and Whiteboard pages cached from the server (their manifests and items: other people's
 * content included) for every account but `keep`. The journal of each account's own gestures stays, keyed by that
 * account, so that its unsent work syncs when the same account signs in again; nothing of it is shown to anyone else.
 * The layout is the one of surface/sync/storage.ts, read here without loading the sync engine into the main bundle.
 */
async function clearSurfaceCaches(keep?: string) {
  if (typeof indexedDB === "undefined") return;
  const dbs = (await indexedDB.databases?.()) ?? [{ name: SURFACE_DB }];
  if (!dbs.some((d) => d.name === SURFACE_DB)) return;
  const db = await new Promise<IDBDatabase | null>((resolve) => {
    const req = indexedDB.open(SURFACE_DB);
    // Never create the database here: an unexpected version is left alone.
    req.onupgradeneeded = () => req.transaction?.abort();
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => resolve(null);
  });
  if (!db) return;
  try {
    if (!db.objectStoreNames.contains("surface")) return;
    const tx = db.transaction("surface", "readwrite");
    const store = tx.objectStore("surface");
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return;
      const [scope, kind] = at.key as [string, string];
      let account: unknown;
      try {
        account = (JSON.parse(scope) as unknown[])[1];
      } catch {
        account = undefined;
      }
      if (account !== keep) {
        if (kind === "read") at.delete();
        else if (kind === "meta") {
          const { manifest: _manifest, etag: _etag, ...meta } = at.value as Record<string, unknown>;
          // A new version makes an open store read the page again.
          at.update({ ...meta, version: randomId() });
        }
      }
      at.continue();
    };
    await new Promise<void>((resolve) => {
      tx.oncomplete = tx.onabort = tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}

const SURFACE_DB = "nibloft-surface-sync";

const deleteDb = (name: string) =>
  new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = req.onerror = () => resolve();
  });

/** Clears the data of another account before this one uses the offline copy. */
export async function claimOfflineData(userId: string, isCurrentSession = () => true) {
  if (storedOwner() !== userId) {
    clearQueue();
    await Promise.allSettled([clearPageData(), clearSurfaceCaches(userId)]);
  } else if (activeOwner !== userId) {
    queue = load();
    failures = [];
    changed();
  }
  if (!isCurrentSession()) return;
  activeOwner = userId;
  try {
    localStorage.setItem(USER_KEY, userId);
    localStorage.removeItem(OFFLINE_PAUSED_KEY);
  } catch {
    // Checked again next time.
  }
}
