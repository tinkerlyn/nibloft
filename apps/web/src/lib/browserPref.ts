import { useSyncExternalStore } from "react";

/**
 * A preference that belongs to one account in this browser (not to the server): one localStorage entry per account,
 * `prefix + userId`. Absence means the default. It tolerates blocked or full storage (the value then lives in memory
 * for this visit), tells the other components at once and the other tabs through the `storage` event.
 */
export function browserPref(prefix: string) {
  // A value set while storage was unavailable; null is a cleared value.
  const temporary = new Map<string, string | null>();
  const listeners = new Set<() => void>();

  function get(userId: string): string | null {
    if (temporary.has(userId)) return temporary.get(userId) ?? null;
    try {
      return localStorage.getItem(prefix + userId);
    } catch {
      return null;
    }
  }

  function set(userId: string, value: string | null) {
    try {
      if (value === null) localStorage.removeItem(prefix + userId);
      else localStorage.setItem(prefix + userId, value);
      temporary.delete(userId);
    } catch {
      temporary.set(userId, value);
    }
    listeners.forEach((notify) => notify());
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(prefix)) notify();
    };
    window.addEventListener("storage", changed);
    return () => {
      listeners.delete(notify);
      window.removeEventListener("storage", changed);
    };
  }

  /** The raw stored text (a string compares by value, which `useSyncExternalStore` needs). */
  function use(userId: string) {
    const read = () => get(userId);
    return useSyncExternalStore(subscribe, read, read);
  }

  return { get, set, use, subscribe };
}
