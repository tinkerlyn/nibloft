import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListFilter } from "lucide-react";
import { Link } from "react-router-dom";
import { ACCOUNT_EMAIL_KINDS, AUTOMATIC_WATCHING, t, type EmailPrefs, type WatchedView, type WatchPrefs } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { watchedViewsKey, watchView } from "./queries";

/** My account › Notifications: what one watches by itself, and what comes by e-mail. */

export const emailPrefsKey = ["email-prefs"] as const;
export const watchPrefsKey = ["watch-prefs"] as const;

type Prefs<K extends string> = Record<K, boolean>;

/** Switches that are saved one by one. */
function Switches<K extends string>({
  url,
  queryKey,
  prefs,
  kinds,
  label,
  help,
}: {
  url: string;
  queryKey: readonly string[];
  prefs: Prefs<K>;
  kinds: readonly K[];
  label: (kind: K) => string;
  help: string;
}) {
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  // Shown at once, and until the server has said what it stored.
  const [chosen, setChosen] = useState<Partial<Prefs<K>>>({});
  const toggle = async (kind: K, on: boolean) => {
    setError(null);
    setChosen((old) => ({ ...old, [kind]: on }));
    try {
      const saved = await api<{ prefs: Prefs<K> }>(url, { method: "PUT", body: { [kind]: on } });
      qc.setQueryData<{ prefs: Prefs<K> }>(queryKey, (old) => ({ ...old, prefs: { ...(old?.prefs ?? saved.prefs), [kind]: saved.prefs[kind] } }));
    } catch (err) {
      setError(err);
    }
    setChosen(({ [kind]: _, ...others }) => others as Partial<Prefs<K>>);
  };
  return (
    <fieldset data-switches={url}>
      <legend className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{help}</legend>
      <div className="grid gap-2 touch:gap-0">
        {kinds.map((kind) => (
          <label key={kind} className="flex items-center gap-2 text-sm touch:min-h-11">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-blue-600"
              checked={chosen[kind] ?? prefs[kind]}
              onChange={(e) => void toggle(kind, e.target.checked)}
              data-switch={kind}
            />
            {label(kind)}
          </label>
        ))}
      </div>
      <ErrorText error={error} />
    </fieldset>
  );
}

export function WatchSettings() {
  const url = "/account/watching";
  const { data, error } = useQuery({ queryKey: watchPrefsKey, queryFn: () => api<{ prefs: WatchPrefs }>(url) });
  if (!data) return <ErrorText error={error} />;
  return (
    <>
      <Switches
        url={url}
        queryKey={watchPrefsKey}
        prefs={data.prefs}
        kinds={AUTOMATIC_WATCHING}
        label={(reason) => t(`watch.auto.${reason}`)}
        help={t("watch.autoHelp")}
      />
      <p className="mt-3 text-xs text-neutral-500 dark:text-neutral-400">{t("watch.autoNote")}</p>
    </>
  );
}

/** The views one watches, to open or to stop. */
export function WatchedViews() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: watchedViewsKey, queryFn: () => api<{ views: WatchedView[] }>("/account/watched-views") });
  if (!data) return <ErrorText error={error} />;
  if (!data.views.length) return <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("watch.viewsNone")}</p>;
  return (
    <>
      <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t("watch.viewsHelp")}</p>
      <ul className="divide-y divide-neutral-200 text-sm dark:divide-neutral-800" data-watched-views>
        {data.views.map(({ id, name, database, page }) => (
          <li key={id} className="flex items-center gap-2 py-1.5">
            <Link to={`/page/${page?.id ?? database.id}`} className="flex min-w-0 flex-1 items-center gap-2 rounded hover:underline touch:min-h-11">
              <ListFilter size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0">
                <span className="block truncate">{name}</span>
                <span className="block truncate text-xs text-neutral-500 dark:text-neutral-400">
                  {[database.title || t("common.untitled"), page && t("watch.viewOn", { page: page.title || t("common.untitled") })].filter(Boolean).join(" ")}
                </span>
              </span>
            </Link>
            <Button
              type="button"
              variant="ghost"
              className="shrink-0 touch:min-h-11"
              aria-label={t("watch.viewStop", { name })}
              onClick={() => void watchView(qc, id, false).catch(toastError)}
            >
              {t("watch.stop")}
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Which e-mails somebody gets, once administrators set e-mail up. */
export function EmailSettings() {
  const url = "/account/email";
  const { data, error } = useQuery({ queryKey: emailPrefsKey, queryFn: () => api<{ enabled: boolean; prefs: EmailPrefs }>(url) });
  if (!data) return <ErrorText error={error} />;
  if (!data.enabled) return <p className="text-sm text-neutral-500">{t("account.emailsOff")}</p>;
  return (
    <Switches
      url={url}
      queryKey={emailPrefsKey}
      prefs={data.prefs}
      kinds={ACCOUNT_EMAIL_KINDS}
      label={(kind) => t(`account.email_${kind}`)}
      help={t("account.emailsHelp")}
    />
  );
}
