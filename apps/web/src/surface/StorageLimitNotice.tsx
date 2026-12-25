import { useState } from "react";
import { t } from "@nibloft/shared";
import { YourStorage } from "../components/YourStorage";
import { checkStorageRetry } from "../lib/api";
import { useStorageLimitMessage } from "../lib/client-policy";
import type { SurfaceStatus, SurfaceStore } from "./store";

/** Only when the person asks. The store then checks the page itself before it queues the drawings again. */
export async function retryRefusedDrawings(store: SurfaceStore, workspaceId?: string) {
  if (!store.retryStorageRefusals) return;
  if (workspaceId) await checkStorageRetry(workspaceId, true);
  await store.retryStorageRefusals();
}

export function StorageLimitNotice({ store, status, workspaceId }: { store: SurfaceStore; status: SurfaceStatus; workspaceId?: string }) {
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  const message = useStorageLimitMessage(workspaceId, status.storageReason);
  if (!status.storageRefused) return null;

  async function act(action: () => Promise<void>) {
    setWorking(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="shrink-0 border-b border-neutral-200 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900 print:hidden">
      <p role="status">{message}</p>
      {failed && <p role="alert">{t("surfaceSync.error")}</p>}
      <YourStorage workspaceId={workspaceId} layout="details" />
      <div className="mt-1 flex flex-wrap gap-x-4">
        <button
          type="button"
          className="min-h-8 underline disabled:opacity-50"
          disabled={working || !status.canRetryStorage}
          onClick={() => void act(() => retryRefusedDrawings(store, workspaceId))}
        >
          {t("surfaceSync.retry")}
        </button>
        <button
          type="button"
          className="min-h-8 underline disabled:opacity-50"
          disabled={working}
          onClick={() => {
            if (store.discardStorageRefusals && window.confirm(t("surfaceSync.confirmDiscard"))) void act(store.discardStorageRefusals);
          }}
        >
          {t("surfaceSync.discard")}
        </button>
      </div>
    </div>
  );
}
