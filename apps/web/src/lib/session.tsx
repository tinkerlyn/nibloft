import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { currentLocale, setDateOrder, type FileInfo, type PublicUser } from "@nibloft/shared";
import { api, instanceSettingsSaved } from "./api";
import { applyLocale, loadLocale } from "./i18n";
import { canUseOfflineOwner, clearOfflineData, flush, isOfflineDataPaused, setFlushedHandler, startOfflineSync, subscribeToOfflinePause } from "./offline";
import { discardSessionRead, hasPendingSignOut, readSession, subscribeToSignOut } from "./session-actions";
import { startSurfaceOutbox } from "../surface/sync/outbox";
import {
  cancelClientPolicyReads,
  endPolicySession,
  refreshClientPolicy,
  suspendWorkspacePluginPolicies,
  watchAccountManagementFocus,
  watchPolicyAccess,
} from "./client-policy";
import { capabilitiesKey } from "./capabilities";
import { brandingKey } from "./branding";
import {
  accountAuthorization,
  authorizationGeneration,
  authorizationNetwork,
  checkAuthorization,
  confirmOfflineInstance,
  lossGeneration,
  subscribeAuthorizationFence,
  subscribePageLock,
  subscribeResourceLoss,
  suspendAuthorization,
} from "./offline-authorization";
import { forgetServerIdentity, isWaitingForServer, readServerIdentity, subscribeServerWait } from "./server-identity";
import { mayServeOfflineAsset, mentions } from "./resource-authorization";
import { sessionChanging, sessionStamp, subscribeToSessionChange } from "./session-change";

let syncStarted = false;
const resourceQueries = new Set([
  capabilitiesKey[0],
  "team-workspaces",
  "team-directory",
  "team-groups",
  "workspaces",
  "pages",
  "shared",
  "page",
  "database",
  "database-row",
  "synced-block",
  "file-info",
  "shares",
  "members",
  "public-link",
  "button-public-link",
  "plugin-resource-workspace",
  "plugin-database-workspaces",
]);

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
  // Discovery is optional on older and mobile-disabled servers.
  const instanceIdentity = () =>
    readServerIdentity(AbortSignal.timeout(1500)).then(
      (id) => id ?? undefined,
      () => undefined,
    );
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
    // An edit still on its way shows only to the account that made it.
    qc.getMutationCache().clear();
  });
  let recheck: ReturnType<typeof setTimeout> | undefined;
  const lost = new Set<string>();
  const stopLosses = subscribeResourceLoss((ids) => {
    const own = (query: Query) => mentions(query.queryKey, ids);
    // What was read of the lost resource goes at once. What shows it asks again, and learns that it isn't available.
    qc.removeQueries({ predicate: (query) => query.getObserversCount() === 0 && (own(query) || mentions(query.state.data, ids)) });
    void qc.resetQueries({ predicate: own });
    qc.setQueriesData<unknown>({ predicate: (query) => Array.isArray(query.state.data) && mentions(query.state.data, ids) }, (list: unknown) =>
      (list as { id?: unknown }[]).filter((item) => !ids.includes(item?.id as string)),
    );
    // The rest keeps showing, and is read again in case it went too: the pages below, the blocks kept on a lost page.
    ids.forEach((id) => lost.add(id));
    clearTimeout(recheck);
    recheck = setTimeout(() => {
      const gone = [...lost];
      lost.clear();
      void qc.invalidateQueries({
        predicate: (query) => !mentions(query.queryKey, gone) && (resourceQueries.has(String(query.queryKey[0])) || mentions(query.state.data, gone)),
      });
    }, 50);
  });
  // Locked, or unlocked: that page and its files are read again, unless they are being read, and nothing else is.
  const stopLocks = subscribePageLock((id) => {
    const own = ({ queryKey: [kind, key, part], state }: Query) =>
      (kind === "page" && key === id && !part) || (kind === "file-info" && mentions([key, (state.data as FileInfo | undefined)?.page?.id], [id]));
    void qc.invalidateQueries({ predicate: own }, { cancelRefetch: false });
    // What was typed when the lock came waits for this.
    void flush(true);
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
    const losses = lossGeneration();
    flushSync(checkAuthorization);
    // Typing goes on when something else on the page was lost, unless it went into that.
    const typing = event.type === "keydown" || event.type === "beforeinput";
    const target = event.target as Partial<Node> | null;
    if (before !== authorizationGeneration() || (losses !== lossGeneration() && !(typing && target?.isConnected))) {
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
  // The server asked for a pause before it said who it is: access that couldn't be confirmed meanwhile is read again.
  const stopServerWait = subscribeServerWait(() => {
    if (!isWaitingForServer()) refreshPolicy();
  });
  // Away or without a network, another server can have taken the address.
  const returned = () => {
    forgetServerIdentity();
    refreshPolicy();
  };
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
    if (document.visibilityState === "visible") returned();
  };
  const pagehide = (event: PageTransitionEvent) => {
    if (event.persisted) suspendAuthorization();
  };
  const pageshow = (event: PageTransitionEvent) => (event.persisted ? returned() : refreshPolicy());
  window.addEventListener("online", returned);
  window.addEventListener(instanceSettingsSaved, refreshPolicy);
  window.addEventListener("offline", offline);
  window.addEventListener("storage", storage);
  window.addEventListener("pageshow", pageshow);
  window.addEventListener("pagehide", pagehide);
  document.addEventListener("visibilitychange", visible);
  const freeze = () => suspendAuthorization();
  document.addEventListener("freeze", freeze);
  window.addEventListener("beforeprint", guardInteraction);
  return () => {
    sessionCache = null;
    stopAccess();
    stopFence();
    stopLosses();
    stopLocks();
    clearTimeout(recheck);
    stopAccountManagementFocus();
    stopServerWait();
    navigator.serviceWorker?.removeEventListener?.("message", authorizeCachedAsset);
    for (const event of interactions) document.removeEventListener(event, guardInteraction, true);
    stopSession();
    window.removeEventListener("online", returned);
    window.removeEventListener(instanceSettingsSaved, refreshPolicy);
    window.removeEventListener("offline", offline);
    window.removeEventListener("storage", storage);
    window.removeEventListener("pageshow", pageshow);
    window.removeEventListener("pagehide", pagehide);
    document.removeEventListener("visibilitychange", visible);
    document.removeEventListener("freeze", freeze);
    window.removeEventListener("beforeprint", guardInteraction);
  };
}

/** The session, once the texts in its user's language are there: the app is never drawn in another one first. */
const readSessionInLanguage = () => readSession((user) => loadLocale(user.locale));

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const setup = useQuery({ queryKey: ["setup"], queryFn: () => api<{ needsSetup: boolean }>("/setup") });
  const me = useQuery({
    queryKey: ["me"],
    queryFn: readSessionInLanguage,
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
  if (user && user.locale !== currentLocale()) applyLocale(user.locale);
  // Likewise the order of day and month, for the dates typed and written.
  setDateOrder(user?.dateOrder);
  const value: SessionState = {
    user,
    needsSetup: setup.data?.needsSetup ?? false,
    loading: setup.isLoading || me.isLoading,
    signingOut,
    refresh: async () => {
      forgetServerIdentity();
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
