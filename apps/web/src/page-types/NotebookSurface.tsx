import { Fragment, useState, type ReactNode } from "react";
import { atLeast, t } from "@nibloft/shared";
import { downloadBlob } from "../lib/dom";
import { useSession } from "../lib/session";
import Notebook from "../surface/notebook/NotebookSurface";
import { useSurfaceStatus } from "../surface/store";
import { useSurfaceStore } from "../surface/sync/useSurfaceStore";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import { SurfaceFrame } from "./SurfaceFrame";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import type { SurfaceProps } from "./registry";

export default function NotebookSurface({ page }: SurfaceProps) {
  return (
    <SyncedSurface page={page} type="notebook" loading={t("notebook.loading")}>
      {(store) => <NotebookPage page={page} store={store} />}
    </SyncedSurface>
  );
}

function NotebookPage({ page, store }: SurfaceProps & { store: SyncedSurfaceStore }) {
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  return (
    <SyncedPage page={page} store={store} above={<div ref={setToolbar} />}>
      {(canEdit) => <Notebook pageId={page.id} workspaceId={page.workspaceId} store={store} canEdit={canEdit} toolbarSlot={toolbar} />}
    </SyncedPage>
  );
}

/** A Notebook's or Whiteboard's store, and the frame while it opens. A new one for another page or account. */
export function SyncedSurface({
  page,
  type,
  loading,
  children,
}: SurfaceProps & { type: "notebook" | "whiteboard"; loading: string; children: (store: SyncedSurfaceStore) => ReactNode }) {
  const { user } = useSession();
  const store = useSurfaceStore(page.id, { type, accountId: user?.id, workspaceId: page.workspaceId, readOnly: !atLeast(page.role, "editor") || page.locked });
  return store ? (
    <Fragment key={`${user?.id}:${page.id}`}>{children(store)}</Fragment>
  ) : (
    <SurfaceFrame page={page}>
      <SurfaceStatus loading>{loading}</SurfaceStatus>
    </SurfaceFrame>
  );
}

/** The canvas in the page frame, with the save, recovery and failure states of a synced surface. */
export function SyncedPage({
  page,
  store,
  loading,
  above,
  children,
}: SurfaceProps & { store: SyncedSurfaceStore; loading?: string; above?: ReactNode; children: (canEdit: boolean) => ReactNode }) {
  const status = useSurfaceStatus(store);
  const recovery = <NotebookRecovery store={store} />;
  if (status.error === "access" || status.error === "session")
    return (
      <NotebookUnavailable store={store} loading={loading}>
        {recovery}
      </NotebookUnavailable>
    );

  const canEdit = !!status.canEdit && atLeast(page.role, "editor") && !page.locked;
  const message =
    status.error === "rollback"
      ? t("surfaceSync.rollback")
      : status.error === "rate_limit" && store.isReady()
        ? t("surfaceSync.rateLimited")
        : status.error === "server" && store.isReady()
          ? t("surfaceSync.error")
          : status.readOnlyReason === "locked" && status.pending && status.durable
            ? t("surfaceSync.lockedPending")
            : status.readOnlyReason === "read_only_token"
              ? t("surfaceSync.readOnlyToken")
              : status.state === "offline" && status.pending && status.durable
                ? t("surfaceSync.onDevice")
                : null;

  return (
    <SurfaceFrame
      page={page}
      toolbar={
        <>
          {above}
          {(message || status.durable === false || !!status.recovery) && (
            // With no bar of tools above it, the notice keeps the corner free for the button that leaves focus mode.
            <div
              className={`shrink-0 border-b border-neutral-200 px-3 py-1 text-xs text-neutral-500 dark:border-neutral-800${above ? "" : " [[data-surface-focused]_&]:pr-12"}`}
            >
              {message && <p role="status">{message}</p>}
              {status.durable === false && <p role="alert">{t("surfaceSync.volatile")}</p>}
              {recovery}
            </div>
          )}
        </>
      }
    >
      {status.error === "version" ? <UnsupportedSurface /> : store.isReady() ? children(canEdit) : <NotebookUnavailable store={store} loading={loading} />}
    </SurfaceFrame>
  );
}

