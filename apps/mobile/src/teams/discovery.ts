import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { connection } from "../connection/runtime";
import { ConnectionError } from "../connection/errors";
import { accountKey, type AccountIdentity } from "../connection/types";
import { teamClient, teamRouteUnavailable, type Team } from "./client";

export type TeamContext = "all" | "personal" | `team:${string}`;
type Snapshot = { context: TeamContext; teams?: Team[]; status: "loading" | "ready" | "unavailable" | "failed"; retryAt?: number };
type Entry = { snapshot: Snapshot; listeners: Set<() => void>; stop: () => void; request?: AbortController };
const empty: Snapshot = { context: "all", status: "loading" };
const active = new Map<string, Entry>();

function publish(entry: Entry, snapshot: Snapshot) {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
}

function subscribe(identity: AccountIdentity, listener: () => void) {
  const key = accountKey(identity);
  let entry = active.get(key);
  if (!entry) {
    const next: Entry = {
      snapshot: empty,
      listeners: new Set(),
      stop: connection.subscribeAuthorization((account) => {
        if (accountKey(account) !== key) return;
        next.request?.abort();
        next.request = undefined;
        publish(next, empty);
      }),
    };
    entry = next;
    active.set(key, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size) return;
    entry.request?.abort();
    entry.stop();
    active.delete(key);
  };
}

export function liveTeamAccount(identity: AccountIdentity) {
  const key = accountKey(identity);
  const account = connection.getSnapshot().accounts.find((candidate) => accountKey(candidate.identity) === key);
  return account?.state === "online" && !account.recoveryPending && !account.deletionIntent;
}

/** Re-read after membership, workspace grants or ownership can have changed. */
export async function refreshTeams(identity: AccountIdentity, invalidate = false) {
  const entry = active.get(accountKey(identity));
  if (!entry) return;
  if (invalidate && entry.request) {
    entry.request.abort();
    entry.request = undefined;
  }
  if (entry.request || (entry.snapshot.retryAt ?? 0) > Date.now()) return;
  const controller = new AbortController();
  entry.request = controller;
  publish(entry, { ...entry.snapshot, status: "loading" });
  try {
    if (!liveTeamAccount(identity)) return;
    const { request } = await connection.pinAccount(identity);
    const teams = await teamClient(request).teams(controller.signal);
    if (controller.signal.aborted) return;
    const { context } = entry.snapshot;
    const exists = context === "all" || (teams.length && (context === "personal" || teams.some(({ id }) => context === `team:${id}`)));
    publish(entry, { context: exists ? context : "all", teams, status: "ready" });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (teamRouteUnavailable(error)) publish(entry, { context: "all", status: "unavailable" });
    else {
      const retryAt = error instanceof ConnectionError && error.code === "throttled" ? Date.now() + (error.details.retryAfterMs ?? 60_000) : undefined;
      publish(entry, { ...entry.snapshot, status: "failed", retryAt });
    }
  } finally {
    if (entry.request === controller) entry.request = undefined;
  }
}

export function useTeamDiscovery(identity: AccountIdentity, enabled: boolean, online: boolean, access?: string) {
  const { issuer, instanceId, userId } = identity;
  const scope = useMemo(() => ({ issuer, instanceId, userId }), [issuer, instanceId, userId]);
  const key = accountKey(identity);
  const listen = useCallback((listener: () => void) => (enabled ? subscribe(scope, listener) : () => {}), [enabled, scope]);
  const snapshot = useSyncExternalStore(listen, () => (enabled ? (active.get(key)?.snapshot ?? empty) : empty));
  const previousAccess = useRef(access);
  useEffect(() => {
    const changed = access !== previousAccess.current;
    previousAccess.current = access;
    if (enabled && online) void refreshTeams(scope, changed);
  }, [scope, enabled, online, access]);
  const select = (context: TeamContext) => {
    const entry = enabled && active.get(key);
    if (!entry) return;
    const { teams = [] } = entry.snapshot;
    if (context === "all" || (context === "personal" && teams.length) || teams.some(({ id }) => context === `team:${id}`)) {
      publish(entry, { ...entry.snapshot, context });
    }
  };
  return { ...snapshot, select };
}
