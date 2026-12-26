import { subscribeAuthorization, subscribeAuthorizationFence } from "../../lib/offline-authorization";
import { mayUseDraft } from "../../lib/draft-access";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { subscribeToOfflineOwner, subscribeToOfflinePause } from "../../lib/offline";
import { subscribeToSignOut } from "../../lib/session-actions";
import { subscribeToSessionChange } from "../../lib/session-change";
import { surfaceLiveEvent, surfaceStreamConnected, type SurfaceLiveEvent } from "../../lib/live";
import { keys } from "../../lib/queries";
import { SyncedSurfaceStore } from "./engine";
import { memoryStorage } from "./storage";
import { httpSurfaceTransport } from "./transport";
import { accountActive, browserSyncOptions, FENCE, surfaceKey, surfacePeerKey } from "./browser-sync";
import { keepSurfaceOpen } from "./page-presence";
import { inkRecoveryScope } from "../../team-draft-recovery/ink-scope";

export function useSurfaceStore(
  pageId: string,
  { type, accountId, publicToken, readOnly, workspaceId }: {
    type: "notebook" | "whiteboard"; accountId?: string; publicToken?: string; readOnly?: boolean; workspaceId?: string;
  },
): SyncedSurfaceStore | null {
  const qc = useQueryClient();
  const identity = JSON.stringify([pageId, type, accountId, publicToken, readOnly, workspaceId]);
  const [current, setCurrent] = useState<{ identity: string; store: SyncedSurfaceStore }>();

  useEffect(() => {
    if (!accountId && publicToken === undefined) return;
    const key = surfaceKey(accountId, pageId);
    const browser = accountId && !readOnly ? browserSyncOptions(accountId, pageId) : undefined;
    const scopeLifetime = new AbortController();
    const inkRecovery = browser && accountId && workspaceId ? inkRecoveryScope(accountId, pageId, workspaceId, scopeLifetime.signal) : undefined;
    inkRecovery?.prepare();
    const channel = browser?.channel;
    const closePage = accountId ? keepSurfaceOpen(key) : undefined;
    const peerKey = surfacePeerKey(key);
    const store = new SyncedSurfaceStore({
      pageId,
      type,
      transport: httpSurfaceTransport(pageId, publicToken),
      inkRecovery,
      ...(browser ?? { accountId, active: () => !accountId || accountActive(accountId) && mayUseDraft(pageId, false), storage: memoryStorage() }),
      onReachLost: () => {
        if (accountId) void qc.invalidateQueries({ queryKey: keys.page(pageId) });
        else if (publicToken) void qc.invalidateQueries({ queryKey: ["public", publicToken] });
      },
      onSessionLost: () => void qc.invalidateQueries({ queryKey: ["me"] }),
    });
    let poll: number | undefined;
    const foreground = () => {
      window.clearTimeout(poll);
      if (document.visibilityState !== "visible") return;
      poll = window.setTimeout(
        () => {
          void store.refresh();
          inkRecovery?.prepare();
          foreground();
        },
        accountId && surfaceStreamConnected() ? 30_000 : 5_000,
      );
    };
    const visible = () => {
      foreground();
      if (document.visibilityState === "visible") {
        store.sessionChanged();
        inkRecovery?.recheck();
      }
    };
    const online = () => {
      store.setNetwork(true);
      inkRecovery?.recheck();
    };
    const offline = () => store.setNetwork(false);
    const onLive = (event: Event) => {
      const hint = (event as CustomEvent<SurfaceLiveEvent>).detail;
      if (hint.type === "surface") {
        if (hint.pageId === pageId) store.hint(hint.seq);
      } else if (hint.type === "connected" || hint.type === "disconnected") {
        foreground();
        if (hint.type === "connected") void store.refresh();
      } else if (hint.type !== "page" || hint.pageId === pageId) void store.refresh();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === peerKey) store.peerChanged();
      if (event.key === FENCE) store.setNetwork(navigator.onLine);
    };
    const checkSession = () => {
      if (accountId && !accountActive(accountId)) store.suspend();
      else if (accountId) store.sessionChanged();
    };
    if (channel) channel.onmessage = store.peerChanged;
    const unsubscribe = [
      ...(inkRecovery ? [subscribeAuthorization(inkRecovery.prepare)] : []),
      // A lock ends editing, and a store opened to read goes on: it may already have replaced the one that was edited.
      subscribeAuthorizationFence((lockedId) => { if (accountId && !(lockedId && readOnly)) store.suspend(); }, pageId),
      subscribeToSignOut(checkSession),
      subscribeToOfflinePause(checkSession),
      subscribeToOfflineOwner(checkSession),
      subscribeToSessionChange(checkSession),
    ];
    if (accountId) window.addEventListener(surfaceLiveEvent, onLive);
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visible);
    if (!navigator.onLine) offline();
    void store.start();
    foreground();
    setCurrent({ identity, store });
    return () => {
      scopeLifetime.abort();
      store.stop();
      closePage?.();
      channel?.close();
      for (const off of unsubscribe) off();
      window.clearTimeout(poll);
      window.removeEventListener(surfaceLiveEvent, onLive);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [pageId, type, accountId, publicToken, identity, qc, readOnly, workspaceId]);

  return current?.identity === identity && (!accountId || accountActive(accountId)) ? current.store : null;
}
