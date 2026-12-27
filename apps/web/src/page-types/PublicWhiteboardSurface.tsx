import Whiteboard from "../surface/whiteboard/WhiteboardSurface";
import { PublicFrame } from "./PublicFrame";
import { PublicSyncedSurface } from "./PublicSyncedSurface";
import type { PublicSurfaceProps } from "./registry";

export default function PublicWhiteboardSurface({ page, token }: PublicSurfaceProps) {
  return (
    <PublicFrame data-public-whiteboard>
      <PublicSyncedSurface page={page} token={token} type="whiteboard">
        {(store) => <Whiteboard pageId={store.pageId} store={store} canEdit={false} publicView />}
      </PublicSyncedSurface>
    </PublicFrame>
  );
}
