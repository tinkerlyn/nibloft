import { Fragment, useState, useSyncExternalStore, type ReactNode } from "react";
import { atLeast, t } from "@nibloft/shared";
import { downloadBlob } from "../lib/dom";
import { useSession } from "../lib/session";
import { useSurfaceStatus } from "../surface/store";
import { surfaceKey } from "../surface/sync/browser-sync";
import { heldInMemory } from "../surface/sync/storage";
import { useSurfaceStore } from "../surface/sync/useSurfaceStore";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import { Opening } from "./Opening";
import { SurfaceFrame } from "./SurfaceFrame";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import type { SurfaceProps } from "./registry";

/** A Notebook's or Whiteboard's store, and the frame while it opens. A new one for another page or account. */
export function SyncedSurface({
  page,
  type,
  children,
}: SurfaceProps & { type: "notebook" | "whiteboard"; children: (store: SyncedSurfaceStore) => ReactNode }) {
  const { user } = useSession();
  const store = useSurfaceStore(page.id, { type, accountId: user?.id, workspaceId: page.workspaceId, readOnly: !atLeast(page.role, "editor") || page.locked });
  return store ? (
    <Fragment key={`${user?.id}:${page.id}`}>{children(store)}</Fragment>
  ) : (
    <SurfaceFrame page={page}>
      <Opening type={type} />
    </SurfaceFrame>
  );
}

/** The canvas in the page frame, with the save, recovery and failure states of a synced surface. */
export function SyncedPage({
  page,
  store,
  above,
  children,
}: SurfaceProps & { store: SyncedSurfaceStore; above?: ReactNode; children: (canEdit: boolean) => ReactNode }) {
  const { user } = useSession();
  const status = useSurfaceStatus(store);
  const recovery = <SurfaceRecovery store={store} />;
  // A whiteboard comes together with what is on it, not empty first. (A notebook reads its sheets as they are shown.)
  const read = useSyncExternalStore(store.subscribe, () => store.getScopes().every((scope) => scope.deletedAt || store.isScopeLoaded(scope.id)));
  const [opened, setOpened] = useState(false);
  const ready = store.isReady() && (opened || read || page.pageType !== "whiteboard");
  if (ready && !opened) setOpened(true);
  // Not `state`: for someone who only reads, that is "readOnly" with and without a connection. After a rollback the
  // content is read again, and is still on its way.
  const unavailable = !!status.disconnected || (!!status.error && status.error !== "rollback");
  if (status.error === "access" || status.error === "session") return <SurfaceUnavailable store={store}>{recovery}</SurfaceUnavailable>;

  const canEdit = !!status.canEdit && atLeast(page.role, "editor") && !page.locked;
  // A page opened to read keeps nothing on the device either (useSurfaceStore), but it has nothing to lose: unless it
  // was edited in this tab before it was locked.
  const volatile = status.durable === false && (canEdit || heldInMemory(surfaceKey(user?.id, page.id)));
  const message =
    status.error === "rollback"
      ? t("surfaceSync.rollback")
      : status.error === "rate_limit" && ready
        ? t("surfaceSync.rateLimited")
        : status.error === "server" && ready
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
          {(message || volatile || !!status.recovery) && (
            // With no bar of tools above it, the notice keeps the corner free for the button that leaves focus mode.
            <div
              className={`shrink-0 border-b border-neutral-200 px-3 py-1 text-xs text-neutral-500 dark:border-neutral-800${above ? "" : " [[data-surface-focused]_&]:pr-12"}`}
            >
              {message && <p role="status">{message}</p>}
              {volatile && <p role="alert">{t("surfaceSync.volatile")}</p>}
              {recovery}
            </div>
          )}
        </>
      }
    >
      {status.error === "version" ? (
        <UnsupportedSurface />
      ) : (
        <Opening type={page.pageType} ready={ready || unavailable}>
          {ready ? children(canEdit) : <SurfaceUnavailable store={store} />}
        </Opening>
      )}
    </SurfaceFrame>
  );
}

function SurfaceUnavailable({ store, children }: { store: SyncedSurfaceStore; children?: ReactNode }) {
  const { error } = useSurfaceStatus(store);
  const message =
    error === "session"
      ? t("error.unauthorized")
      : error === "access"
        ? t("page.notFound")
        : error === "rate_limit"
          ? t("surfaceSync.rateLimited")
          : error === "server"
            ? t("surfaceSync.error")
            : t("offline.unavailable");
  return (
    <SurfaceStatus>
      <p>{message}</p>
      {error !== "session" && (
        <button type="button" className="mt-2 underline" onClick={() => void store.refresh()}>
          {t("surfaceSync.retry")}
        </button>
      )}
      {children}
    </SurfaceStatus>
  );
}

function SurfaceRecovery({ store }: { store: SyncedSurfaceStore }) {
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
