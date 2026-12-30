import { keepPreviousData, useQuery, type QueryClient } from "@tanstack/react-query";
import type { AddableWatcher, NoticeList, NoticesAnswer, WatchedView, WatchInfo } from "@nibloft/shared";
import { api } from "../lib/api";

/** Everything of the inbox: its lists and the number beside the bell. */
export const noticesKey = ["notices"] as const;
/** The views one watches. */
export const watchedViewsKey = ["watched-views"] as const;
export const watchKey = (pageId: string) => ["watch", pageId] as const;

/** How many notices are unread: with the start, told by the event stream, and asked for every minute as reminders fall due. */
export function useUnreadNotices(): number {
  const { data } = useQuery({
    queryKey: [...noticesKey, "count"],
    queryFn: () => api<{ unread: number }>("/notices/count"),
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  return data?.unread ?? 0;
}

export const useNotices = (list: NoticeList, limit: number) =>
  useQuery({
    queryKey: [...noticesKey, list, limit],
    queryFn: () => api<NoticesAnswer>(`/notices?list=${list}&limit=${limit}`),
    // What was put off comes back, and a reminder falls due, without anything that tells the open list.
    refetchInterval: 60_000,
    // More of the same list is added below what is there; another list isn't shown in its place.
    placeholderData: (old, query) => (query?.queryKey[1] === list ? keepPreviousData(old) : undefined),
  });

export const useWatchers = (pageId: string) => useQuery({ queryKey: watchKey(pageId), queryFn: () => api<WatchInfo>(`/pages/${pageId}/watch`) });

/** Whom one can add to those who watch a page. Under its key, so that it is read again with it. */
export const useAddableWatchers = (pageId: string) =>
  useQuery({
    queryKey: [...watchKey(pageId), "people"],
    queryFn: async () => (await api<{ people: AddableWatcher[] }>(`/pages/${pageId}/watch/people`)).people,
  });

/** Watches a view or stops. The answer is what one watches then. */
export async function watchView(qc: QueryClient, viewId: string, watching: boolean) {
  const now = await api<{ views: WatchedView[] }>(`/views/${viewId}/watch`, { method: "PUT", body: { watching } });
  await qc.cancelQueries({ queryKey: watchedViewsKey });
  qc.setQueryData(watchedViewsKey, now);
}
