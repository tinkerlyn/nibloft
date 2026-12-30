import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isActiveFilter, t, viewFilters, type DatabaseData, type DatabaseViewInfo } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { Button } from "../components/ui";
import { watchView } from "./queries";

/** Under the bell of a view: watch or stop, and what one is told. */
export function ViewWatchPanel({ data, view, watching }: { data: DatabaseData; view: DatabaseViewInfo; watching: boolean }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  async function toggle() {
    setBusy(true);
    try {
      await watchView(qc, view.id, !watching);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }
  const filtered = viewFilters(view.config).some((filter) => isActiveFilter(filter, data));
  return (
    <div role="dialog" aria-label={t("watch.view")} className="space-y-3 p-2" data-watch-view-panel>
      {/* Stays enabled, so that it keeps the focus. */}
      <Button ref={button} type="button" className="w-full touch:min-h-11" aria-disabled={busy} onClick={() => void (busy || toggle())} data-watch-view-toggle>
        {t(watching ? "watch.stop" : "watch.view")}
      </Button>
      <p className="text-xs text-neutral-600 dark:text-neutral-400">{t(filtered ? "watch.viewTells" : "watch.viewTellsAll")}</p>
    </div>
  );
}
