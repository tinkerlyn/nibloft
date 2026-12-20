import { useContext, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell, ChevronUp, Link2, LockKeyhole } from "lucide-react";
import { intlLocale, t } from "@nibloft/shared";
import { copyText, randomId } from "../lib/browser";
import { Button } from "../components/ui";
import {
  type BoardPage,
  type Comment,
  type CommentResult,
  type FeedbackBase,
  type FeedbackSession,
  type Page,
  type Post,
  type PostState,
  type Roadmap,
  feedbackAccessDenied,
  discussionItems,
  feedbackItemPath,
  feedbackKey,
  feedbackAccountRequest,
  FeedbackAccessContext,
  postEndpoint,
  useFeedbackPages,
  useFeedbackQuery,
} from "./api";
import { PageStatus, Participation, StatusBadge } from "./lists";
import { FeedbackDate, FeedbackDialog, FeedbackError, FeedbackTextArea, feedbackMuted } from "./ui";
import type { InfiniteData } from "@tanstack/react-query";

const selected = "border-blue-500 bg-blue-50 text-blue-800 dark:border-blue-400 dark:bg-blue-950 dark:text-blue-200";
const actionButton = "min-h-11 border border-neutral-300 dark:border-neutral-700";

export function FeedbackDetail({
  id,
  base,
  account,
  session,
  close,
}: {
  id: string;
  base: FeedbackBase;
  account: string | null;
  session?: FeedbackSession;
  close: () => void;
}) {
  const endpoint = postEndpoint(id);
  const query = useFeedbackQuery<{ post: Post }>(account, endpoint);
  const post = query.data?.post;
  const gone = feedbackAccessDenied(query.error);
  return (
    <FeedbackDialog title={!gone && post?.title ? post.title : t("feedback.item")} close={close}>
      <PageStatus query={query} />
      {!gone && post && <PostDetail account={account} base={base} session={session} post={post} />}
    </FeedbackDialog>
  );
}

