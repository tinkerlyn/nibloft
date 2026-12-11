import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { accountKey, type AccountIdentity } from "../connection/types";
import { emptyView, notDownloaded, type Readiness } from "./model";
import type { DownloadQueue } from "./queue";

const DownloadsContext = createContext<DownloadQueue | undefined>(undefined);
const subscribeEmpty = () => () => {};
const snapshotEmpty = () => emptyView;

export function DownloadsProvider({ identity, children }: { identity?: AccountIdentity; children: ReactNode }) {
  const { issuer, instanceId, userId } = identity ?? {};
  const key = identity && accountKey(identity);
  const [active, setActive] = useState<{ key: string; queue: DownloadQueue }>();
  useEffect(() => {
    if (!key || !issuer || !instanceId || !userId) return;
    let mounted = true;
    let stop: (() => void) | undefined;
    void import("./native")
      .then(({ observeAccountDownloads }) => {
        if (mounted) stop = observeAccountDownloads({ issuer, instanceId, userId }, (queue) => setActive(queue ? { key, queue } : undefined));
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      stop?.();
    };
  }, [key, issuer, instanceId, userId]);
  return <DownloadsContext.Provider value={active?.key === key ? active?.queue : undefined}>{children}</DownloadsContext.Provider>;
}

export function useDownloadQueue() {
  return useContext(DownloadsContext);
}

export function useDownloadView(queue: Pick<DownloadQueue, "subscribe" | "getSnapshot"> | undefined) {
  return useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, queue?.getSnapshot ?? snapshotEmpty);
}

const emptyStatuses: ReadonlyMap<string, Readiness["status"]> = new Map();
const snapshotEmptyStatuses = () => emptyStatuses;

export function useDownloadStatuses() {
  const queue = useDownloadQueue();
  return useSyncExternalStore(queue?.subscribeStatuses ?? subscribeEmpty, queue?.getStatuses ?? snapshotEmptyStatuses);
}

export function usePageReadiness(pageId: string) {
  const queue = useDownloadQueue();
  const read = useCallback(() => queue?.getSnapshot().pages.get(pageId)?.readiness ?? notDownloaded, [queue, pageId]);
  return useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, read);
}
