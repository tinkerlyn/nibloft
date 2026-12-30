import { infiniteQueryOptions } from "@tanstack/react-query";
import type { ActivityFilter, ActivityPage } from "@nibloft/shared/activity";
import { api } from "./api";

export const activityKey = (pageId: string) => ["activity", pageId] as const;

/** The activity of an item, newest first. `databaseId`: whose changes have it read again (live.ts). */
export const activityQuery = (pageId: string, databaseId: string, filter: ActivityFilter = "all") =>
  infiniteQueryOptions({
    queryKey: [...activityKey(pageId), filter],
    queryFn: ({ pageParam }) =>
      api<ActivityPage>(`/pages/${pageId}/activity?${new URLSearchParams({ filter, ...(pageParam && { cursor: pageParam }) }).toString()}`),
    initialPageParam: "",
    getNextPageParam: ({ next }) => next,
    staleTime: 0,
    meta: { databaseId },
  });
