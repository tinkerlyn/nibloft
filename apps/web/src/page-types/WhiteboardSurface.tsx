import { atLeast, t } from "@nibloft/shared";
import { useSession } from "../lib/session";
import { useSurfaceStatus } from "../surface/store";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import { useSurfaceStore } from "../surface/sync/useSurfaceStore";
import Whiteboard from "../surface/whiteboard/WhiteboardSurface";
import { NotebookRecovery, NotebookUnavailable } from "./NotebookSurface";
import { SurfaceFrame } from "./SurfaceFrame";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import type { SurfaceProps } from "./registry";

export default function WhiteboardSurface({ page }: SurfaceProps) {
  const { user } = useSession();
  const store = useSurfaceStore(page.id, { type: "whiteboard", accountId: user?.id, workspaceId: page.workspaceId, readOnly: !atLeast(page.role, "editor") || page.locked });
  return store ? (
    <WhiteboardPage key={`${user?.id}:${page.id}`} page={page} store={store} />
  ) : (
    <SurfaceFrame page={page}>
      <SurfaceStatus loading>{t("whiteboard.loading")}</SurfaceStatus>
    </SurfaceFrame>
  );
}

/** The board in the page frame, with the same save, recovery and failure states as a Notebook. */
function WhiteboardPage({ page, store }: SurfaceProps & { store: SyncedSurfaceStore }) {
  const status = useSurfaceStatus(store);
  const recovery = <NotebookRecovery store={store} />;
  if (status.error === "access" || status.error === "session") {
    return (
      <NotebookUnavailable store={store} loading={t("whiteboard.loading")}>
        {recovery}
      </NotebookUnavailable>
    );
  }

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
        (message || status.durable === false || !!status.recovery) && (
          <div className="shrink-0 border-b border-neutral-200 px-3 py-1 text-xs text-neutral-500 dark:border-neutral-800 [[data-surface-focused]_&]:pr-12">
            {message && <p role="status">{message}</p>}
            {status.durable === false && <p role="alert">{t("surfaceSync.volatile")}</p>}
            {recovery}
          </div>
        )
      }
    >
      {status.error === "version" ? (
        <UnsupportedSurface />
      ) : store.isReady() ? (
        <Whiteboard pageId={page.id} workspaceId={page.workspaceId} store={store} canEdit={canEdit} />
      ) : (
        <NotebookUnavailable store={store} loading={t("whiteboard.loading")} />
      )}
    </SurfaceFrame>
  );
}
