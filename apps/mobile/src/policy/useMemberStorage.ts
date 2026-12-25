import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { connection, onConnectionPathChanged } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { liveAccount, memberStorage, watchMemberStorage, type MemberStorageView } from "./member-storage";

// A system picker or Control Center only makes the app inactive, which is no reason to read again.
const inUse = () => AppState.currentState !== "background";
function observeUse(change: () => void) {
  const listener = AppState.addEventListener("change", change);
  return () => listener.remove();
}

/**
 * The person's own part of the storage of the team that owns a space. Leaving the app, losing the connection and
 * changing the space or account each drop the figures. Coming back reads them again.
 */
export function useMemberStorage(identity: AccountIdentity, workspaceId: string | undefined): MemberStorageView | undefined {
  const { issuer, instanceId, userId } = identity;
  const account = useMemo(() => ({ issuer, instanceId, userId }), [issuer, instanceId, userId]);
  const [path, setPath] = useState(true);
  useEffect(() => {
    const listener = onConnectionPathChanged(setPath);
    return () => listener.remove();
  }, []);
  const live = useSyncExternalStore(connection.subscribe, () => liveAccount(connection, account));
  const used = useSyncExternalStore(observeUse, inUse);
  const space = path && live && used ? workspaceId : undefined;
  const watch = useCallback((listener: () => void) => (space ? watchMemberStorage(connection, account, space, listener) : () => {}), [account, space]);
  return useSyncExternalStore(watch, () => (space ? memberStorage(account, space) : undefined));
}
