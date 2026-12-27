import { t } from "@nibloft/shared";
import Whiteboard from "../surface/whiteboard/WhiteboardSurface";
import { SyncedPage, SyncedSurface } from "./NotebookSurface";
import type { SurfaceProps } from "./registry";

export default function WhiteboardSurface({ page }: SurfaceProps) {
  const loading = t("whiteboard.loading");
  return (
    <SyncedSurface page={page} type="whiteboard" loading={loading}>
      {(store) => (
        <SyncedPage page={page} store={store} loading={loading}>
          {(canEdit) => <Whiteboard pageId={page.id} workspaceId={page.workspaceId} store={store} canEdit={canEdit} />}
        </SyncedPage>
      )}
    </SyncedSurface>
  );
}
