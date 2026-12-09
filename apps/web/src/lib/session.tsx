import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { currentLocale, setDateOrder, type PublicUser } from "@nibloft/shared";
import { api } from "./api";
import { setLocale } from "./i18n";
import { canUseOfflineOwner, isOfflineDataPaused, setFlushedHandler, startOfflineSync, subscribeToOfflinePause } from "./offline";
import { discardSessionRead, hasPendingSignOut, readSession, subscribeToSignOut } from "./session-actions";
import { startSurfaceOutbox } from "../surface/sync/outbox";

let syncStarted = false;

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
export const getSessionUser = () => (hasPendingSignOut() || isOfflineDataPaused() ? null : (sessionCache?.getQueryData<PublicUser | null>(["me"]) ?? null));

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

  useLayoutEffect(() => {
    sessionCache = qc;
    return () => {
      sessionCache = null;
    };
  }, [qc]);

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
    if (previousUserId.current && previousUserId.current !== userId) {
      qc.removeQueries({ predicate: (query) => query.queryKey[0] !== "me" && query.queryKey[0] !== "setup" });
    }
    previousUserId.current = userId;
  }, [qc, userId]);

  useEffect(() => {
    const clearSession = () => {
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
    },
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession outside SessionProvider");
  return ctx;
}
