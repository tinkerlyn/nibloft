import { useContext } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { intlLocale, t } from "@nibloft/shared";
import { Button } from "../components/ui";
import {
  type Notification,
  type Page,
  type Post,
  type Preferences,
  type Submission,
  downloadFeedbackFile,
  FeedbackAccessContext,
  feedbackAccessDenied,
  feedbackItemPath,
  feedbackKey,
  feedbackAccountRequest,
  notificationEndpoint,
  useFeedbackPages,
  useFeedbackQuery,
} from "./api";
import { FeedbackBody } from "./FeedbackDetail";
import { type PostListProps, PageStatus, PostList, StatusBadge, uniqueById } from "./lists";
import { FeedbackDate, FeedbackDialog, FeedbackError, feedbackLink, feedbackMuted, feedbackPanel } from "./ui";

type AccountSection = "mine" | "following" | "notifications" | "preferences";

export function FeedbackAccount({ account, section, ...links }: PostListProps & { account: string; section: AccountSection }) {
  if (section === "mine") return <Submissions account={account} />;
  if (section === "following") return <Following account={account} {...links} />;
  if (section === "notifications") return <Inbox account={account} {...links} />;
  return <FeedbackPreferences account={account} />;
}

const submissionStatus = { pending: "feedback.submissionPending", published: "feedback.submissionPublished", closed: "feedback.submissionClosed" } as const;

function Submissions({ account }: { account: string }) {
  const query = useFeedbackPages<Page<Submission>>(account, "/submissions");
  const items = feedbackAccessDenied(query.error) ? [] : uniqueById(query.data?.pages.flatMap((page) => page.items) ?? []);
  return (
    <section className="space-y-3" aria-label={t("feedback.mine")}>
      {query.isSuccess && !items.length && <p className={feedbackMuted}>{t("feedback.noSubmissions")}</p>}
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.id}>
            <Link
              to={`/feedback/mine/${encodeURIComponent(item.id)}`}
              state={{ feedbackBack: "/feedback/mine" }}
              className={`block space-y-1 p-3 hover:border-neutral-400 focus-visible:outline-blue-500 dark:hover:border-neutral-500 ${feedbackPanel}`}
            >
              <span className="block font-medium wrap-anywhere">{item.title}</span>
              <SubmissionMeta submission={item} />
            </Link>
          </li>
        ))}
      </ul>
      <PageStatus query={query} />
    </section>
  );
}

function SubmissionMeta({ submission }: { submission: Submission }) {
  const bug = submission.kind === "bug";
  return (
    <span className={`flex flex-wrap items-center gap-x-3 gap-y-1 ${feedbackMuted}`}>
      <span className="inline-flex items-center gap-1">
        {bug && <LockKeyhole size={13} aria-hidden />}
        {t(bug ? "feedback.private" : "feedback.feature")}
      </span>
      <StatusBadge label={t(submissionStatus[submission.state])} />
      <FeedbackDate value={submission.createdAt} />
    </span>
  );
}

