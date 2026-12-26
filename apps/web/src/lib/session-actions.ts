import { type PublicUser } from "@nibloft/shared";
import { api, ApiError, apiWithSource } from "./api";
import { claimOfflineData, clearOfflineData, finishOfflineSignOut, flush, isOfflineDataPaused, PENDING_SIGN_OUT_KEY } from "./offline";
import { disablePush } from "./reminders";
import { endPolicySession, startPolicySession, waitForAccountPolicy } from "./client-policy";
import { signOutAccessMessage } from "./offline-access-message";
import { sessionChanging, sessionStamp } from "./session-change";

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
    return localStorage.getItem(PENDING_SIGN_OUT_KEY) === "1";
  } catch {
    return pendingInMemory;
  }
}

function setPendingSignOut(pending: boolean) {
  pendingInMemory = pending;
  try {
    if (pending) localStorage.setItem(PENDING_SIGN_OUT_KEY, "1");
    else localStorage.removeItem(PENDING_SIGN_OUT_KEY);
  } catch {
    // Retry while this tab stays open.
    storageUnavailable = true;
  }
  window.dispatchEvent(new Event(PENDING_EVENT));
}

export function subscribeToSignOut(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === PENDING_SIGN_OUT_KEY) listener();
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
  const request = navigator.locks ? navigator.locks.request(PENDING_SIGN_OUT_KEY, finish) : finish();
  signingOut = Promise.resolve(request)
    .catch(() => {})
    .finally(() => {
      signingOut = null;
    });
  return signingOut;
}

/** Who is signed in. `prepare` gets ready what the app needs to be drawn for them, while the rest is checked. */
export async function readSession(prepare?: (user: PublicUser) => Promise<unknown>): Promise<PublicUser | null> {
  if (hasPendingSignOut()) {
    await retrySignOut();
    return null;
  }
  const version = sessionVersion;
  const stamp = sessionStamp();
  const isCurrentSession = () => version === sessionVersion && stamp === sessionStamp() && !sessionChanging() && !hasPendingSignOut();
  let session;
  try {
    session = await apiWithSource<{ user: PublicUser }>("/auth/me");
  } catch (e) {
    if (!isCurrentSession()) return null;
    if (!(e instanceof ApiError && e.status === 401)) throw e;
    endPolicySession(true);
    await clearOfflineData({ keepEdits: true });
    return null;
  }
  // Only a live session check can unlock the retained editor data.
  if (!isCurrentSession() || (isOfflineDataPaused() && session.fromOffline)) return null;
  const { user } = session.data;
  const prepared = prepare?.(user);
  const claim = await claimOfflineData(user.id, isCurrentSession, session.fromOffline);
  if (!claim || !isCurrentSession()) return null;
  startPolicySession(user.id, user.role === "guest", session.fromOffline);
  if (!session.fromOffline) {
    await waitForAccountPolicy();
    if (!isCurrentSession() || isOfflineDataPaused()) return null;
  }
  if (prepared) {
    await prepared;
    if (!isCurrentSession() || isOfflineDataPaused()) return null;
  }
  if (claim === "activated" && !session.fromOffline) void flush(true);
  return user;
}

export async function signOut(confirmSignOut: (message: string) => boolean = (message) => window.confirm(message)): Promise<boolean> {
  if (hasPendingSignOut() || !confirmSignOut(signOutAccessMessage())) return false;
  discardSessionRead();
  endPolicySession();
  setPendingSignOut(true);
  await retrySignOut();
  return true;
}
