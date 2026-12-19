import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { customIcons as savedLibrary, setCustomIcons as saveLibrary } from "../../modules/shell";
import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { replicaStorage } from "../storage/expo";
import { customIconImages, parseLibrary, refreshLibrary, withCachedImages, type CustomIcon } from "./library";

type Entry = { icons?: CustomIcon[]; images: ReadonlyMap<string, string> };

const noImages: ReadonlyMap<string, string> = new Map();
const none: Entry = { images: noImages };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
// A list read (or tried) less than a minute ago is fresh enough when the picker opens again.
const refreshInterval = 60_000;

function publish(account: string, icons: CustomIcon[] | undefined) {
  entries.set(account, icons ? { icons, images: customIconImages(icons) } : none);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The server's custom icon library for the icon picker and for drawing icons: the last saved list with the images on
 * this device, brought up to date while online. Without the server's capability there is none.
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
  const entry = useSyncExternalStore(subscribe, () => entries.get(account) ?? none);
  const state = useRef<{ running?: Promise<void>; lastRefresh: number; generation: number }>({ lastRefresh: 0, generation: 0 });
  const { issuer, instanceId, userId } = identity;
  const open = useCallback(() => replicaStorage.open({ canonicalOrigin: issuer, instanceId, accountId: userId }), [issuer, instanceId, userId]);

  // The saved list first, so the picker and offline views have something to show.
  useEffect(() => {
    const generation = ++state.current.generation;
    state.current.lastRefresh = 0;
    if (!enabled) {
      publish(account, undefined);
      return;
    }
    const saved = parseLibrary(readSaved(account));
    if (!saved) return;
    publish(account, saved);
    void open()
      .then((replica) => withCachedImages(replica, saved))
      .then((icons) => {
        if (state.current.generation === generation) publish(account, icons);
      })
      .catch(() => undefined);
  }, [account, enabled, open]);

  const refresh = useCallback(
    (force = false) => {
      const current = state.current;
      if (!enabled || !online || current.running || (!force && Date.now() - current.lastRefresh < refreshInterval)) return;
      const generation = current.generation;
      // A failed attempt waits as long as a successful one before the next.
      current.lastRefresh = Date.now();
      const remote = connection.forAccount(identity);
      current.running = open()
        .then((replica) => {
          if (replica.restoredFromBackup) return undefined;
          return refreshLibrary(replica, remote, { write: (json) => writeSaved(account, json) });
        })
        .then((icons) => {
          if (icons && current.generation === generation) publish(account, icons);
        })
        .catch(() => undefined)
        .finally(() => {
          current.running = undefined;
        });
    },
    [account, enabled, online, identity, open],
  );

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { icons: enabled ? entry.icons : undefined, images: enabled ? entry.images : noImages, refresh };
}

function readSaved(account: string) {
  try {
    return savedLibrary(account);
  } catch {
    return null;
  }
}

function writeSaved(account: string, json: string) {
  try {
    saveLibrary(account, json);
  } catch {
    // Without the saved list the picker waits for the next online refresh.
  }
}
