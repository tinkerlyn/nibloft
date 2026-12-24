import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { currentLocale, setDateOrder, type PublicUser } from "@nibloft/shared";
import { api, instanceSettingsSaved } from "./api";
import { setLocale } from "./i18n";
import { canUseOfflineOwner, clearOfflineData, flush, isOfflineDataPaused, setFlushedHandler, startOfflineSync, subscribeToOfflinePause } from "./offline";
import { discardSessionRead, hasPendingSignOut, readSession, subscribeToSignOut } from "./session-actions";
import { startSurfaceOutbox } from "../surface/sync/outbox";
import { cancelClientPolicyReads, endPolicySession, refreshClientPolicy, suspendWorkspacePluginPolicies, watchAccountManagementFocus, watchPolicyAccess } from "./client-policy";
import { capabilitiesKey } from "./capabilities";
import { brandingKey } from "./branding";
import {
  accountAuthorization,
  authorizationGeneration,
  authorizationNetwork,
  checkAuthorization,
  confirmOfflineInstance,
  subscribeAuthorizationFence,
  suspendAuthorization,
} from "./offline-authorization";
import { mayServeOfflineAsset } from "./resource-authorization";
import { sessionChanging, sessionStamp, subscribeToSessionChange } from "./session-change";

let syncStarted = false;
const resourceQueries = new Set([capabilitiesKey[0], "team-workspaces", "team-directory", "team-groups", "workspaces", "pages", "shared", "page", "database", "database-row", "synced-block", "file-info", "shares", "members", "public-link", "button-public-link", "plugin-resource-workspace", "plugin-database-workspaces"]);

