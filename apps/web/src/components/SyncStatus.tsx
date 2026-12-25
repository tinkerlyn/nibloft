import { CloudOff, RefreshCw, TriangleAlert, X } from "lucide-react";
import { t } from "@nibloft/shared";
import { matchPath, useLocation } from "react-router-dom";
import { useOnline } from "../lib/api";
import { dismissFailures, resolveQueuedRefusal, useOfflineQueue } from "../lib/offline";
import { policyMessage } from "../lib/client-policy";
import { useSession } from "../lib/session";
import { usePendingSurfacePages } from "../surface/sync/outbox";
import { useRetryWaiting } from "./useRetryWaiting";

/**
 * Connection state of the app: offline, changes waiting to be sent, or changes the server refused.
 * Shows nothing while everything is saved.
 */
export function SyncStatus({ className = "" }: { className?: string }) {
  const online = useOnline();
  const { pending, locked, refused, failures } = useOfflineQueue();
  const { user } = useSession();
  const waiting = useRetryWaiting(refused[0]?.retryAt);
  const pageId = matchPath("/page/:id", useLocation().pathname)?.params.id;
  const otherPages = usePendingSurfacePages(user?.id).some((id) => id !== pageId);
  const pendingElsewhere = otherPages ? t("surfaceSync.pendingOtherPages") : undefined;
  const pill = `flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs ${className}`;
  if (refused.length && user) {
    const refusal = refused[0]!;
    return (
      <details className={`relative text-xs ${className}`}>
        <summary className="cursor-pointer rounded-full bg-amber-50 px-2 py-0.5 text-amber-800 dark:bg-amber-950 dark:text-amber-300">
          {t("offline.failed", { count: refused.length })}
        </summary>
        <div className="absolute left-0 z-30 mt-1 w-56 space-y-2 rounded-lg border border-neutral-200 bg-white p-2 shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
          <p role="status">{policyMessage(refusal.code)}</p>
          <div className="flex items-center gap-3">
            <button type="button" className="underline disabled:opacity-50" disabled={!online || waiting} onClick={() => resolveQueuedRefusal(refusal, true)}>
              {t("surfaceSync.retry")}
            </button>
            <button type="button" className="underline" onClick={() => resolveQueuedRefusal(refusal, false)}>
              {t("reader.discardUnsaved", { count: 1 })}
            </button>
          </div>
        </div>
      </details>
    );
  }
  if (locked && user && !pending) {
    return (
      <span role="status" className={`${pill} bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300`} title={t("surfaceSync.noPermission")}>
        <TriangleAlert size={13} /> {t("offline.failed", { count: locked })}
      </span>
    );
  }
  if (failures.length) {
    return (
      <span role="status" className={`${pill} bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300`} title={failures.join("\n")}>
        <TriangleAlert size={13} /> {t("offline.failed", { count: failures.length })}
        <button onClick={dismissFailures} aria-label={t("common.close")} className="-mr-1 rounded-full p-0.5 hover:bg-red-100 dark:hover:bg-red-900">
          <X size={12} />
        </button>
      </span>
    );
  }
  if (!online) {
    return (
      <span role="status" className={`${pill} bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300`} title={t("offline.help")}>
        <CloudOff size={13} /> {pending ? t("offline.pending", { count: pending }) : (pendingElsewhere ?? t("offline.label"))}
      </span>
    );
  }
  if (pending || otherPages) {
    return (
      <span role="status" className={`${pill} bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300`}>
        <RefreshCw size={13} className={pending ? "animate-spin" : undefined} /> {pendingElsewhere ?? t("offline.syncing")}
      </span>
    );
  }
  return null;
}
