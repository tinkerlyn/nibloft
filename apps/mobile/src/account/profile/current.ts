import { useCallback, useSyncExternalStore } from "react";
import type { ConnectionClient } from "../../connection/client";
import { accountKey, type AccountIdentity } from "../../connection/types";
import type { Profile } from "./api";

type Snapshot = { profile?: Profile; authorization: number; requiresProfile?: boolean };
type ActiveProfile = {
  snapshot: Snapshot;
  lastStarted: number;
  ignoreThrough: number;
  listeners: Set<() => void>;
  stop: () => void;
};

const empty: Snapshot = { authorization: 0 };
const active = new Map<string, ActiveProfile>();

// Only the keys of restricted accounts survive the last subscription.
// Offline cold starts in a new process still use the local catalog.
const restricted = new Set<string>();
const withheld: Snapshot = { authorization: 0, requiresProfile: true };
const initialSnapshot = (key: string) => (restricted.has(key) ? withheld : empty);

function publish(entry: ActiveProfile, snapshot: Snapshot) {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
}

function invalidate(entry: ActiveProfile, authorization: number) {
  entry.ignoreThrough = entry.lastStarted;
  publish(entry, { authorization, requiresProfile: true });
}

// Losing all space grants can mean demotion. Require a fresh signed profile
// before showing member actions again, even if a refresh fails.
export function lostSidebarMembership(identity: AccountIdentity) {
  const key = accountKey(identity);
  const entry = active.get(key);
  if (entry) invalidate(entry, entry.snapshot.authorization);
  else restricted.add(key);
}

// Only mounted consumers retain a profile. A response belongs to the exact
// subscription lifetime and authorization that started it, even across A → B → A.
export async function observeProfile(identity: AccountIdentity, request: () => Promise<Profile>, signal?: AbortSignal) {
  const key = accountKey(identity);
  const entry = active.get(key);
  if (!entry) return request();
  const sequence = ++entry.lastStarted;
  const profile = await request();
  // Only an accepted profile or explicit invalidation supersedes earlier requests.
  if (!signal?.aborted && entry === active.get(key) && sequence > entry.ignoreThrough) {
    entry.ignoreThrough = sequence;
    publish(entry, { authorization: entry.snapshot.authorization, profile });
  }
  return profile;
}

// A native action can arrive after invalidation but before React commits the new snapshot.
export function isCurrentAccountProfile(identity: AccountIdentity, snapshot: Snapshot) {
  return active.get(accountKey(identity))?.snapshot === snapshot;
}

export function useAccountProfile(identity: AccountIdentity, connection: Pick<ConnectionClient, "subscribeAuthorization">) {
  const key = accountKey(identity);
  const subscribe = useCallback(
    (listener: () => void) => {
      let entry = active.get(key);
      if (!entry) {
        const current: ActiveProfile = {
          snapshot: initialSnapshot(key),
          lastStarted: 0,
          ignoreThrough: 0,
          listeners: new Set(),
          stop: connection.subscribeAuthorization((account) => {
            if (accountKey(account) === key) invalidate(current, current.snapshot.authorization + 1);
          }),
        };
        active.set(key, current);
        entry = current;
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          // Only an accepted signed profile can supersede an earlier restriction.
          const { requiresProfile, profile } = entry.snapshot;
          if (requiresProfile || profile?.role === "guest") restricted.add(key);
          else if (profile) restricted.delete(key);
          entry.stop();
          active.delete(key);
          entry.snapshot = empty;
        }
      };
    },
    [key, connection],
  );
  return useSyncExternalStore(subscribe, () => active.get(key)?.snapshot ?? initialSnapshot(key));
}
