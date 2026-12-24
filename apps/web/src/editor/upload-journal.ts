import type { StorageLimitReason } from "@nibloft/shared";
import { randomId } from "../lib/browser";

export interface HeldUpload {
  id: string;
  revision: string;
  scope: string;
  order: number;
  destination: string;
  blob: Blob;
  name: string;
  lastModified: number;
  kind?: "card-image";
  /** Persisted before sending bytes, and replayed after a lost preparation or commit response. */
  fileCellUpload?: { id: string; prepared: boolean };
  reason: "storage_limit" | "access" | "uncertain";
  /** With `storage_limit`, which limit was reached. Files kept by earlier versions have none. */
  limitReason?: StorageLimitReason;
  retryAt?: number;
  sendingUntil?: number;
}

export interface UploadJournal {
  has(scope: string): Promise<boolean>;
  read(destination: string): Promise<HeldUpload[]>;
  add(entry: HeldUpload, durable: boolean): Promise<void>;
  change(entry: HeldUpload, next: HeldUpload | undefined, current: () => boolean): Promise<boolean>;
  temporary(id: string): boolean;
}

const STORE = "uploads";
let opening: Promise<IDBDatabase> | undefined;

function openJournal() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("nibloft-upload-recovery", 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: "id" });
      store.createIndex("scope", "scope");
      store.createIndex("destination", "destination");
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Upload recovery storage is blocked"));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) return db.close();
      db.onversionchange = db.onclose = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

// Like the Surface journal, wait for the transaction to commit before treating a write as durable.
async function transact<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode, { durability: "strict" });
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error("Upload recovery transaction aborted"));
    try {
      work(tx.objectStore(STORE), (value) => {
        result = value;
      });
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

const volatile = new Map<string, HeldUpload>();
const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = true;
};

export const uploadJournal: UploadJournal = {
  async has(scope) {
    if ([...volatile.values()].some((entry) => entry.scope === scope)) return true;
    return transact("readonly", (store, result) => {
      const request = store.index("scope").count(scope);
      request.onsuccess = () => result(request.result > 0);
    });
  },

  async read(destination) {
    const memory = [...volatile.values()].filter((entry) => entry.destination === destination);
    try {
      const saved = await transact<HeldUpload[]>("readonly", (store, result) => {
        const request = store.index("destination").getAll(destination);
        request.onsuccess = () => result(request.result as HeldUpload[]);
      });
      return [...saved, ...memory];
    } catch (error) {
      if (memory.length) return memory;
      throw error;
    }
  },

  async add(entry, durable) {
    if (durable) {
      try {
        await transact<void>("readwrite", (store) => {
          store.add(entry);
        });
        return;
      } catch {
        // Keep the bytes in this tab and surface the loss of durability in the editor.
      }
    }
    volatile.set(entry.id, entry);
    window.addEventListener("beforeunload", warnBeforeLeaving);
  },

  async change(entry, next, current) {
    if (volatile.has(entry.id)) {
      if (!current() || volatile.get(entry.id)?.revision !== entry.revision) return false;
      if (next) volatile.set(entry.id, next);
      else {
        volatile.delete(entry.id);
        if (!volatile.size) window.removeEventListener("beforeunload", warnBeforeLeaving);
      }
      return true;
    }
    return transact("readwrite", (store, result) => {
      const request = store.get(entry.id);
      request.onsuccess = () => {
        const saved = request.result as HeldUpload | undefined;
        if (!current() || saved?.revision !== entry.revision) return result(false);
        if (next) store.put(next);
        else store.delete(entry.id);
        result(true);
      };
    });
  },

  temporary: (id) => volatile.has(id),
};

const JOURNAL_CHANGED = "nibloft-upload-recovery-change";

export function signalUploadJournal(source: symbol) {
  window.dispatchEvent(new CustomEvent(JOURNAL_CHANGED, { detail: source }));
  try {
    localStorage.setItem(JOURNAL_CHANGED, randomId());
  } catch {
    // Every action still checks the committed record before using it.
  }
}

export function subscribeToUploadJournal(changed: (source?: symbol) => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === JOURNAL_CHANGED || event.key === null) changed();
  }
  const onLocal = (event: Event) => changed((event as CustomEvent<symbol>).detail);
  window.addEventListener("storage", onStorage);
  window.addEventListener(JOURNAL_CHANGED, onLocal);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(JOURNAL_CHANGED, onLocal);
  };
}
