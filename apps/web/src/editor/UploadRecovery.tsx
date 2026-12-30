import { subscribeAuthorizationFence } from "../lib/offline-authorization";
import { mayUseDraft } from "../lib/draft-access";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/core";
import { t } from "@nibloft/shared";
import { useRetryWaiting } from "../components/useRetryWaiting";
import { YourStorage } from "../components/YourStorage";
import { useStorageLimitMessage, workspacePolicy } from "../lib/client-policy";
import { surfaceLiveEvent, type SurfaceLiveEvent } from "../lib/live";
import { canUseOfflineOwner, subscribeToOfflineOwner, subscribeToOfflinePause } from "../lib/offline";
import { getSessionUser, useSession } from "../lib/session";
import { subscribeToSignOut } from "../lib/session-actions";
import { subscribeToSessionChange } from "../lib/session-change";
import { documentUploadTarget, editorUploads } from "./upload";
import { createUploadRecovery, EMPTY_UPLOAD_STATE, type UploadRecovery, type UploadTarget } from "./upload-recovery";

/** `list`: for the files of the page (components/Files.tsx), not for a place in its text. */
export function useUploadRecovery(
  pageId: string | null,
  enabled: boolean,
  target?: Editor | string | null,
  databaseId?: string,
  restore?: () => UploadTarget,
  list = false,
) {
  const { user } = useSession();
  const owner = user?.id;
  const recovery = useMemo(() => {
    if (!pageId || !owner || !enabled) return;
    return createUploadRecovery({
      pageId,
      owner,
      cell: databaseId && typeof target === "string" ? { databaseId, propertyId: target } : undefined,
      ownsSession: () => getSessionUser()?.id === owner && canUseOfflineOwner(owner) && mayUseDraft(pageId, true, databaseId),
      restore,
      list,
    });
  }, [pageId, owner, enabled, databaseId, target, restore, list]);

  useLayoutEffect(() => {
    if (!recovery) return;
    const { reset, invalidate } = recovery;
    const stop = [
      subscribeAuthorizationFence(reset, pageId ?? undefined, databaseId),
      subscribeToSignOut(reset),
      subscribeToSessionChange(reset),
      subscribeToOfflineOwner(reset),
      subscribeToOfflinePause(reset),
      recovery.watchJournal(),
    ];
    const recheck = () => {
      if (!document.hidden) void recovery.recheck();
    };
    const onVisibility = () => {
      if (document.hidden && !recovery.getSnapshot().busy) invalidate();
      else if (!document.hidden) recheck();
    };
    const onLive = (event: Event) => {
      const live = (event as CustomEvent<SurfaceLiveEvent>).detail;
      const accessChanged = live.type === "access" || live.type === "pages" || (live.type === "page" && (live.pageId === pageId || live.pageId === databaseId));
      if (accessChanged || live.type === "disconnected") invalidate();
      if (accessChanged || live.type === "connected") recheck();
    };
    window.addEventListener(surfaceLiveEvent, onLive);
    window.addEventListener("online", recheck);
    window.addEventListener("offline", invalidate);
    window.addEventListener("focus", recheck);
    window.addEventListener("pagehide", invalidate);
    document.addEventListener("visibilitychange", onVisibility);
    // Let the editor register its insertion target before probing this destination.
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) recheck();
    });
    return () => {
      mounted = false;
      stop.forEach((unsubscribe) => unsubscribe());
      window.removeEventListener(surfaceLiveEvent, onLive);
      window.removeEventListener("online", recheck);
      window.removeEventListener("offline", invalidate);
      window.removeEventListener("focus", recheck);
      window.removeEventListener("pagehide", invalidate);
      document.removeEventListener("visibilitychange", onVisibility);
      reset();
    };
  }, [recovery, pageId, databaseId]);
  return recovery;
}

