import { useState } from "react";
import { t } from "@nibloft/shared";
import Notebook from "../surface/notebook/NotebookSurface";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import type { SurfaceProps } from "./registry";
import { SyncedPage, SyncedSurface } from "./SyncedSurface";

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
