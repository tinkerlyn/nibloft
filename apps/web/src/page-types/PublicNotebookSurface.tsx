import Notebook from "../surface/notebook/NotebookSurface";
import { PublicFrame } from "./PublicFrame";
import { PublicSyncedSurface } from "./PublicSyncedSurface";
import type { PublicSurfaceProps } from "./registry";

export default function PublicNotebookSurface({ page, token }: PublicSurfaceProps) {
  return (
    <PublicFrame data-public-notebook>
      <PublicSyncedSurface page={page} token={token} type="notebook">
        {(store) => <Notebook pageId={store.pageId} store={store} canEdit={false} publicView />}
      </PublicSyncedSurface>
    </PublicFrame>
  );
}
