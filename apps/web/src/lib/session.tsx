import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { currentLocale, setDateOrder, type FileInfo, type PageDetail, type PublicUser } from "@nibloft/shared";
import { api, instanceSettingsSaved } from "./api";
import { applyLocale, loadLocale } from "./i18n";
import {
  canUseOfflineOwner,
  clearOfflineData,
  expectsSession,
  flush,
  isOfflineDataPaused,
  setFlushedHandler,
  startOfflineSync,
  subscribeToOfflinePause,
} from "./offline";
import { discardSessionRead, hasPendingSignOut, readSession, subscribeToSignOut } from "./session-actions";
import { startSurfaceOutbox } from "../surface/sync/outbox";
import {
  cancelClientPolicyReads,
  endPolicySession,
  expectPolicySession,
  refreshClientPolicy,
  renewClientPolicy,
  suspendWorkspacePluginPolicies,
  watchAccountManagementFocus,
  watchPolicyAccess,
} from "./client-policy";
import { capabilitiesKey } from "./capabilities";
import { brandingKey } from "./branding";
import {
  accountAuthorization,
  authorizationClock,
  authorizationGeneration,
  authorizationNetwork,
  checkAuthorization,
  confirmOfflineInstance,
  elapsed,
  lossGeneration,
  subscribeAuthorizationFence,
  subscribePageLock,
  subscribeResourceLoss,
  suspendAuthorization,
  type Clock,
} from "./offline-authorization";
import { liveStream } from "./live-stream";
import { isPageView, keys } from "./queries";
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
  "feature-page",
  "pages",
  "shared",
  "page",
  "database",
  "database-row",
  "activity",
  "page-files",
  "presentation",
  "database-groups",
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

/**
 * Whether the event stream told of each change since the tab was hidden (`left`): it was up before that and is up
 * still, for a minute at most and with no sleep in between (the clocks agree). A connection that died without a word
 * goes unnoticed, as it does for whoever stays in the tab: so the session, the policies and what is open are asked for
 * all the same, and only lists that aren't due by their own rule (lib/queries.ts) are left out.
 */
function wasTold(left: Clock) {
  const now = authorizationClock();
  const [wall, monotonic] = [now.wall - left.wall, now.monotonic - left.monotonic];
  return liveStream.connected && liveStream.since <= left.wall && elapsed(left, now) <= 60_000 && Math.abs(wall - monotonic) < 1_000;
}

/**
 * The page on screen always is, and so are the files: a file open in the reader is asked for by nothing else. The rest
 * goes by the clock: what a query says of itself waits for a timer, and those of a hidden tab are late.
 */
const isDue = (query: Query) =>
  query.queryKey[0] === "file-info" ||
  query.observers.some(
    ({ options: { staleTime, meta } }) => isPageView(meta) || query.isStaleByTime(typeof staleTime === "function" ? staleTime(query) : staleTime),
  );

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
  const verifyPrincipal = async (accountId: string, named: boolean) => {
    const stamp = sessionStamp();
    // The answer itself said which account it is for: only the server behind it is left to check.
    if (!named && principalRead?.stamp !== stamp) {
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
    const { userId, instanceId } = named ? { userId: accountId, instanceId: await instanceIdentity() } : await principalRead!.done;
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
    () => void instanceIdentity(),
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
  let policyRefresh: { stamp: string; left?: Clock } | undefined;
  const refreshPolicy = (left?: Clock) => {
    checkAuthorization();
    const stamp = sessionStamp();
    if (!navigator.onLine) return;
    if (policyRefresh?.stamp === stamp) {
      // Everything is asked for if either of the two needs it.
      if (!left) policyRefresh.left = undefined;
      return;
    }
    const pending = { stamp, left };
    policyRefresh = pending;
    // The session read can wait for policy. Detach reads that began before the return.
    cancelClientPolicyReads();
    void qc
      .invalidateQueries({ queryKey: ["me"] })
      .then(() => {
        if (sessionStamp() !== stamp) return;
        // What was asked for since the return is recent enough.
        return renewClientPolicy().then(() => {
          if (sessionStamp() !== stamp) return;
          const predicate = (query: Query) => resourceQueries.has(String(query.queryKey[0]));
          if (!pending.left || !wasTold(pending.left)) return qc.invalidateQueries({ predicate });
          return qc.refetchQueries({ predicate: (query) => predicate(query) && isDue(query), type: "active" });
        });
      })
      .finally(() => {
        if (policyRefresh === pending) policyRefresh = undefined;
      });
  };
  const refreshAll = () => refreshPolicy();
  const stopAccountManagementFocus = watchAccountManagementFocus(refreshAll);
  // The server asked for a pause before it said who it is: access that couldn't be confirmed meanwhile is read again.
  const stopServerWait = subscribeServerWait(() => {
    if (!isWaitingForServer()) refreshPolicy();
  });
  // Away or without a network, another server can have taken the address.
  const returned = (left?: Clock) => {
    forgetServerIdentity();
    refreshPolicy(left);
  };
  const online = () => returned();
  /** When the tab was hidden, unless it was frozen or without a network since. */
  let left: Clock | undefined;
  const offline = () => {
    left = undefined;
    suspendWorkspacePluginPolicies();
    authorizationNetwork(false);
  };
  const storage = () => {
    checkAuthorization();
    if (accountAuthorization() === "locked") refreshPolicy();
  };
  const visible = () => {
    checkAuthorization();
    if (document.visibilityState === "visible") returned(left);
    left = document.visibilityState === "hidden" ? authorizationClock() : undefined;
  };
  const pagehide = (event: PageTransitionEvent) => {
    if (event.persisted) suspendAuthorization();
  };
  const pageshow = (event: PageTransitionEvent) => (event.persisted ? returned() : refreshPolicy());
  window.addEventListener("online", online);
  window.addEventListener(instanceSettingsSaved, refreshAll);
  window.addEventListener("offline", offline);
  window.addEventListener("storage", storage);
  window.addEventListener("pageshow", pageshow);
  window.addEventListener("pagehide", pagehide);
  document.addEventListener("visibilitychange", visible);
  const freeze = () => {
    left = undefined;
    suspendAuthorization();
  };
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
    window.removeEventListener("online", online);
    window.removeEventListener(instanceSettingsSaved, refreshAll);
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
export const readSessionInLanguage = () => {
  if (expectsSession()) expectPolicySession();
  return readSession((user) => loadLocale(user.locale));
};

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
    setFlushedHandler(
      () => void qc.invalidateQueries(),
      (id, body) => void qc.setQueryData<PageDetail>(keys.page(id), (page) => page && { ...page, ...body }),
    );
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
