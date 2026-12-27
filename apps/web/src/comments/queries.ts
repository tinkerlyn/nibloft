import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CommentNotification, CommentThread } from "@nibloft/shared";
import { api } from "../lib/api";
import { useChangePolling } from "../lib/live-stream";
import { noteRead, readMark, readSince } from "../lib/reads";

export const commentsKey = (pageId: string) => ["comments", pageId] as const;
export const commentNotificationsKey = ["comment-notifications"] as const;

export const commentsQuery = (pageId: string) =>
  queryOptions({
    queryKey: commentsKey(pageId),
    queryFn: async () => {
      const { threads } = await api<{ threads: CommentThread[] }>(`/pages/${pageId}/comments`);
      noteRead(commentsKey(pageId));
      return threads;
    },
  });

/** A page's comment threads, refreshed when others comment. */
export function useComments(pageId: string, enabled = true) {
  return useQuery({
    ...commentsQuery(pageId),
    ...useChangePolling("comments", 20_000),
    enabled,
  });
}

/** Mentions and replies for the user. */
export function useCommentNotifications() {
  return useQuery({
    queryKey: commentNotificationsKey,
    queryFn: async () => (await api<{ notifications: CommentNotification[] }>("/comments/notifications")).notifications,
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
}

/**
 * Runs a change on a thread and puts the thread the server sends back in the page's list. When the list was read
 * meanwhile, it may have what others wrote since: it is read again instead.
 */
export function useThreadUpdate(pageId: string) {
  const qc = useQueryClient();
  return async (call: () => Promise<{ thread: CommentThread | null }>, threadId?: string) => {
    const since = readMark();
    const { thread } = await call();
    if (readSince(commentsKey(pageId), since)) {
      await qc.invalidateQueries({ queryKey: commentsKey(pageId) });
      return thread;
    }
    qc.setQueryData<CommentThread[]>(commentsKey(pageId), (old = []) => {
      const id = thread?.id ?? threadId;
      const rest = old.filter((th) => th.id !== id);
      return thread ? (old.some((th) => th.id === id) ? old.map((th) => (th.id === id ? thread : th)) : [...rest, thread]) : rest;
    });
    return thread;
  };
}
