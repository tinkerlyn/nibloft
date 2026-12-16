import { useSyncExternalStore } from "react";

// Like tabs, this belongs to one account in this browser. Absence means visible.
const prefix = "nibloft-sidebar-branding:";
const temporary = new Map<string, boolean>();
const listeners = new Set<() => void>();

function visible(userId: string) {
  const local = temporary.get(userId);
  if (local !== undefined) return local;
  try {
    return localStorage.getItem(prefix + userId) !== "0";
  } catch {
    return true;
  }
}

export function setSidebarBranding(userId: string, show: boolean) {
  try {
    if (show) localStorage.removeItem(prefix + userId);
    else localStorage.setItem(prefix + userId, "0");
    temporary.delete(userId);
  } catch {
    // A blocked or full browser store still allows comparisons during this visit.
    temporary.set(userId, show);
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

export function useSidebarBranding(userId: string) {
  const read = () => visible(userId);
  return useSyncExternalStore(subscribe, read, read);
}
