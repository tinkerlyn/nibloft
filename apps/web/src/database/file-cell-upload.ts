import { t } from "@nibloft/shared";
import { ApiError, apiWithTag } from "../lib/api";
import { captureContentAccess } from "../lib/content-access";
import { mayUseDraft } from "../lib/draft-access";
import { flush, hasQueuedPageEdits, isQueuedPageHeld } from "../lib/offline";

export function fileCellUploadTarget(databaseId: string | undefined, rowId: string, propertyId: string, mounted: () => boolean, refresh: () => void) {
  const readable = captureContentAccess(rowId);
  const valid = () => mounted() && readable() && mayUseDraft(rowId, true, databaseId);
  return {
    valid,
    async applyFileCell(ids: string[], signal: AbortSignal) {
      if (!databaseId || signal.aborted || !valid()) return false;
      // Apply earlier queued cell edits first. A late whole-cell write could otherwise replace this append.
      if (hasQueuedPageEdits(rowId)) await flush();
      if (signal.aborted || !valid() || isQueuedPageHeld(rowId) || hasQueuedPageEdits(rowId)) return false;
      const path = `/databases/${encodeURIComponent(databaseId)}/rows/${encodeURIComponent(rowId)}`;
      const result = await apiWithTag<{ fileUploadsCommitted?: boolean }>(path, { method: "PATCH", body: { fileUploads: { propertyId, ids } }, signal });
      // This mutation has its own recovery journal. A queued or unacknowledged write keeps the file there.
      if (result.fromOffline || result.data?.fileUploadsCommitted !== true) throw new ApiError(502, "internal", t("error.internal"));
      if (signal.aborted || !valid()) return false;
      refresh();
      return true;
    },
  };
}
