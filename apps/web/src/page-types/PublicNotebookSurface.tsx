import { t } from "@nibloft/shared";
import Notebook from "../surface/notebook/NotebookSurface";
import { useSurfaceStatus } from "../surface/store";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import { useSurfaceStore } from "../surface/sync/useSurfaceStore";
import type { PublicSurfaceProps } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";

export default function PublicNotebookSurface({ page, token }: PublicSurfaceProps) {
  const store = useSurfaceStore(page.id, { type: "notebook", publicToken: token });
  return (
    <div className="flex h-[min(80dvh,64rem)] flex-col overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800" data-public-notebook>
      {store ? <PublicNotebookBody store={store} /> : <SurfaceStatus loading>{t("notebook.loading")}</SurfaceStatus>}
    </div>
  );
}

function PublicNotebookBody({ store }: { store: SyncedSurfaceStore }) {
  const status = useSurfaceStatus(store);
  if (status.error === "version") return <UnsupportedSurface />;
  if (store.isReady()) return <Notebook pageId={store.pageId} store={store} canEdit={false} publicView />;
  const error =
    status.error === "access"
      ? t("public.unavailable")
      : status.error === "rate_limit"
        ? t("surfaceSync.rateLimited")
        : status.error === "server"
          ? t("surfaceSync.error")
          : status.disconnected
            ? t("offline.unavailable")
            : null;
  return <SurfaceStatus loading={!error}>{error ?? t("notebook.loading")}</SurfaceStatus>;
}
