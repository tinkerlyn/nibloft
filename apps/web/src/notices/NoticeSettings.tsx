import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListFilter } from "lucide-react";
import { Link } from "react-router-dom";
import {
  ACCOUNT_EMAIL_KINDS,
  AUTOMATIC_WATCHING,
  t,
  type AccountEmailKind,
  type EmailPrefs,
  type FeatureNoticeChannel,
  type FeatureNoticeSettings,
  type PushDevices,
  type WatchedView,
  type WatchPrefs,
} from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { watchedViewsKey, watchView } from "./queries";

/** My account › Notifications: what one watches by itself, what comes by e-mail, and what comes to one's iPads. */

export const emailPrefsKey = ["email-prefs"] as const;
export const watchPrefsKey = ["watch-prefs"] as const;
export const pushDevicesKey = ["push-devices"] as const;
export const featureNoticesKey = ["feature-notices"] as const;

type Prefs<K extends string> = Record<K, boolean>;

interface SavedPrefs<K extends string> {
  prefs: Prefs<K>;
}

/** Only the switch that was saved: another one may be on its way. */
function useStorePrefs<K extends string>(queryKey: readonly string[]) {
  const qc = useQueryClient();
  return (kind: K, { prefs }: SavedPrefs<K>) =>
    qc.setQueryData<SavedPrefs<K>>(queryKey, (old) => ({ ...old, prefs: { ...(old?.prefs ?? prefs), [kind]: prefs[kind] } }));
}

/** Switches that are saved one by one. */
function Switches<K extends string, Saved = Prefs<K>>({
  url,
  store,
  prefs,
  kinds,
  label,
  help,
}: {
  url: string;
  /** Keeps what the server says it stored. */
  store: (kind: K, saved: { prefs: Saved }) => void;
  prefs: Prefs<K>;
  kinds: readonly K[];
  label: (kind: K) => string;
  help: string;
}) {
  const [error, setError] = useState<unknown>(null);
  // Shown at once, and until the server has said what it stored.
  const [chosen, setChosen] = useState<Partial<Prefs<K>>>({});
  const toggle = async (kind: K, on: boolean) => {
    setError(null);
    setChosen((old) => ({ ...old, [kind]: on }));
    try {
      store(kind, await api<{ prefs: Saved }>(url, { method: "PUT", body: { [kind]: on } }));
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
  const store = useStorePrefs<keyof WatchPrefs>(watchPrefsKey);
  const { data, error } = useQuery({ queryKey: watchPrefsKey, queryFn: () => api<{ prefs: WatchPrefs }>(url) });
  if (!data) return <ErrorText error={error} />;
  return (
    <>
      <Switches
        url={url}
        store={store}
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
  const store = useStorePrefs<AccountEmailKind>(emailPrefsKey);
  const { data, error } = useQuery({ queryKey: emailPrefsKey, queryFn: () => api<{ enabled: boolean; prefs: EmailPrefs }>(url) });
  if (!data) return <ErrorText error={error} />;
  if (!data.enabled) return <p className="text-sm text-neutral-500">{t("account.emailsOff")}</p>;
  return (
    <Switches
      url={url}
      store={store}
      prefs={data.prefs}
      kinds={ACCOUNT_EMAIL_KINDS}
      label={(kind) => t(`account.email_${kind}`)}
      help={t("account.emailsHelp")}
    />
  );
}

/** Notices that features for spaces have, each kind by itself. Nothing at all, not even its heading, for somebody who has no such feature. */
export function FeatureNotices({ section }: { section: (content: ReactNode) => ReactNode }) {
  const qc = useQueryClient();
  const url = "/account/feature-notices";
  const { data, error } = useQuery({ queryKey: featureNoticesKey, queryFn: () => api<FeatureNoticeSettings>(url) });
  if (!data) return error ? section(<ErrorText error={error} />) : null;
  const { kinds, prefs, mail } = data;
  if (!kinds.length) return null;
  const store = (channel: FeatureNoticeChannel, kind: string, saved: FeatureNoticeSettings["prefs"]) =>
    qc.setQueryData<FeatureNoticeSettings>(
      featureNoticesKey,
      (old) => old && { ...old, prefs: { ...old.prefs, [channel]: { ...old.prefs[channel], [kind]: saved[channel][kind]! } } },
    );
  const label = (kind: string) => kinds.find(({ key }) => key === kind)!.label;
  // An e-mail says what was told in Nibloft, so there is none of what isn't.
  const mailed = kinds.filter(({ key }) => prefs.inbox[key]);
  const switches = (channel: FeatureNoticeChannel, of: typeof kinds) => (
    <Switches<string, FeatureNoticeSettings["prefs"]>
      url={`${url}/${channel}`}
      store={(kind, saved) => store(channel, kind, saved.prefs)}
      prefs={prefs[channel]}
      kinds={of.map(({ key }) => key)}
      label={label}
      help={t(`account.featureNotices_${channel}`)}
    />
  );
  return section(
    <div className="grid gap-5">
      {switches("inbox", kinds)}
      {mail && mailed.length > 0 && switches("email", mailed)}
    </div>,
  );
}

/** Which push notifications come to each iPad on which they are switched on. Its own settings show the same choice. */
export function PushSettings() {
  const qc = useQueryClient();
  const url = "/account/push";
  const { data, error } = useQuery({ queryKey: pushDevicesKey, queryFn: () => api<PushDevices>(url) });
  if (!data) return <ErrorText error={error} />;
  const { devices, complete } = data;
  if (!devices.length) return <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("account.pushesNone")}</p>;
  const store = (id: string, kind: AccountEmailKind, { prefs }: SavedPrefs<AccountEmailKind>) =>
    qc.setQueryData<PushDevices>(
      pushDevicesKey,
      (old) => old && { ...old, devices: old.devices.map((one) => (one.id === id ? { ...one, prefs: { ...one.prefs, [kind]: prefs[kind] } } : one)) },
    );
  return (
    <div className="grid gap-5">
      {devices.map(({ id, name, prefs }) => (
        <Switches
          key={id}
          url={`${url}/${id}`}
          store={(kind, saved) => store(id, kind, saved)}
          prefs={prefs}
          kinds={ACCOUNT_EMAIL_KINDS}
          label={(kind) => t(`account.email_${kind}`)}
          help={t("account.pushesHelp", { name })}
        />
      ))}
      {!complete && devices.some(({ prefs }) => prefs.assigned || prefs.watched) && (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t("account.pushesLater")}</p>
      )}
    </div>
  );
}