/** `loading`: what it says while nothing is wrong, for another kind of page than a notebook. */
export function NotebookUnavailable({
  store,
  loading = t("notebook.loading"),
  children,
}: {
  store: SyncedSurfaceStore;
  loading?: string;
  children?: React.ReactNode;
}) {
  const status = useSurfaceStatus(store);
  const unavailable = !!status.error || status.state === "offline";
  const message =
    status.error === "session"
      ? t("error.unauthorized")
      : status.error === "access"
        ? t("page.notFound")
        : status.error === "rate_limit"
          ? t("surfaceSync.rateLimited")
          : status.error === "server"
            ? t("surfaceSync.error")
            : status.state === "offline"
              ? t("offline.unavailable")
              : loading;
  return (
    <SurfaceStatus loading={!unavailable}>
      <p>{message}</p>
      {unavailable && status.error !== "session" && (
        <button type="button" className="mt-2 underline" onClick={() => void store.refresh()}>
          {t("surfaceSync.retry")}
        </button>
      )}
      {children}
    </SurfaceStatus>
  );
}

export function NotebookRecovery({ store }: { store: SyncedSurfaceStore }) {
  const status = useSurfaceStatus(store);
  const entries = store.getRecovery();
  const exportPending = status.durable === false && status.pending > 0;
  if (!status.recovery && !exportPending) return null;
  function download() {
    const recovery = store.recoveryExport(exportPending);
    if (!recovery.gestures.length) return;
    downloadBlob(new Blob([JSON.stringify(recovery, null, 2)], { type: "application/json" }), `nibloft-recovery-${store.pageId}.json`);
  }
  return (
    <details className="my-1">
      <summary className="cursor-pointer">{entries.length ? t("surfaceSync.review", { count: entries.length }) : t("surfaceSync.download")}</summary>
      <p className="my-1">{t("surfaceSync.reviewHelp")}</p>
      <ul className="my-1 max-h-32 overflow-auto">
        {entries.map((entry) => {
          const id = entry.operation.opId;
          const difference = store.compareRecovery(entry);
          return (
            <li key={id} className="flex items-center gap-2">
              <span>
                {t(
                  difference === "same"
                    ? "surfaceSync.same"
                    : difference === "changed"
                      ? "surfaceSync.missing"
                      : entry.uncertain
                        ? "surfaceSync.uncertain"
                        : entry.failure?.outcome === "conflict"
                          ? "surfaceSync.changed"
                          : "surfaceSync.recovered",
                )}
              </span>
              {status.canEdit && store.canRetryErase(id) && (
                <button
                  type="button"
                  className="underline"
                  onClick={() => {
                    if (window.confirm(t("surfaceSync.confirmErase"))) void store.retryErase(id);
                  }}
                >
                  {t("surfaceSync.retryErase")}
                </button>
              )}
              {status.canEdit && store.canReapply(id) && (
                <button
                  type="button"
                  className="underline"
                  onClick={() => {
                    if (window.confirm(t("surfaceSync.confirmReapply"))) void store.reapply(id);
                  }}
                >
                  {t("surfaceSync.reapply")}
                </button>
              )}
              {status.canEdit && store.canCopyRecovery(id) && (
                <button type="button" className="underline" onClick={() => void store.copyRecovery(id)}>
                  {t("surfaceSync.copy")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-3">
        <button type="button" className="underline" onClick={download}>
          {t("surfaceSync.download")}
        </button>
        {!!entries.length && (
          <button
            type="button"
            className="underline"
            onClick={() => {
              if (window.confirm(t("surfaceSync.confirmDiscard"))) void store.discardRecovery();
            }}
          >
            {t("surfaceSync.discard")}
          </button>
        )}
      </div>
    </details>
  );
}
