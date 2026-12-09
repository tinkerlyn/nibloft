import { t, type PublicUser } from "@nibloft/shared";
import { api, ApiError, apiWithSource } from "./api";
import { claimOfflineData, clearOfflineData, finishOfflineSignOut, isOfflineDataPaused } from "./offline";
import { disablePush } from "./reminders";

const PENDING_KEY = "nibloft-sign-out-pending";
const PENDING_EVENT = "nibloft-sign-out";
let pendingInMemory = false;
let storageUnavailable = false;
let signingOut: Promise<void> | null = null;
let sessionVersion = 0;

export function discardSessionRead() {
  sessionVersion++;
}

export function hasPendingSignOut() {
  if (storageUnavailable) return pendingInMemory;
  try {
    return localStorage.getItem(PENDING_KEY) === "1";
  } catch {
    return pendingInMemory;
  }
}

function setPendingSignOut(pending: boolean) {
  pendingInMemory = pending;
  try {
    if (pending) localStorage.setItem(PENDING_KEY, "1");
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // Retry while this tab stays open.
    storageUnavailable = true;
  }
  window.dispatchEvent(new Event(PENDING_EVENT));
}

export function subscribeToSignOut(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === PENDING_KEY) listener();
  };
  window.addEventListener(PENDING_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PENDING_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function retrySignOut() {
  if (!hasPendingSignOut()) return Promise.resolve();
  if (signingOut) return signingOut;
  const finish = async () => {
    if (!hasPendingSignOut()) return;
    // Repeat the cleanup if the app closed before a previous attempt could finish.
    await clearOfflineData({ pendingSignOut: true });
    if (!navigator.onLine) return;
    // The session cookie is HTTP-only. The server clears it and revokes the session.
    await disablePush().catch(() => {});
    await api("/auth/logout", { method: "POST" });
    await finishOfflineSignOut();
    setPendingSignOut(false);
  };
  // Tabs share the cookie. A delayed retry must finish before any tab offers sign-in again.
  const request = navigator.locks ? navigator.locks.request(PENDING_KEY, finish) : finish();
  signingOut = Promise.resolve(request)
    .catch(() => {})
    .finally(() => {
      signingOut = null;
    });
  return signingOut;
}

export async function readSession(): Promise<PublicUser | null> {
  if (hasPendingSignOut()) {
    await retrySignOut();
    return null;
  }
  const version = sessionVersion;
  let session;
  try {
    session = await apiWithSource<{ user: PublicUser }>("/auth/me");
  } catch (e) {
    if (version !== sessionVersion || hasPendingSignOut()) return null;
    if (!(e instanceof ApiError && e.status === 401)) throw e;
    await clearOfflineData({ keepEdits: true });
    return null;
  }
  const isCurrentSession = () => version === sessionVersion && !hasPendingSignOut();
  // Only a live session check can unlock the retained editor data.
  if (!isCurrentSession() || (isOfflineDataPaused() && session.fromOffline)) return null;
  const { user } = session.data;
  await claimOfflineData(user.id, isCurrentSession);
  return isCurrentSession() ? user : null;
}

export async function signOut(confirmSignOut: (message: string) => boolean = (message) => window.confirm(message)): Promise<boolean> {
  if (hasPendingSignOut() || !confirmSignOut(t("surfaceSync.confirmSignOut"))) return false;
  discardSessionRead();
  setPendingSignOut(true);
  await retrySignOut();
  return true;
}