export function useEditorUploads(editor: Editor | null, pageId: string, editable: boolean) {
  const restore = useMemo(
    () =>
      editor
        ? () => {
            const scope = editorUploads.get(editor);
            return documentUploadTarget(editor, () => !!scope && editorUploads.get(editor) === scope);
          }
        : undefined,
    [editor],
  );
  const recovery = useUploadRecovery(pageId, editable && !!editor, editor, undefined, restore);
  useLayoutEffect(() => {
    if (!editor || !recovery) return;
    editorUploads.set(editor, { pageId, recovery });
    const clear = () => {
      editorUploads.delete(editor);
      recovery.reset();
    };
    editor.on("destroy", clear);
    return () => {
      editor.off("destroy", clear);
      clear();
    };
  }, [editor, pageId, recovery]);
  return recovery;
}

const empty = () => EMPTY_UPLOAD_STATE;
const unsubscribe = () => () => {};
export function useUploadState(recovery: UploadRecovery | undefined) {
  return useSyncExternalStore(recovery?.subscribe ?? unsubscribe, recovery?.getSnapshot ?? empty, empty);
}

export function UploadRecoveryActions({ recovery, progress = false }: { recovery: UploadRecovery | undefined; progress?: boolean }) {
  const { busy, checking, count, names, errors, retryAt, canRetry, canDiscard, locked, temporary, uncertain, restored, quota, quotaReason, quotaWorkspace } =
    useUploadState(recovery);
  const quotaMessage = useStorageLimitMessage(quotaWorkspace, quotaReason);
  const online = typeof navigator !== "undefined" && navigator.onLine;
  const waiting = useRetryWaiting(retryAt);
  if (!recovery) return null;
  if (!count && !locked && !temporary && !errors.length) {
    return progress && busy ? (
      <p className="sticky top-14 z-20 my-1 md:top-2 w-fit rounded-md bg-white px-1 text-xs text-neutral-500 dark:bg-neutral-900" role="status">
        {t("common.uploading")}
      </p>
    ) : null;
  }
  return (
    <div
      // Above a whole page or synced block it stays in view: the image refused may be far below its beginning. The page's bar is above it on phones.
      className={`${progress ? "sticky top-14 z-20 md:top-2 " : ""}my-1 space-y-1 rounded-md bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200`}
      contentEditable={false}
    >
      <div role="status">
        {locked && <p>{t("editor.uploadRecoveryLocked")}</p>}
        {temporary && <p>{t("editor.uploadRecoveryTemporary")}</p>}
        {count > 0 && (
          <>
            <p className="font-medium">{t("offline.failed", { count })}</p>
            {quota && <p>{quotaMessage}</p>}
            {uncertain && <p>{t("editor.uploadRecoveryUncertain")}</p>}
            {restored && canRetry && <p>{t("editor.uploadRecoveryAtCursor")}</p>}
            <p className="wrap-anywhere">{names.join(", ")}</p>
          </>
        )}
        {errors.map((error, index) => (
          <p key={index}>{error}</p>
        ))}
      </div>
      {/* Only a space whose policy is already read: a page share alone gives no access to it. */}
      {quotaWorkspace && workspacePolicy(quotaWorkspace) && <YourStorage workspaceId={quotaWorkspace} layout="details" />}
      <div className="flex flex-wrap gap-3">
        {locked && !busy && (
          <button type="button" className="underline disabled:opacity-50" disabled={checking} onClick={() => void recovery.recheck()}>
            {t("editor.uploadRecoveryCheckAccess")}
          </button>
        )}
        {canRetry && (
          <button type="button" className="underline disabled:opacity-50" disabled={waiting || !online} onClick={() => void recovery.retry()}>
            {restored ? t("editor.uploadRecoveryInsert") : t("surfaceSync.retry")}
          </button>
        )}
        {canDiscard && (
          <button type="button" className="underline disabled:opacity-50" disabled={!online} onClick={() => void recovery.discard()}>
            {t("reader.discardUnsaved", { count })}
          </button>
        )}
        {!count && !locked && errors.length > 0 && (
          <button type="button" className="underline" onClick={recovery.dismiss}>
            {t("common.close")}
          </button>
        )}
      </div>
    </div>
  );
}
