import { useState } from "react";
import { Download, RefreshCw, X } from "lucide-react";
import { intlLocale, t, type DesktopUpdateState } from "@nibloft/shared";
import { dismissDesktopUpdate, installDesktopUpdate, useDesktopUpdate, useDesktopUpdateDismissed } from "../lib/desktop";

export type DesktopUpdateNotice =
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "downloaded"; version: string }
  | { kind: "manual"; version: string; downloadUrl: string };

/**
 * What the desktop app's update state shows in the sidebar, or null for nothing: only an update on its way, ready or to
 * fetch by hand. A dismissed hand-made download stays hidden; errors are the desktop app's business, not this page's.
 */
export function desktopUpdateNotice(state: DesktopUpdateState | undefined, dismissed: boolean): DesktopUpdateNotice | null {
  const version = state?.availableVersion;
  if (!state || !version) return null;
  switch (state.status) {
    case "available":
    case "downloading":
      return { kind: "downloading", version, percent: state.status === "downloading" ? state.downloadPercent : null };
    case "downloaded":
      return { kind: "downloaded", version };
    case "manual":
      return state.downloadUrl && !dismissed ? { kind: "manual", version, downloadUrl: state.downloadUrl } : null;
    default:
      return null;
  }
}

const action =
  "inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md bg-neutral-900 px-2.5 py-1 text-left text-xs font-medium text-white outline-none hover:bg-neutral-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200 touch:min-h-11";

/** The notice itself, for a given state. */
export function DesktopUpdateNoticeView({
  notice,
  busy = false,
  failed = false,
  restart,
  dismiss,
}: {
  notice: DesktopUpdateNotice;
  busy?: boolean;
  failed?: boolean;
  restart: () => void;
  dismiss: () => void;
}) {
  const version = { version: notice.version };
  const percent = notice.kind === "downloading" && notice.percent !== null ? new Intl.NumberFormat(intlLocale(), { style: "percent" }).format(notice.percent / 100) : null;
  return (
    <div className="mx-2 mb-2 rounded-lg border border-neutral-200 bg-white p-2.5 text-xs dark:border-neutral-800 dark:bg-neutral-900" role="status" data-desktop-update={notice.kind}>
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-neutral-700 dark:text-neutral-300">
          {notice.kind === "downloading" ? t("update.desktopDownloading", version) : notice.kind === "downloaded" ? t("update.desktopReady", version) : t("update.available", version)}
          {percent && <span className="ml-1 text-neutral-500 tabular-nums">{percent}</span>}
        </p>
        {notice.kind === "manual" && (
          <button
            type="button"
            onClick={dismiss}
            title={t("update.dismiss")}
            aria-label={t("update.dismiss")}
            className="-mt-1 -mr-1 flex size-7 shrink-0 items-center justify-center rounded-md text-neutral-500 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 touch:size-11"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {notice.kind === "downloaded" && (
        <button type="button" onClick={restart} disabled={busy} className={`${action} mt-2`}>
          <RefreshCw size={13} className={busy ? "animate-spin" : ""} /> {t("update.desktopRestart")}
        </button>
      )}
      {notice.kind === "manual" && (
        <a href={notice.downloadUrl} target="_blank" rel="noreferrer" className={`${action} mt-2`}>
          <Download size={13} /> {t("update.desktopDownload")}
        </a>
      )}
      {failed && <p className="mt-1.5 text-red-600 dark:text-red-400">{t("update.desktopRestartFailed")}</p>}
    </div>
  );
}

/** In the sidebar of the desktop app: its own update, which it downloads by itself, and the button to restart into it. */
export function DesktopUpdateNotice() {
  const state = useDesktopUpdate();
  const dismissed = useDesktopUpdateDismissed(state?.availableVersion ?? undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const notice = desktopUpdateNotice(state, dismissed);
  if (!notice) return null;

  async function restart() {
    setBusy(true);
    setFailed(false);
    try {
      await installDesktopUpdate();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return <DesktopUpdateNoticeView notice={notice} busy={busy} failed={failed} restart={() => void restart()} dismiss={() => dismissDesktopUpdate(notice.version)} />;
}
