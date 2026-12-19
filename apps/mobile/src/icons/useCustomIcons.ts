import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { customIcons as savedLibrary, setCustomIcons as saveLibrary } from "../../modules/shell";
import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { sceneAccounts } from "../scenes/policy";
import { replicaStorage } from "../storage/expo";
import { acquireIconLibrary, IconLibrarySync, type LibraryState } from "./sync";

const none: LibraryState = { images: new Map() };
const subscribeNone = () => () => undefined;
const getNone = () => none;

/**
 * The server's custom icon library for the icon picker and for drawing icons: the last saved list with the images on
 * this device, brought up to date while online. Without the server's capability there is none. Every window of an
 * account shares one library; it stops when the last one unmounts, signs out or loses the capability.
 */
export function useCustomIconLibrary({
  identity,
  account,
  enabled,
  online,
}: {
  identity: AccountIdentity;
  /** The account key the device preferences use. */
  account: string;
  enabled: boolean;
  online: boolean;
}) {
  const [sync, setSync] = useState<IconLibrarySync>();
  const { issuer, instanceId, userId } = identity;

  useEffect(() => {
    if (!enabled) {
      setSync(undefined);
      return;
    }
    const held = acquireIconLibrary(
      account,
      () =>
        new IconLibrarySync({
          replica: () => replicaStorage.open({ canonicalOrigin: issuer, instanceId, accountId: userId }),
          remote: connection.forAccount({ ...identity, issuer, instanceId, userId }),
          readSaved: () => savedLibrary(account),
          writeSaved: (json) => saveLibrary(account, json),
          // The accounts whose device preferences signing out keeps.
          active: () => sceneAccounts(connection.getSnapshot().accounts).includes(account),
        }),
    );
    setSync(held.sync);
    return () => {
      held.release();
    };
    // The identity's fields name the account; the object itself changes with every render.
  }, [account, enabled, issuer, instanceId, userId]);

  useEffect(() => {
    if (!sync) return;
    sync.setOnline(online);
    if (online) sync.refresh();
  }, [sync, online]);

  const state = useSyncExternalStore(sync ? sync.subscribe : subscribeNone, sync ? sync.getSnapshot : getNone);
  const refresh = useCallback(() => sync?.refresh(), [sync]);
  const want = useCallback((values: Iterable<string | null | undefined>) => sync?.want(values), [sync]);
  const lists = useCallback((value: string) => !!sync?.lists(value), [sync]);
  const live = enabled && sync;
  return { icons: live ? state.icons : undefined, images: live ? state.images : none.images, refresh, want, lists };
}
