import Whiteboard from "../surface/whiteboard/WhiteboardSurface";
import type { SurfaceProps } from "./registry";
import { SyncedPage, SyncedSurface } from "./SyncedSurface";

export default function WhiteboardSurface({ page }: SurfaceProps) {
  return (
    <SyncedSurface page={page} type="whiteboard">
      {(store) => (
        <SyncedPage page={page} store={store}>
          {(canEdit) => <Whiteboard pageId={page.id} workspaceId={page.workspaceId} store={store} canEdit={canEdit} />}
        </SyncedPage>
      )}
    </SyncedSurface>
  );
}
