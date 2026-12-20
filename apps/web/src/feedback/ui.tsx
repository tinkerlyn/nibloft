import { useId, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { X } from "lucide-react";
import { intlLocale, t } from "@nibloft/shared";
import { Button } from "../components/ui";
import { ApiError } from "../lib/api";

export const feedbackLink = "rounded-sm underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-blue-500";
export const feedbackPanel = "rounded-xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900";
export const feedbackMuted = "text-sm text-neutral-600 dark:text-neutral-400";

export function FeedbackDialog({ title, children, close, locked }: { title: string; children: ReactNode; close: () => void; locked?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className={`fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto overscroll-contain p-0 text-inherit shadow-xl backdrop:bg-black/40 ${feedbackPanel}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!locked) close();
      }}
    >
      <header className="sticky top-0 z-10 flex min-h-14 items-center justify-between gap-3 border-b border-neutral-200 bg-white px-4 dark:border-neutral-800 dark:bg-neutral-900 sm:px-6">
        <h2 id={titleId} className="min-w-0 py-2 text-lg font-semibold wrap-anywhere">
          {title}
        </h2>
        <Button type="button" variant="ghost" onClick={close} disabled={locked} className="size-11 shrink-0 p-0" aria-label={t("common.close")} autoFocus>
          <X size={20} aria-hidden />
        </Button>
      </header>
      <div className="space-y-5 px-4 py-5 sm:px-6">{children}</div>
    </dialog>
  );
}

export function FeedbackTextArea({ label, className = "", ...props }: ComponentProps<"textarea"> & { label: string }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{label}</span>
      <textarea
        className={`block w-full resize-y rounded-md border border-neutral-300 bg-white px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-neutral-400 dark:border-neutral-700 dark:bg-neutral-800 sm:text-sm ${className}`}
        {...props}
      />
    </label>
  );
}

function feedbackErrorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return t("feedback.unavailable");
  if (error.code === "email_verification_required") return t("feedback.verifyEmail");
  switch (error.status) {
    case 401:
      return t("feedback.sessionRequired");
    case 403:
    case 404:
      return t("feedback.unavailableItem");
    case 409:
      return t("feedback.conflict");
    case 413:
    case 415:
      return t("feedback.fileRejected");
    case 429:
      return t("feedback.rateLimited");
    default:
      return t(error.status >= 400 && error.status < 500 ? "feedback.invalidInput" : "feedback.unavailable");
  }
}

export function FeedbackError({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  return (
    <div className="space-y-2">
      <p className="text-sm text-red-700 dark:text-red-300" role="alert">
        {feedbackErrorMessage(error)}
      </p>
      {retry && (
        <Button type="button" variant="ghost" className="border border-neutral-300 dark:border-neutral-700" onClick={retry}>
          {t("feedback.retry")}
        </Button>
      )}
    </div>
  );
}

export function FeedbackDate({ value }: { value: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={value}>{new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium" }).format(date)}</time>;
}
