import { useEffect, useRef, useState } from "react";
import { dateTimeFormat, numberFormat, t } from "@nibloft/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useWorkspacePolicy } from "../lib/client-policy";

type Review = { status: "unconfigured" } | { status: "configured"; historyDays: number; startedAt: number; eligibleAt: number };
type Preview = {
  id: string;
  historyDays: number;
  cutoff: number;
  eligibleAt: number;
  expiresAt: number;
  versions: { id: string; pageId: string; createdAt: number }[];
  hasMore: boolean;
};

const when = (ms: number) => dateTimeFormat({ dateStyle: "medium", timeStyle: "medium" }).format(ms);
const howMany = (count: number) => numberFormat().format(count);

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "history_retention_review_required":
        return "historyRetention.reviewRequired";
      case "history_retention_preview_stale":
        return "historyRetention.previewStale";
      case "history_retention_grace_period":
        return "historyRetention.gracePeriod";
      case "offline":
        return "offline.unavailable";
    }
    if (error.status === 401 || error.status === 403 || error.status === 404) return "historyRetention.unavailable";
  }
  return "historyRetention.requestFailed";
}

/** For the owner of a space whose history has a limit: without one there is nothing to review. */
export function HistoryRetentionSettings({ workspaceId }: { workspaceId: string }) {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/history-retention`;
  const queryClient = useQueryClient();
  const [review, setReview] = useState<Review | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [removed, setRemoved] = useState<number | null>(null);
  const [error, setError] = useState<ReturnType<typeof failure> | "historyRetention.applyUnknown" | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const limited = useWorkspacePolicy(workspaceId)?.limits.historyDays !== undefined;
  useEffect(() => () => inFlight.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>, applying = false) {
    if (inFlight.current) return;
    const request = new AbortController();
    inFlight.current = request;
    setBusy(true);
    setError(null);
    setRemoved(null);
    setPreview(null);
    try {
      await action(request.signal);
    } catch (err) {
      if (request.signal.aborted) return;
      const code = failure(err);
      setError(applying && (code === "historyRetention.requestFailed" || code === "offline.unavailable") ? "historyRetention.applyUnknown" : code);
      if (code === "historyRetention.reviewRequired" || code === "historyRetention.previewStale" || code === "historyRetention.unavailable") setReview(null);
    } finally {
      inFlight.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  const begin = () =>
    run(async (signal) => {
      const result = await api<Review>(`${path}/review`, { method: "POST", signal });
      if (!signal.aborted) setReview(result);
    });

  const requestPreview = () =>
    run(async (signal) => {
      const result = await api<Preview>(`${path}/preview`, { method: "POST", signal });
      if (signal.aborted) return;
      // Another owner session can reopen the review after a policy or grace change.
      if (review?.status !== "configured" || review.eligibleAt !== result.eligibleAt || review.historyDays !== result.historyDays) {
        setReview(null);
        setError("historyRetention.reviewRequired");
        return;
      }
      setPreview(result);
    });

  const apply = (batch: Preview) =>
    run(async (signal) => {
      const result = await api<{ removed: number }>(`${path}/apply`, { method: "POST", body: { previewId: batch.id, confirmed: true }, signal });
      if (!signal.aborted) {
        setRemoved(result.removed);
        const pages = new Set(batch.versions.map(({ pageId }) => pageId));
        void queryClient.invalidateQueries({
          predicate: ({ queryKey }) => queryKey.length === 2 && queryKey[0] === "history" && pages.has(String(queryKey[1])),
        });
      }
    }, true);

  if (!limited && !review && !error) return null;
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{t("historyRetention.title")}</h2>
      <p className="text-sm text-neutral-500">{t("historyRetention.intro")}</p>
      {review?.status === "unconfigured" && <p role="status">{t("historyRetention.unconfigured")}</p>}
      {review?.status === "configured" && (
        <div className="space-y-1 text-sm" role="status">
          <p>{t("historyRetention.limit", { count: review.historyDays, days: howMany(review.historyDays) })}</p>
          <p>{t("historyRetention.graceDates", { start: when(review.startedAt), end: when(review.eligibleAt) })}</p>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {t(error)}
        </p>
      )}
      {removed !== null && <p role="status">{t("historyRetention.removed", { count: removed, total: howMany(removed) })}</p>}
      {busy && (
        <p role="status" className="text-sm text-neutral-500">
          {t("common.loading")}
        </p>
      )}
      {review?.status === "configured" ? (
        <Button type="button" onClick={requestPreview} disabled={busy}>
          {t("historyRetention.preview")}
        </Button>
      ) : (
        <Button type="button" onClick={begin} disabled={busy}>
          {t("historyRetention.begin")}
        </Button>
      )}
      {preview && <HistoryRetentionBatch key={preview.id} preview={preview} onApprove={apply} />}
    </section>
  );
}

export function HistoryRetentionBatch({ preview, onApprove }: { preview: Preview; onApprove: (preview: Preview) => void }) {
  const [now, setNow] = useState(Date.now);
  const [confirmed, setConfirmed] = useState(false);
  const expired = now >= preview.expiresAt;
  const grace = now < preview.eligibleAt;
  const deadline = grace ? Math.min(preview.eligibleAt, preview.expiresAt) : preview.expiresAt;
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);

  const count = preview.versions.length;
  return (
    <div className="space-y-3 rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-800">
      <h3 className="font-semibold">{t("historyRetention.batch", { count, total: howMany(count) })}</h3>
      <p>{t("historyRetention.cutoff", { date: when(preview.cutoff) })}</p>
      <p>{t("historyRetention.expiry", { date: when(preview.expiresAt) })}</p>
      {preview.hasMore && <p>{t("historyRetention.more")}</p>}
      {count > 0 && (
        <ul className="max-h-64 divide-y divide-neutral-200 overflow-auto rounded-md border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
          {preview.versions.map(({ id, pageId, createdAt }) => (
            <li key={id} className="space-y-1 px-3 py-2">
              <time dateTime={new Date(createdAt).toISOString()} className="font-medium">
                {when(createdAt)}
              </time>
              <div className="break-all text-xs text-neutral-500">{t("historyRetention.pageId", { id: pageId })}</div>
              <div className="break-all text-xs text-neutral-500">{t("historyRetention.versionId", { id })}</div>
            </li>
          ))}
        </ul>
      )}
      {expired ? (
        <p role="status">{t("historyRetention.expired")}</p>
      ) : grace ? (
        <p role="status">{t("historyRetention.gracePeriod")}</p>
      ) : (
        count > 0 && (
          <div className="space-y-2">
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
              {t("historyRetention.confirm")}
            </label>
            <Button
              type="button"
              variant="danger"
              disabled={!confirmed}
              onClick={() => {
                const time = Date.now();
                if (confirmed && time >= preview.eligibleAt && time < preview.expiresAt) onApprove(preview);
                else setNow(time);
              }}
            >
              {t("historyRetention.apply")}
            </Button>
          </div>
        )
      )}
    </div>
  );
}
