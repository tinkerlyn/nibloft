import { useState } from "react";
import { t } from "@nibloft/shared";
import type { SurfaceStatus, SurfaceStore } from "./store";

export function StorageLimitNotice({ store, status }: { store: SurfaceStore; status: SurfaceStatus }) {
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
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
      <p role="status">{t("policy.storageLimit")}</p>
      {failed && <p role="alert">{t("surfaceSync.error")}</p>}
      <div className="mt-1 flex flex-wrap gap-x-4">
        <button
          type="button"
          className="min-h-8 underline disabled:opacity-50"
          disabled={working || !status.canRetryStorage}
          onClick={() => store.retryStorageRefusals && void act(store.retryStorageRefusals)}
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
