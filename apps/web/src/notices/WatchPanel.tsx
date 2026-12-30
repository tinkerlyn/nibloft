import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { atLeast, t, type PageDetail, type WatchInfo } from "@nibloft/shared";
import { Avatar } from "../components/Avatar";
import { toastError } from "../components/Toasts";
import { Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { keys } from "../lib/queries";
import { AddWatchers } from "./AddWatchers";
import { useWatchers, watchKey } from "./queries";

/** Under the bell of a page: watch or stop, why one watches, and who else does. */
export function WatchPanel({ page }: { page: PageDetail }) {
  const qc = useQueryClient();
  const { data, error } = useWatchers(page.id);
  const [busy, setBusy] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const ready = !!data;
  useEffect(() => {
    if (ready) button.current?.focus({ preventScroll: true });
  }, [ready]);
  if (!data) return <div className="p-2">{error ? <ErrorText error={error} /> : <p className="text-neutral-500">{t("common.loading")}</p>}</div>;

  async function toggle() {
    setBusy(true);
    try {
      const now = await api<WatchInfo>(`/pages/${page.id}/watch`, { method: "PUT", body: { watching: !data!.watching } });
      await qc.cancelQueries({ queryKey: watchKey(page.id) });
      qc.setQueryData(watchKey(page.id), now);
      qc.setQueryData<PageDetail>(keys.page(page.id), (old) => old && { ...old, watching: now.watching });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const { watching, reason, people } = data;
  const why = !watching ? (reason ? t("watch.stopped") : null) : reason && reason !== "manual" ? t(`watch.why.${reason}`) : null;
  return (
    <div role="dialog" aria-label={t("watch.people")} className="space-y-3 p-2" data-watch-panel>
      {/* Stays enabled, so that it keeps the focus. */}
      <Button ref={button} type="button" className="w-full" aria-disabled={busy} onClick={() => void (busy || toggle())} data-watch-toggle>
        {t(watching ? "watch.stop" : "watch.watch")}
      </Button>
      <p className="text-xs text-neutral-600 dark:text-neutral-400">
        {why && <span className="mb-1 block">{why}</span>}
        {t(data.changes ? "watch.tellsItem" : "watch.tellsPage")}
      </p>
      <div>
        <h3 className="mb-1 text-xs font-medium text-neutral-500 dark:text-neutral-400">{t("watch.people")}</h3>
        {people.length ? (
          <ul className="max-h-60 space-y-1 overflow-y-auto" data-watchers>
            {people.map(({ id, name, avatarUrl }) => (
              <li key={id} className="flex min-w-0 items-center gap-2">
                <Avatar name={name} url={avatarUrl} size={20} />
                <span className="truncate">{name}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-neutral-600 dark:text-neutral-400">{t("watch.nobody")}</p>
        )}
        {atLeast(page.role, "commenter") && <AddWatchers pageId={page.id} />}
      </div>
    </div>
  );
}