interface SessionState {
  user: PublicUser | null;
  needsSetup: boolean;
  loading: boolean;
  signingOut: boolean;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

let sessionCache: QueryClient | null = null;
/** Reads the current session from outside React, for plugin callbacks. */
export const getSessionUser = () =>
  hasPendingSignOut() || isOfflineDataPaused() || accountAuthorization() === "locked" ? null : (sessionCache?.getQueryData<PublicUser | null>(["me"]) ?? null);

export function watchSessionAccess(qc: QueryClient) {
  sessionCache = qc;
  let principalRead: { stamp: string; done: Promise<{ userId: string | null | undefined; instanceId?: string }> } | undefined;
  const instanceIdentity = async () => {
    try {
      const response = await fetch("/api/mobile/discovery?offline-access=1", { cache: "no-store", signal: AbortSignal.timeout(1500) });
      if (!response.ok || response.headers.has("x-nibloft-offline")) return;
      const { instanceId } = (await response.json()) as { instanceId?: unknown };
      if (typeof instanceId === "string" && /^[a-f0-9]{32}$/.test(instanceId)) return instanceId;
    } catch {
      // Discovery is optional on older and mobile-disabled servers.
    }
  };
  const verifyPrincipal = async (accountId: string) => {
    const stamp = sessionStamp();
    if (principalRead?.stamp !== stamp) {
      const request = fetch("/api/auth/me?offline-access=1", {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(4_000),
      })
        .then(async (response) => {
          if (response.headers.has("x-nibloft-offline")) return;
          if (response.status === 401) return null;
          if (!response.ok) return;
          const session = (await response.json()) as { user?: { id?: string } };
          return session.user?.id;
        })
        .catch(() => undefined);
      const done = Promise.all([request, instanceIdentity()])
        .then(([userId, instanceId]) => ({ userId, instanceId }))
        .finally(() => {
          if (principalRead?.done === done) principalRead = undefined;
        });
      principalRead = { stamp, done };
    }
    const { userId, instanceId } = await principalRead.done;
    if (stamp !== sessionStamp() || userId === undefined) return;
    if (userId !== accountId) return false;
    return confirmOfflineInstance(accountId, instanceId) ? true : undefined;
  };
  const stopAccess = watchPolicyAccess(
    () => void clearOfflineData({ keepEdits: true }),
    async () => {
      const affected = { predicate: (query: { queryKey: readonly unknown[] }) => resourceQueries.has(String(query.queryKey[0])) };
      await qc.cancelQueries(affected);
      await qc.invalidateQueries(affected);
    },
    verifyPrincipal,
  );
  const stopSession = subscribeToSessionChange(() => {
    endPolicySession();
    discardSessionRead();
    if (!sessionChanging() && !hasPendingSignOut()) {
      void qc.cancelQueries({ queryKey: ["me"] }).then(() => qc.invalidateQueries({ queryKey: ["me"] }));
    }
  });
  const stopFence = subscribeAuthorizationFence(() => {
    qc.removeQueries({ predicate: (query) => query.queryKey[0] !== "me" && query.queryKey[0] !== "setup" });
  });
  const authorizeCachedAsset = (event: MessageEvent) => {
    const port = event.ports[0];
    if (event.data?.type !== "nibloft:offline-asset" || !port) return;
    port.postMessage(mayServeOfflineAsset(event.data.accountId, typeof event.data.path === "string" ? event.data.path : ""));
    port.close();
  };
  navigator.serviceWorker?.addEventListener?.("message", authorizeCachedAsset);
  const guardInteraction = (event: Event) => {
    const before = authorizationGeneration();
    flushSync(checkAuthorization);
    if (before !== authorizationGeneration()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const interactions = ["click", "auxclick", "pointerdown", "keydown", "beforeinput", "copy", "cut", "dragstart", "contextmenu"];
  for (const event of interactions) document.addEventListener(event, guardInteraction, true);
  let policyRefresh: { stamp: string } | undefined;
  const refreshPolicy = () => {
    checkAuthorization();
    const stamp = sessionStamp();
    if (!navigator.onLine || policyRefresh?.stamp === stamp) return;
    const pending = { stamp };
    policyRefresh = pending;
    // The session read can wait for policy. Detach reads that began before the return.
    cancelClientPolicyReads();
    void qc
      .invalidateQueries({ queryKey: ["me"] })
      .then(() => {
        if (sessionStamp() !== stamp) return;
        return refreshClientPolicy().then(() => {
          if (sessionStamp() !== stamp) return;
          return qc.invalidateQueries({ predicate: (query) => resourceQueries.has(String(query.queryKey[0])) });
        });
      })
      .finally(() => {
        if (policyRefresh === pending) policyRefresh = undefined;
      });
  };
  const stopAccountManagementFocus = watchAccountManagementFocus(refreshPolicy);
  const offline = () => {
    suspendWorkspacePluginPolicies();
    authorizationNetwork(false);
  };
  const storage = () => {
    checkAuthorization();
    if (accountAuthorization() === "locked") refreshPolicy();
  };
  const visible = () => {
    checkAuthorization();
    if (document.visibilityState === "visible") refreshPolicy();
  };
  const pagehide = (event: PageTransitionEvent) => {
    if (event.persisted) suspendAuthorization();
  };
  window.addEventListener("online", refreshPolicy);
  window.addEventListener(instanceSettingsSaved, refreshPolicy);
  window.addEventListener("offline", offline);
  window.addEventListener("storage", storage);
  window.addEventListener("pageshow", refreshPolicy);
  window.addEventListener("pagehide", pagehide);
  document.addEventListener("visibilitychange", visible);
  const freeze = () => suspendAuthorization();
  document.addEventListener("freeze", freeze);
  window.addEventListener("beforeprint", guardInteraction);
  return () => {
    sessionCache = null;
    stopAccess();
    stopFence();
    stopAccountManagementFocus();
    navigator.serviceWorker?.removeEventListener?.("message", authorizeCachedAsset);
    for (const event of interactions) document.removeEventListener(event, guardInteraction, true);
    stopSession();
    window.removeEventListener("online", refreshPolicy);
    window.removeEventListener(instanceSettingsSaved, refreshPolicy);
    window.removeEventListener("offline", offline);
    window.removeEventListener("storage", storage);
    window.removeEventListener("pageshow", refreshPolicy);
    window.removeEventListener("pagehide", pagehide);
    document.removeEventListener("visibilitychange", visible);
    document.removeEventListener("freeze", freeze);
    window.removeEventListener("beforeprint", guardInteraction);
  };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const setup = useQuery({ queryKey: ["setup"], queryFn: () => api<{ needsSetup: boolean }>("/setup") });
  const me = useQuery({
    queryKey: ["me"],
    queryFn: readSession,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    refetchInterval: (query) => (query.state.data || hasPendingSignOut() ? 30_000 : false),
  });
  const signingOut = useSyncExternalStore(subscribeToSignOut, hasPendingSignOut);
  const user = signingOut || isOfflineDataPaused() ? null : (me.data ?? null);
  const userId = user?.id;
  const previousUserId = useRef(userId);

  useLayoutEffect(() => watchSessionAccess(qc), [qc]);

  useEffect(() => {
    if (!userId || syncStarted) return;
    syncStarted = true;
    setFlushedHandler(() => void qc.invalidateQueries());
    startOfflineSync();
  }, [userId, qc]);

  useEffect(() => {
    if (!userId) return;
    return startSurfaceOutbox(
      userId,
      () => getSessionUser()?.id === userId && canUseOfflineOwner(userId),
      () => void qc.invalidateQueries({ queryKey: ["me"] }),
    );
  }, [userId, qc]);

  useEffect(() => {
    const previous = previousUserId.current;
    if (previous && previous !== userId) {
      qc.removeQueries({ predicate: (query) => !["me", "setup", ...brandingKey].includes(String(query.queryKey[0])) });
    }
    previousUserId.current = userId;
    if (previous !== userId) void qc.invalidateQueries({ queryKey: brandingKey });
  }, [qc, userId]);

  useLayoutEffect(() => {
    const clearSession = () => {
      endPolicySession();
      discardSessionRead();
      void qc.cancelQueries({ queryKey: ["me"] });
      qc.setQueryData(["me"], null);
    };
    const unsubscribePause = subscribeToOfflinePause(clearSession);
    const unsubscribe = subscribeToSignOut(() => {
      if (hasPendingSignOut()) clearSession();
    });
    return () => {
      unsubscribePause();
      unsubscribe();
    };
  }, [qc]);
  // The signed-in user's language wins over the browser's; set before the app below renders.
  if (user && user.locale !== currentLocale()) setLocale(user.locale);
  // Likewise the order of day and month, for the dates typed and written.
  setDateOrder(user?.dateOrder);
  const value: SessionState = {
    user,
    needsSetup: setup.data?.needsSetup ?? false,
    loading: setup.isLoading || me.isLoading,
    signingOut,
    refresh: async () => {
      // Reset every cached query so nothing from a previous account leaks into the next one.
      await qc.resetQueries();
      await refreshClientPolicy();
      void flush(true);
    },
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession outside SessionProvider");
  return ctx;
}