export function PersonalSubmission({ account, id, onClose, submitted }: { account: string; id: string; onClose: () => void; submitted: boolean }) {
  const endpoint = `/submissions/${encodeURIComponent(id)}`;
  const query = useFeedbackQuery<{ submission: Submission }>(account, endpoint);
  const qc = useQueryClient();
  const access = useContext(FeedbackAccessContext);
  const retry = useMutation({
    mutationFn: () => feedbackAccountRequest<{ submission: Submission }>(access, `${endpoint}/retry`, { method: "POST" }),
    onSuccess: (acknowledged) => {
      qc.setQueryData(feedbackKey(account, endpoint), acknowledged);
      void qc.invalidateQueries({ queryKey: feedbackKey(account, "/submissions") });
    },
  });
  const download = useMutation({
    mutationFn: async (file: Submission["attachments"][number]) => {
      const blob = await downloadFeedbackFile(access, file.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  // Stop rendering any retained private answer as soon as the server denies a reread.
  const item = query.isError ? undefined : query.data?.submission;
  return (
    <FeedbackDialog title={item?.title ?? t("feedback.item")} close={onClose}>
      {submitted && (
        <p role="status" className={feedbackMuted}>
          {t("feedback.submitted")}
        </p>
      )}
      <PageStatus query={query} />
      {item && (
        <>
          <SubmissionMeta submission={item} />
          <FeedbackBody value={item.body} />
          {item.deliveryPending && (
            <Button type="button" variant="ghost" disabled={retry.isPending} onClick={() => retry.mutate()}>
              {t("feedback.retry")}
            </Button>
          )}
          {retry.isError && <FeedbackError error={retry.error} />}
          {item.kind === "feature" && item.state === "published" && item.postId && (
            <Link className={feedbackLink} to={feedbackItemPath("/feedback", item.postId)}>
              {t("feedback.publicDiscussion")}
            </Link>
          )}
          {item.kind === "bug" && item.attachments.length > 0 && (
            <section className="space-y-2" aria-label={t("feedback.attachments")}>
              <h3 className="text-sm font-medium">{t("feedback.attachments")}</h3>
              <ul className="space-y-2">
                {item.attachments.map((file) => (
                  <li key={file.id} className="text-sm wrap-anywhere">
                    <button className={feedbackLink} type="button" disabled={download.isPending} onClick={() => download.mutate(file)}>
                      {file.name}
                    </button>
                  </li>
                ))}
              </ul>
              <FeedbackError error={download.error} />
            </section>
          )}
        </>
      )}
    </FeedbackDialog>
  );
}

function Following({ account, ...links }: PostListProps & { account: string }) {
  const query = useFeedbackPages<Page<Post>>(account, "/following");
  const items = feedbackAccessDenied(query.error) ? [] : uniqueById(query.data?.pages.flatMap((page) => page.items) ?? []);
  return (
    <section className="space-y-4" aria-label={t("feedback.following")}>
      {query.isSuccess && !items.length && <p className={feedbackMuted}>{t("feedback.noFollowing")}</p>}
      {!query.isError && <PostList items={items} {...links} />}
      <PageStatus query={query} />
    </section>
  );
}

function Inbox({ account, postLink, postState }: PostListProps & { account: string }) {
  const query = useFeedbackPages<Page<Notification> & { unreadCount: number }>(account, "/notifications");
  const qc = useQueryClient();
  const access = useContext(FeedbackAccessContext);
  const items = feedbackAccessDenied(query.error) ? [] : uniqueById(query.data?.pages.flatMap((page) => page.items) ?? []);
  const unread = feedbackAccessDenied(query.error) ? 0 : (query.data?.pages[0]?.unreadCount ?? 0);
  const mark = useMutation({
    mutationFn: (id: string | null) =>
      id
        ? feedbackAccountRequest<void>(access, notificationEndpoint(id), { method: "PATCH", body: { read: true } })
        : feedbackAccountRequest<void>(access, "/notifications/read-all", { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: feedbackKey(account, "/notifications") }),
  });
  return (
    <section className="space-y-4" aria-label={t("feedback.inbox")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={feedbackMuted} aria-live="polite">
          {t("feedback.unreadCount", { count: unread.toLocaleString(intlLocale()) })}
        </span>
        <Button type="button" variant="ghost" disabled={!unread || mark.isPending || query.isError} onClick={() => mark.mutate(null)}>
          {t("feedback.readAll")}
        </Button>
      </div>
      {query.isSuccess && !items.length && <p className={feedbackMuted}>{t("feedback.noInbox")}</p>}
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.id} className={`flex flex-wrap items-center justify-between gap-2 p-3 ${feedbackPanel}`}>
            <div className="min-w-0 space-y-1">
              <Link className={`block text-sm font-medium wrap-anywhere ${feedbackLink}`} to={postLink(item.postId)} state={postState}>
                {item.title}
              </Link>
              <div className={`flex flex-wrap items-center gap-x-2 ${feedbackMuted}`}>
                <span>{t(item.kind === "status" ? "feedback.statusUpdates" : "feedback.replies")}</span>
                <FeedbackDate value={item.createdAt} />
                {!item.read && <StatusBadge label={t("feedback.unread")} />}
              </div>
            </div>
            {!item.read && (
              <Button type="button" variant="ghost" disabled={mark.isPending || query.isError} onClick={() => mark.mutate(item.id)}>
                {t("feedback.read")}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <FeedbackError error={mark.error} />
      <PageStatus query={query} />
    </section>
  );
}

function FeedbackPreferences({ account }: { account: string }) {
  const query = useFeedbackQuery<{ preferences: Preferences }>(account, "/preferences");
  const qc = useQueryClient();
  const access = useContext(FeedbackAccessContext);
  const update = useMutation({
    mutationFn: (patch: Partial<Preferences>) =>
      feedbackAccountRequest<{ preferences: Preferences }>(access, "/preferences", { method: "PATCH", body: patch }),
    onSuccess: async (value) => {
      await qc.cancelQueries({ queryKey: feedbackKey(account, "/preferences"), exact: true });
      qc.setQueryData(feedbackKey(account, "/preferences"), value);
    },
  });
  return (
    <section className="max-w-lg space-y-3" aria-label={t("feedback.preferences")}>
      <h2 className="font-semibold">{t("feedback.inApp")}</h2>
      <p className={feedbackMuted}>{t("feedback.preferenceHelp")}</p>
      {query.data && !query.isError && (
        <div className={`space-y-1 p-3 ${feedbackPanel}`}>
          {(["comments", "status"] as const).map((kind) => (
            <label key={kind} className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                disabled={update.isPending}
                checked={query.data.preferences[kind]}
                onChange={(e) => update.mutate({ [kind]: e.target.checked })}
              />
              {t(kind === "comments" ? "feedback.replies" : "feedback.statusUpdates")}
            </label>
          ))}
        </div>
      )}
      {update.isSuccess && (
        <p className={feedbackMuted} role="status">
          {t("feedback.preferencesSaved")}
        </p>
      )}
      <FeedbackError error={update.error} />
      <PageStatus query={query} />
    </section>
  );
}
