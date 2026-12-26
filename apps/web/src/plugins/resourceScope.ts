import { createContext, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DatabaseSummary, PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError } from "../lib/api";
import { pluginPolicy, useWorkspacePolicy } from "../lib/client-policy";
import { authorizationVersion, authorizedPageWorkspace, subscribeAuthorization } from "../lib/offline-authorization";
import { sessionStamp } from "../lib/session-change";

/** The database's space, for its plugin columns; null when unknown, undefined on public pages (see registry.ts). */
export const DatabasePluginWorkspace = createContext<string | null | undefined>(null);

/** The resource's workspace can differ from the pane's, for example in a linked database. */
export async function readPluginResourceWorkspace(id: string, signal?: AbortSignal) {
  const { data, fromOffline } = await apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(id)}?offline-access=1`, signal);
  if (!fromOffline && data.page?.id === id) return data.page.workspaceId;
}

export function usePluginResourceWorkspace(id?: string, database = false) {
  useSyncExternalStore(subscribeAuthorization, authorizationVersion);
  const principal = pluginPolicy();
  const known = id && authorizedPageWorkspace(id);
  const resource = useQuery({
    queryKey: ["plugin-resource-workspace", principal?.accountId, sessionStamp(), id],
    queryFn: async ({ signal }) => (await readPluginResourceWorkspace(id!, signal)) ?? null,
    enabled: !!id && !!principal && !known && !database,
    retry: (count, error) => !(error instanceof ApiError && [401, 403, 404].includes(error.status)) && count < 2,
  });
  const databases = useQuery({
    queryKey: ["plugin-database-workspaces", principal?.accountId, sessionStamp()],
    queryFn: async ({ signal }) => {
      const { data, fromOffline } = await apiWithSource<{ databases: DatabaseSummary[] }>("/databases", signal);
      return fromOffline ? [] : data.databases;
    },
    enabled: !!id && !!principal && !known && database,
  });
  const discovered = database
    ? !databases.isError && databases.data?.find((candidate) => candidate.id === id)?.workspaceId
    : !resource.isError && resource.data;
  const workspaceId = known || (id && discovered) || undefined;
  useWorkspacePolicy(workspaceId);
  return workspaceId;
}
