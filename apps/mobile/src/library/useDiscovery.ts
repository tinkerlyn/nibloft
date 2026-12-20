import { useEffect, useState } from "react";
import type { DiscoveryReplica } from "./replica";

export function useDiscovery<T>(
  source: DiscoveryReplica | undefined,
  read: (source: DiscoveryReplica, signal: AbortSignal) => Promise<T>,
  mode: "catalog" | "links" = "links",
) {
  const [result, setResult] = useState<{ source: DiscoveryReplica; read: typeof read; data?: T; error?: true }>();
  useEffect(() => {
    if (!source) return;
    let active = true;
    let task: AbortController | undefined;
    let dirty = false;
    function refresh(invalidate = false) {
      if (!source || !active) return;
      if (invalidate) {
        setResult(undefined);
        task?.abort();
        task = undefined;
      }
      if (task) {
        dirty = true;
        return;
      }
      dirty = false;
      const controller = new AbortController();
      task = controller;
      void read(source, controller.signal)
        .then(
          (data) => {
            if (!controller.signal.aborted) setResult({ source, read, data });
          },
          () => {
            if (!controller.signal.aborted) setResult({ source, read, error: true });
          },
        )
        .finally(() => {
          if (task !== controller) return;
          task = undefined;
          if (dirty) refresh();
        });
    }
    const unsubscribe = (mode === "catalog" ? source.subscribeCatalog : source.subscribe)(refresh);
    refresh();
    return () => {
      active = false;
      task?.abort();
      unsubscribe();
    };
  }, [source, read, mode]);
  return result?.source === source && result?.read === read ? result : undefined;
}

export const readLibrary = (source: DiscoveryReplica, signal: AbortSignal) => source.catalog(signal);

export function discoveryEmptyMessage(
  hasSource: boolean,
  result: { data?: { status: "unavailable" | "updating" | "ready" | "links-updating" | "links-limit" }; error?: boolean } | undefined,
  empty: "library.none" | "mobileDiscovery.noLinks",
) {
  if (!hasSource) return "mobileSidebar.notAvailable";
  if (!result) return "common.loading";
  if (result.error) return "mobileDiscovery.loadFailed";
  if (result.data?.status === "links-updating") return "mobileDiscovery.updatingLinks";
  if (result.data?.status === "links-limit") return "mobileDiscovery.tooManyLinks";
  if (result.data?.status === "updating") return "mobileSearch.updating";
  return result.data?.status === "ready" ? empty : "mobileSidebar.notAvailable";
}
