import { useLayoutEffect, useSyncExternalStore } from "react";
import { notifyManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { matchPath, parsePath } from "react-router-dom";
import type { PageDetail } from "@nibloft/shared";
import { getFocusedPanePath, subscribeToPanePath } from "../lib/panes";
import { keys } from "../lib/queries";
import type { PluginPageInfo } from "./registry";

let appCache: QueryClient | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const pageInfo = new WeakMap<PageDetail, PluginPageInfo>();

/** Pages are available to plugins while the signed-in shell is open. */
export function usePluginPageCache() {
  const cache = useQueryClient();
  useLayoutEffect(() => setPluginPageCache(cache), [cache]);
}

/** Where pages are read from (the app's query cache), or null once signed out. Returns how to let go of it. */
export function setPluginPageCache(cache: QueryClient | null): () => void {
  appCache = cache;
  if (!cache) {
    changed();
    return () => {};
  }
  // Told apart from the change: a page adds its own query while it renders, when nothing else may be drawn.
  const changedLater = notifyManager.batchCalls(changed);
  const stop = cache.getQueryCache().subscribe(({ query, type }) => {
    if (query.queryKey[0] === "page" && (type === "added" || type === "updated" || type === "removed")) changedLater();
  });
  changed();
  return () => {
    stop();
    if (appCache === cache) appCache = null;
    changed();
  };
}

export function currentPage(): PluginPageInfo | null {
  if (!appCache) return null;
  const path = getFocusedPanePath();
  const id = path && matchPath("/page/:id", parsePath(path).pathname ?? "")?.params.id;
  const query = id ? appCache.getQueryState<PageDetail>(keys.page(id)) : undefined;
  // A failed background refetch keeps the page on screen: keep the data it showed.
  const page = query?.data;
  if (!page || page.kind === "block") return null;
  let info = pageInfo.get(page);
  if (!info) {
    const { id, title, icon, kind, parentId, workspaceId } = page;
    info = Object.freeze({ id, title, icon, kind, workspaceId, databaseId: kind === "row" ? parentId : null });
    pageInfo.set(page, info);
  }
  return info;
}

export function subscribeCurrentPage(listener: () => void) {
  listeners.add(listener);
  const stop = subscribeToPanePath(listener);
  return () => {
    listeners.delete(listener);
    stop();
  };
}

export function useCurrentPage(): PluginPageInfo | null {
  return useSyncExternalStore(subscribeCurrentPage, currentPage);
}
