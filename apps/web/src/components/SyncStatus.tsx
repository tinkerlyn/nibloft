import { CloudOff, RefreshCw, TriangleAlert, X } from "lucide-react";
import { t } from "@nibloft/shared";
import { matchPath, useLocation } from "react-router-dom";
import { useOnline } from "../lib/api";
import { dismissFailures, useOfflineQueue } from "../lib/offline";
import { useSession } from "../lib/session";
import { usePendingSurfacePages } from "../surface/sync/outbox";

/**
 * Connection state of the app: offline, changes waiting to be sent, or changes the server refused.
 * Shows nothing while everything is saved.
 */
export function SyncStatus({ className = "" }: { className?: string }) {
  const online = useOnline();
  const { pending, failures } = useOfflineQueue();
  const { user } = useSession();
  const pageId = matchPath("/page/:id", useLocation().pathname)?.params.id;
  const otherPages = usePendingSurfacePages(user?.id).some((id) => id !== pageId);
  const pendingElsewhere = otherPages ? t("surfaceSync.pendingOtherPages") : undefined;
  const pill = `flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs ${className}`;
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
