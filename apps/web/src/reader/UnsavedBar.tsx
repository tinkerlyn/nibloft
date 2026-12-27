import { TriangleAlert } from "lucide-react";
import { t } from "@nibloft/shared";
import { useWaitSaid } from "../page-types/Opening";
import type { AnnotationStore, UnsavedAnnotation } from "./annotations";

/**
 * Shown while annotations are on screen that the server didn't take: what happened, and what can be done with them.
 */
export function UnsavedBar({
  items,
  store,
  temporary,
  heldOffline,
  waiting,
  checking,
}: {
  items: UnsavedAnnotation[];
  store: AnnotationStore;
  temporary: boolean;
  heldOffline: boolean;
  /** Drafts stay hidden and the file can't be drawn on meanwhile, also before the bar says so. */
  waiting: boolean;
  checking: boolean;
}) {
  const saysWaiting = useWaitSaid(!waiting);
  if (!items.length && !temporary && !heldOffline && !saysWaiting) return null;
  const busy = checking || items.some((u) => u.busy);
  const reasons = [...new Set(items.map((u) => u.message).filter(Boolean))];
  return (
    <div
      data-reader-unsaved
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <TriangleAlert size={16} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div role="alert" className="min-w-0 flex-1 basis-64">
        {saysWaiting && <p>{t("reader.draftChecking")}</p>}
        {heldOffline && <p>{t("reader.draftLockedOffline")}</p>}
        {temporary && <p>{t("reader.draftStorageUnavailable")}</p>}
        {items.length > 0 && (
          <>
            <p className="font-medium">{t("reader.unsavedTitle", { count: items.length })}</p>
            <p className="text-xs opacity-80">
              {reasons.length > 0 && <>{reasons.join(" ")} </>}
              {t("reader.unsavedHint")}
            </p>
          </>
        )}
      </div>
      {items.length > 0 && (
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void store.review(
                items.map((u) => u.id),
                "retry",
              )
            }
            className="rounded-md bg-amber-600 px-2.5 py-1 text-xs font-medium text-white outline-none hover:bg-amber-700 focus-visible:ring-2 focus-visible:ring-amber-500/60 disabled:opacity-60"
            data-unsaved-retry
          >
            {busy ? t("reader.saving") : t("reader.saveAgain")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void store.review(
                items.map((u) => u.id),
                "discard",
              )
            }
            className="rounded-md px-2.5 py-1 text-xs outline-none hover:bg-amber-100 focus-visible:ring-2 focus-visible:ring-amber-500/60 disabled:opacity-60 dark:hover:bg-amber-900/40"
            data-unsaved-discard
          >
            {/* Every one at once: the button says how many, so that several aren't thrown away by a slip. */}
            {t("reader.discardUnsaved", { count: items.length })}
          </button>
        </div>
      )}
    </div>
  );
}
