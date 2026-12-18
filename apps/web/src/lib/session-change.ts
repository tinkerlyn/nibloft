import { randomId } from "./browser";

const KEY = "nibloft-session-change";
let local = "";

export function sessionStamp() {
  try {
    return localStorage.getItem(KEY) ?? local;
  } catch {
    return local;
  }
}

export function sessionChanging() {
  return Number(sessionStamp().split(":")[1]) > Date.now();
}

export function subscribeToSessionChange(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", storage);
  window.addEventListener(KEY, listener);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(KEY, listener);
  };
}

function signalChange(stamp: string) {
  local = stamp;
  try {
    localStorage.setItem(KEY, stamp);
  } catch {
    // The local tab still invalidates its verification.
  }
  window.dispatchEvent(new Event(KEY));
}

/** Keep an app-initiated cookie change outside authenticated Surface requests. */
export function changingSession<T>(work: () => Promise<T>) {
  const change = async () => {
    const stamp = randomId();
    signalChange(`${stamp}:${Date.now() + 120_000}`);
    try {
      return await work();
    } finally {
      signalChange(randomId());
    }
  };
  return navigator.locks ? navigator.locks.request(KEY, change) : change();
}

export async function stableSession(work: () => Promise<void>, signal: AbortSignal) {
  return navigator.locks ? navigator.locks.request(KEY, { mode: "shared", signal }, work) : work();
}
