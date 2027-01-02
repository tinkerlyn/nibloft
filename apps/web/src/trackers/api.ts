import type { PublicLinkInfo } from "@nibloft/shared";
import { PRODUCT_MANAGEMENT, type TrackerDatabaseInfo, type TrackerInfo } from "@nibloft/shared/trackers";
import type { ProjectAccess } from "@nibloft/shared/project-sharing";
import type { Adoptable, AdoptComparison } from "@nibloft/shared/tracker-adopt";
import type { PartProgress, StartSetup, TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";

/** The routes of the feature "Product management" (apps/server/src/product-management.ts). */
export const TRACKERS = "trackers";
const PROGRESS = "tracker-progress";
export const path = (rest: string) => `/features/${PRODUCT_MANAGEMENT}${rest}`;

export const useTrackers = (workspaceId: string) =>
  useQuery({
    queryKey: [TRACKERS, "space", workspaceId],
    queryFn: async () => (await api<{ trackers: TrackerInfo[] }>(path(`/spaces/${workspaceId}/trackers`))).trackers,
    // Columns and databases change elsewhere.
    refetchOnMount: "always",
  });

/**
 * What a database is for in its tracker, while the settings of one of its columns are open. Null: it is in none, as far as this
 * person is told. Undefined: not known yet.
 */
export const useTrackerDatabase = (databaseId: string): TrackerDatabaseInfo | null | undefined =>
  useQuery({
    queryKey: [TRACKERS, "database", databaseId],
    queryFn: async () => {
      try {
        return (await api<{ tracker: TrackerDatabaseInfo | null }>(path(`/databases/${databaseId}`))).tracker;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    refetchOnMount: "always",
    retry: false,
  }).data;

// --- Setting one up ---

const setupsKey = (workspaceId: string) => [TRACKERS, "setups", workspaceId];

/** Setups with something left to do. For owners of the space only: nobody else is told. */
export const useSetups = (workspaceId: string, owner: boolean) =>
  useQuery({
    queryKey: setupsKey(workspaceId),
    queryFn: async () => (await api<{ setups: TrackerSetupInfo[] }>(path(`/spaces/${workspaceId}/setups`))).setups,
    enabled: owner,
    refetchOnMount: "always",
  });

/** The public link of the page a new tracker is to go below. For owners of the space; none without a page. */
export const usePublicLink = (pageId: string) =>
  useQuery({
    queryKey: ["public-link", pageId],
    queryFn: async () => (await api<{ link: PublicLinkInfo | null }>(`/pages/${pageId}/public-link`)).link,
    enabled: !!pageId,
    refetchOnMount: "always",
    retry: false,
    gcTime: 0,
  });

/** Starts a setup, goes on with one, or forgets it. The answer says how far it came: one that stops isn't an error of the request. */
export function useSetup(workspaceId: string) {
  const qc = useQueryClient();
  const settled = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: [TRACKERS] }),
      // Also without the stream that tells of changes: the new pages are in the sidebar.
      qc.invalidateQueries({ queryKey: ["pages", workspaceId] }),
      qc.invalidateQueries({ queryKey: ["databases"] }),
    ]);
  const start = useMutation({
    mutationFn: async (body: StartSetup) => (await api<{ setup: TrackerSetupInfo }>(path(`/spaces/${workspaceId}/setups`), { method: "POST", body })).setup,
    onSettled: settled,
  });
  const goOn = useMutation({
    /** `seen`: of the list of people that was shown (`useSetupAccess`). */
    mutationFn: async ({ id, seen }: { id: string; seen?: string }) =>
      (await api<{ setup: TrackerSetupInfo }>(path(`/setups/${id}/continue`), { method: "POST", ...(seen && { body: { seen } }) })).setup,
    onSettled: settled,
  });
  const forget = useMutation({ mutationFn: (id: string) => api(path(`/setups/${id}`), { method: "DELETE" }), onSettled: settled });
  return { start, goOn, forget };
}

/** The databases of a space that a tracker could be made of. */
export const useAdoptable = (workspaceId: string) =>
  useQuery({
    queryKey: ["adoptable", workspaceId],
    queryFn: () => api<Adoptable>(path(`/spaces/${workspaceId}/adoptable`)),
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

/** What making one would do, for a draft as text. Not below `TRACKERS`: once it is made, there is nothing left to compare. */
export const useComparison = (workspaceId: string, draft: string, enabled: boolean) =>
  useQuery({
    queryKey: ["tracker-comparison", workspaceId, draft],
    queryFn: async () =>
      (await api<{ comparison: AdoptComparison }>(path(`/spaces/${workspaceId}/comparison`), { method: "POST", body: JSON.parse(draft) })).comparison,
    enabled,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    refetchOnMount: "always",
    retry: false,
    gcTime: 0,
  });

/** Who would get access by the last step of a setup, for the person to see before they turn it on. */
export const useSetupAccess = (setupId: string) =>
  useQuery({
    queryKey: [TRACKERS, "access", setupId],
    queryFn: async () => (await api<{ access: ProjectAccess | null }>(path(`/setups/${setupId}/access`))).access,
    refetchOnMount: "always",
    gcTime: 0,
  });

/** How much is done of a project, a sprint or a release. Read again when items change (lib/live.ts). */
export const useProgress = (pageId: string) =>
  useQuery({
    queryKey: [PROGRESS, pageId],
    queryFn: async () => (await api<{ progress: PartProgress | null }>(path(`/progress/${pageId}`))).progress,
    refetchOnMount: "always",
  });
