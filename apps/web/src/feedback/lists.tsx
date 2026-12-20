import { Link, useLocation } from "react-router-dom";
import { ChevronUp, LockKeyhole, MessageSquare } from "lucide-react";
import { intlLocale, t } from "@nibloft/shared";
import { Button } from "../components/ui";
import { feedbackReturnPath, type FeedbackSession, type Post } from "./api";
import { FeedbackError, feedbackLink, feedbackMuted, feedbackPanel } from "./ui";

export function Participation({ account, session }: { account?: string | null; session?: FeedbackSession }) {
  const location = useLocation();
  if (account)
    return (
      <p className={`flex items-center gap-2 ${feedbackMuted}`}>
        <LockKeyhole size={15} className="shrink-0" aria-hidden />
        {t("feedback.verifyEmail")}{" "}
        <Link to="/account" className={feedbackLink}>
          {t("account.title")}
        </Link>
      </p>
    );
  if (!session) return null;
  return (
    <Link
      className="inline-flex min-h-11 items-center gap-2 rounded-md border border-neutral-300 px-3 text-sm font-medium hover:bg-neutral-100 focus-visible:outline-blue-500 dark:border-neutral-700 dark:hover:bg-neutral-800"
      to={feedbackReturnPath(new URL(location.pathname + location.search, window.location.origin).href)}
    >
      <LockKeyhole size={15} aria-hidden />
      {t("feedback.signIn")}
    </Link>
  );
}

export type PostLink = (id: string) => { pathname: string; search: string };
export type PostListProps = { postLink: PostLink; postState?: { feedbackBack: string } };

export function PostList({ items, postLink, postState }: PostListProps & { items: Post[] }) {
  return (
    <ul className="space-y-2">
      {items.map((post) => (
        <li key={post.id}>
          <Link
            className={`flex min-w-0 items-start gap-3 p-3 hover:border-neutral-400 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:border-neutral-500 ${feedbackPanel}`}
            to={postLink(post.id)}
            state={postState}
          >
            <span
              className="flex min-w-12 shrink-0 flex-col items-center rounded-md bg-neutral-100 px-2 py-1 text-sm tabular-nums dark:bg-neutral-800"
              aria-label={t("feedback.votes", { count: post.voteCount })}
            >
              <ChevronUp size={15} aria-hidden />
              {post.voteCount.toLocaleString(intlLocale())}
            </span>
            <span className="min-w-0 flex-1 space-y-1 wrap-anywhere">
              <span className="block font-medium">{post.title}</span>
              <span className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${feedbackMuted}`}>
                <span>{post.board.name}</span>
                {post.status && <StatusBadge label={post.status.name} />}
                <span className="inline-flex items-center gap-1">
                  <MessageSquare size={13} aria-hidden />
                  {t("feedback.commentCount", { count: post.commentCount })}
                </span>
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function StatusBadge({ label }: { label: string }) {
  return <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800 dark:bg-blue-950 dark:text-blue-200">{label}</span>;
}

export function uniqueById<T extends { id: string }>(items: T[]) {
  return Array.from(new Map(items.map((item) => [item.id, item])).values());
}

export function PageStatus({
  query,
}: {
  query: {
    isPending: boolean;
    error: unknown;
    refetch: () => unknown;
    retry?: () => unknown;
    hasNextPage?: boolean;
    isFetching?: boolean;
    fetchNextPage?: () => unknown;
  };
}) {
  return (
    <>
      {query.isPending && (
        <p className={feedbackMuted} role="status">
          {t("common.loading")}
        </p>
      )}
      <FeedbackError error={query.error} retry={() => void (query.retry ?? query.refetch)()} />
      {query.hasNextPage && !query.error && (
        <Button type="button" variant="ghost" disabled={query.isFetching} onClick={() => void query.fetchNextPage?.()}>
          {t("feedback.more")}
        </Button>
      )}
    </>
  );
}
