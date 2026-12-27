import { t } from "@nibloft/shared";
import Whiteboard from "../surface/whiteboard/WhiteboardSurface";
import type { SurfaceProps } from "./registry";
import { SyncedPage, SyncedSurface } from "./SyncedSurface";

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
