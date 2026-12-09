import { useSyncExternalStore } from "react";
import { subscribeToOfflineOwner, subscribeToOfflinePause } from "../../lib/offline";
import { subscribeToSessionChange } from "../../lib/session-change";
import { subscribeToSignOut } from "../../lib/session-actions";
import { surfaceLiveEvent, type SurfaceLiveEvent } from "../../lib/live";
import { pendingSurfacePages, subscribeToOutbox } from "./journal-db";

const EMPTY: readonly string[] = [];
const RETRY_POLL = 30_000;
const listeners = new Set<() => void>();
let status: { accountId?: string; pages: readonly string[] } = { pages: EMPTY };

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function usePendingSurfacePages(accountId: string | undefined) {
  return useSyncExternalStore(subscribe, () => (status.accountId === accountId ? status.pages : EMPTY));
}

function show(accountId: string, pages: readonly string[]) {
  if (status.accountId === accountId && status.pages.length === pages.length && status.pages.every((page, i) => page === pages[i])) return;
  status = { accountId, pages };
  for (const listener of listeners) listener();
}

async function drainSurfacePages(pages: readonly string[], available: () => boolean, send: (pageId: string) => Promise<number | undefined>) {
  for (const id of pages) {
    if (!available()) return;
    // A server-directed pause can apply across pages for this account.
    const retryAt = await send(id);
    if (retryAt && retryAt > Date.now()) return retryAt;
  }
}

export function startSurfaceOutbox(accountId: string, active: () => boolean, sessionLost: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout>;
  let running = false;
  let dirty = false;
  let retryAt = 0;
  const pageRetry = new Map<string, number>();
  let pages: readonly string[] = EMPTY;
  const current = () => !signal.aborted && active();
  const ready = () => current() && navigator.onLine;
  const update = () => {
    if (!current()) return;
    if (running) {
      dirty = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void scan(), 50);
  };
  const lost = () => {
    stop();
    sessionLost();
  };
  const scan = async () => {
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      if (!current()) return;
      pages = await pendingSurfacePages(location.origin, accountId);
      if (!current()) return;
      show(accountId, pages);
      for (const id of pageRetry.keys()) if (!pages.includes(id)) pageRetry.delete(id);
      if (!pages.length || !ready() || retryAt > Date.now()) return;
      const drain = async () => {
        if (!ready()) return;
        const { sendPendingSurface } = await import("./background-sender");
        retryAt =
          (await drainSurfacePages(pages, ready, async (pageId) => {
            if ((pageRetry.get(pageId) ?? 0) > Date.now()) return;
            const result = await sendPendingSurface(accountId, pageId, signal, lost);
            if (result?.retryAt && result.retryAt > Date.now()) pageRetry.set(pageId, result.retryAt);
            else pageRetry.delete(pageId);
            if (result?.rateLimited) return result.retryAt;
          })) ?? 0;
      };
      if (navigator.locks) {
        await navigator.locks.request(`nibloft-surface-outbox:${accountId}`, { ifAvailable: true }, (lock) => (lock ? drain() : undefined));
      } else {
        await drain();
      }
      if (!current()) return;
      pages = await pendingSurfacePages(location.origin, accountId);
      if (current()) show(accountId, pages);
    } catch {
      // A blocked or unavailable IndexedDB can be retried on network recovery or a later app event.
    } finally {
      running = false;
      if (current()) {
        clearTimeout(timer);
        if (dirty) {
          dirty = false;
          update();
        } else if (pages.length) {
          const now = Date.now();
          const deadlines = [retryAt, ...pageRetry.values()].filter((deadline) => deadline > now);
          timer = setTimeout(() => void scan(), Math.min(RETRY_POLL, ...deadlines.map((deadline) => deadline - now)));
        }
      }
    }
  };
  const checkSession = () => {
    if (!current()) stop();
    else update();
  };
  const live = (event: Event) => {
    const hint = (event as CustomEvent<SurfaceLiveEvent>).detail;
    if (pages.length && (hint.type === "connected" || hint.type === "page" || hint.type === "access" || hint.type === "pages")) update();
  };
  const unsubscribe = [
    subscribeToOutbox(update),
    subscribeToSignOut(checkSession),
    subscribeToOfflinePause(checkSession),
    subscribeToOfflineOwner(checkSession),
    subscribeToSessionChange(checkSession),
  ];
  function stop() {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    unsubscribe.forEach((remove) => remove());
    window.removeEventListener("online", update);
    window.removeEventListener(surfaceLiveEvent, live);
    if (status.accountId === accountId) show(accountId, EMPTY);
  }
  window.addEventListener("online", update);
  window.addEventListener(surfaceLiveEvent, live);
  update();
  return stop;
}
