import { PRODUCT_MANAGEMENT, type TrackerDatabaseInfo, type TrackerInfo } from "@nibloft/shared/trackers";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";

/** The routes of the feature "Product management" (apps/server/src/product-management.ts). */
export const TRACKERS = "trackers";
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
