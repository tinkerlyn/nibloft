import { randomId } from "../../lib/browser";

const STORE = "surface";
const DB = "nibloft-surface-sync";

let database: Promise<IDBDatabase> | undefined;
function openDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Surface storage is blocked"));
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        database = undefined;
      };
      resolve(request.result);
    };
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

export function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function journalTransaction<T>(work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openDatabase();
  const tx = db.transaction(STORE, "readwrite", { durability: "strict" });
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Surface transaction aborted"));
  });
  void done.catch(() => {});
  try {
    const result = await work(tx.objectStore(STORE));
    await done;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // The transaction may have aborted itself, for example on quota exhaustion.
    }
    await done.catch(() => {});
    throw error;
  }
}

const PENDING = "pending";
const OUTBOX_EVENT = "nibloft-surface-outbox";

export function pendingPageKey(pageKey: string) {
  try {
    const [origin, accountId, pageId]: unknown[] = JSON.parse(pageKey);
    if (typeof origin === "string" && typeof accountId === "string" && typeof pageId === "string") {
      return [PENDING, origin, accountId, pageId];
    }
  } catch {
    // Only signed-in page identities participate in the persistent outbox.
  }
}

export function signalOutbox() {
  window.dispatchEvent(new Event(OUTBOX_EVENT));
  try {
    localStorage.setItem(OUTBOX_EVENT, randomId());
  } catch {
    // The local tab still sees the change.
  }
}

export function subscribeToOutbox(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === OUTBOX_EVENT) listener();
  };
  window.addEventListener("storage", storage);
  window.addEventListener(OUTBOX_EVENT, listener);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(OUTBOX_EVENT, listener);
  };
}

/** Backfill old journals once per account. This opens keys only and skips the body cache entirely. */
function indexLegacyPages(store: IDBObjectStore, origin: string, accountId: string) {
  const prefix = JSON.stringify([origin, accountId]).slice(0, -1) + ",";
  const range = IDBKeyRange.bound([prefix], [prefix + "\uffff"]);
  return new Promise<void>((resolve, reject) => {
    const scan = store.openKeyCursor(range);
    scan.onerror = () => reject(scan.error);
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return resolve();
      const [pageKey, kind] = cursor.key as [string, string];
      const key = pendingPageKey(pageKey);
      if (kind !== "gesture" || !key) return cursor.continue();
      const gesture = store.get(cursor.key);
      gesture.onerror = () => reject(gesture.error);
      gesture.onsuccess = () => {
        const phase = gesture.result?.[1]?.phase;
        if (phase === "queued" || phase === "sent") {
          store.put(true, key);
          cursor.continue([pageKey, "gesture", []]);
        } else cursor.continue();
      };
    };
  });
}

export async function pendingSurfacePages(origin: string, accountId: string): Promise<string[]> {
  if (typeof indexedDB === "undefined") return [];
  return journalTransaction(async (store) => {
    const migration = ["surface-pending-index", origin, accountId];
    if (!(await requestResult(store.get(migration)))) {
      await indexLegacyPages(store, origin, accountId);
      store.put(true, migration);
    }
    const prefix = [PENDING, origin, accountId];
    const keys = await requestResult(store.getAllKeys(IDBKeyRange.bound(prefix, [...prefix, []])));
    return keys.map((key) => (key as string[])[3]);
  });
}