function PostDetail({ account, base, session, post }: { account: string | null; base: FeedbackBase; session?: FeedbackSession; post: Post }) {
  const access = useContext(FeedbackAccessContext);
  const canWrite = !!access;
  const { id } = post;
  const endpoint = postEndpoint(id);
  const qc = useQueryClient();
  const state = useFeedbackQuery<PostState>(account, `${endpoint}/state`, canWrite);
  const comments = useFeedbackPages<Page<Comment>>(account, `${endpoint}/comments`);
  const [reply, setReply] = useState<string | null>(null);
  const [copied, setCopied] = useState<"success" | "failure">();
  const current = feedbackAccessDenied(state.error) ? undefined : state.data;
  const count = (canWrite ? current?.voteCount : undefined) ?? post.voteCount;
  const update = useMutation({
    mutationFn: ({ what, active }: { what: "vote" | "follow"; active: boolean }) =>
      feedbackAccountRequest<PostState>(access, `${endpoint}/${what}`, { method: active ? "PUT" : "DELETE" }),
    onSuccess: async (next, { what }) => {
      await qc.cancelQueries({ queryKey: feedbackKey(account, `${endpoint}/state`), exact: true });
      qc.setQueryData(feedbackKey(account, `${endpoint}/state`), next);
      qc.setQueryData<{ post: Post }>(feedbackKey(account, endpoint), (old) => old && { post: { ...old.post, voteCount: next.voteCount } });
      const reconcile = (item: Post) => (item.id === id ? { ...item, voteCount: next.voteCount } : item);
      qc.setQueriesData<InfiniteData<BoardPage>>(
        { predicate: ({ queryKey }) => queryKey[0] === "feedback" && queryKey[1] === account && /^\/posts(?:\?|$)/.test(String(queryKey[2])) },
        (old) => old && { ...old, pages: old.pages.map((page) => ({ ...page, items: page.items.map(reconcile) })) },
      );
      qc.setQueryData<Roadmap>(
        feedbackKey(account, "/roadmap"),
        (old) => old && { columns: old.columns.map((column) => ({ ...column, items: column.items.map(reconcile) })) },
      );
      if (what === "follow") void qc.invalidateQueries({ queryKey: feedbackKey(account, "/following") });
    },
  });
  const items = discussionItems(comments.data?.pages, comments.isError);
  async function copy() {
    const url = new URL(feedbackItemPath(base, id), window.location.origin).href;
    setCopied((await copyText(url)) ? "success" : "failure");
  }
  function posted(result: CommentResult) {
    if (result.state === "published") {
      void qc.invalidateQueries({ queryKey: feedbackKey(account, `${endpoint}/comments`) });
    }
  }
  return (
    <>
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 ${feedbackMuted}`}>
        <span>{post.board.name}</span>
        {post.status && <StatusBadge label={post.status.name} />}
        {post.tags.map((tag) => (
          <span key={tag.id} className="rounded bg-neutral-100 px-2 py-0.5 dark:bg-neutral-800">
            {tag.name}
          </span>
        ))}
        {post.authorName && <span>{post.authorName}</span>}
        <FeedbackDate value={post.createdAt} />
        {post.eta && (
          <span>
            {t("feedback.eta")} <FeedbackDate value={post.eta} />
          </span>
        )}
      </div>
      <FeedbackBody value={post.body} />
      <div className="flex flex-wrap items-center gap-2">
        {canWrite && current ? (
          <>
            <Button
              type="button"
              variant="ghost"
              className={`${actionButton} ${current.voted ? selected : ""}`}
              aria-pressed={current.voted}
              disabled={update.isPending}
              onClick={() => update.mutate({ what: "vote", active: !current.voted })}
            >
              <ChevronUp size={16} aria-hidden />
              {t(current.voted ? "feedback.unvote" : "feedback.vote")} <span className="tabular-nums">{count.toLocaleString(intlLocale())}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={`${actionButton} ${current.following ? selected : ""}`}
              aria-pressed={current.following}
              disabled={update.isPending}
              onClick={() => update.mutate({ what: "follow", active: !current.following })}
            >
              <Bell size={16} aria-hidden />
              {t(current.following ? "feedback.unfollow" : "feedback.follow")}
            </Button>
          </>
        ) : (
          <span className={feedbackMuted}>{t("feedback.votes", { count: count.toLocaleString(intlLocale()) })}</span>
        )}
        <Button type="button" variant="ghost" className={actionButton} onClick={() => void copy()}>
          <Link2 size={16} aria-hidden />
          {t("feedback.copyLink")}
        </Button>
      </div>
      {copied && (
        <p className={feedbackMuted} role="status">
          {t(copied === "success" ? "feedback.linkCopied" : "feedback.copyFailed")}
        </p>
      )}
      {canWrite && !current && <PageStatus query={state} />}
      <FeedbackError error={update.error} />
      <section className="space-y-4 border-t border-neutral-200 pt-4 dark:border-neutral-800" aria-label={t("feedback.discussion")}>
        <h3 className="font-semibold">{t("feedback.discussion")}</h3>
        {comments.isSuccess && !items.length && <p className={feedbackMuted}>{t("feedback.noComments")}</p>}
        <ol className="space-y-3">
          {commentOrder(items).map(({ comment, nested }) => (
            <li
              key={comment.id}
              className={`space-y-2 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800 ${nested ? "ml-4 border-l-2 sm:ml-8" : ""}`}
            >
              <div className={`flex flex-wrap items-center gap-x-2 ${feedbackMuted}`}>
                <strong className="wrap-anywhere">{comment.authorName || t("feedback.anonymous")}</strong>
                <FeedbackDate value={comment.createdAt} />
              </div>
              <FeedbackBody value={comment.body} />
              {canWrite &&
                account &&
                !post.commentsLocked &&
                (reply === comment.id ? (
                  <CommentForm key={comment.id} endpoint={endpoint} parentId={comment.id} cancel={() => setReply(null)} posted={posted} />
                ) : (
                  <Button type="button" variant="ghost" onClick={() => setReply(comment.id)}>
                    {t("feedback.reply")}
                  </Button>
                ))}
            </li>
          ))}
        </ol>
        <PageStatus query={comments} />
        {post.commentsLocked ? (
          <p className={`flex items-center gap-2 ${feedbackMuted}`}>
            <LockKeyhole size={15} aria-hidden />
            {t("feedback.commentsLocked")}
          </p>
        ) : canWrite && account ? (
          <CommentForm endpoint={endpoint} posted={posted} />
        ) : (
          !account && <Participation session={session} />
        )}
      </section>
    </>
  );
}

/** Server Markdown stays inert, including HTML, links and remote images. Preserve line breaks. */
export function FeedbackBody({ value }: { value: string }) {
  return <p className="text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">{value}</p>;
}

/** Keep parents with their replies, including across response pages. Malformed cycles still appear exactly once. */
export function commentOrder(items: Comment[]) {
  const ids = new Set(items.map(({ id }) => id));
  const children = new Map<string, Comment[]>();
  for (const comment of items) {
    if (!comment.parentId || !ids.has(comment.parentId)) continue;
    const group = children.get(comment.parentId) ?? [];
    group.push(comment);
    children.set(comment.parentId, group);
  }
  const seen = new Set<string>();
  const result: { comment: Comment; nested: boolean }[] = [];
  for (const root of [...items.filter(({ parentId }) => !parentId || !ids.has(parentId)), ...items]) {
    const stack = [root];
    while (stack.length) {
      const comment = stack.pop()!;
      if (seen.has(comment.id)) continue;
      seen.add(comment.id);
      result.push({ comment, nested: comment !== root });
      const replies = children.get(comment.id) ?? [];
      for (let i = replies.length - 1; i >= 0; i--) stack.push(replies[i]!);
    }
  }
  return result;
}

function CommentForm({
  endpoint,
  parentId,
  cancel,
  posted,
}: {
  endpoint: string;
  parentId?: string;
  cancel?: () => void;
  posted: (value: CommentResult) => void;
}) {
  const access = useContext(FeedbackAccessContext);
  const [body, setBody] = useState("");
  const [key, setKey] = useState<string>();
  const [message, setMessage] = useState<"pending" | "published">();
  const save = useMutation({
    mutationFn: ({ key, body }: { key: string; body: string }) =>
      feedbackAccountRequest<CommentResult>(access, `${endpoint}/comments`, {
        method: "POST",
        key,
        body: { body, parentId },
      }),
  });
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!body.trim() || save.isPending) return;
        const requestKey = key ?? randomId();
        setKey(requestKey);
        setMessage(undefined);
        save.mutate(
          { key: requestKey, body: body.trim() },
          {
            onSuccess: (value) => {
              setBody("");
              setKey(undefined);
              setMessage(value.state);
              posted(value);
            },
          },
        );
      }}
    >
      <FeedbackTextArea
        label={t(parentId ? "feedback.reply" : "feedback.comment")}
        value={body}
        rows={3}
        maxLength={4000}
        required
        disabled={save.isPending}
        onChange={(e) => {
          setBody(e.target.value);
          setKey(undefined);
          setMessage(undefined);
          save.reset();
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={save.isPending || !body.trim()}>
          {t(parentId ? "feedback.sendReply" : "feedback.sendComment")}
        </Button>
        {cancel && (
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={cancel}>
            {t("common.cancel")}
          </Button>
        )}
      </div>
      {save.isPending && (
        <p role="status" className={feedbackMuted}>
          {t("feedback.saving")}
        </p>
      )}
      {message && (
        <p role="status" className={feedbackMuted}>
          {t(message === "pending" ? "feedback.commentPending" : "feedback.commentPosted")}
        </p>
      )}
      <FeedbackError error={save.error} />
    </form>
  );
}
