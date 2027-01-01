import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, CircleCheck, Search, X } from "lucide-react";
import { appName, t, type AdminPluginInfo } from "@nibloft/shared";
import { api } from "../lib/api";
import { SettingsForm, Toggle, type Values } from "../components/PluginSettings";
import { ErrorText, Rich } from "../components/ui";

/** `module`: a feature of Nibloft itself. `space`: one that the owner of each space switches on. */
type Listed = AdminPluginInfo & { module?: boolean; space?: boolean };

/** Lowercase, without accents, so that "integration" finds "Intégrations". */
function fold(text: string) {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function matches(p: AdminPluginInfo, query: string) {
  const q = fold(query.trim());
  return !q || fold([p.name, p.id, p.description, p.author ?? ""].join(" ")).includes(q);
}

/**
 * Administration section: turn plugins on or off and fill in their settings. The setup assistant shows some of them
 * only (`only`) or all but some (`except`). The features of Nibloft that have the same switch come after them, except there.
 */
export function PluginsAdmin({ only, except }: { only?: string[]; except?: string[] } = {}) {
  const qc = useQueryClient();
  const [query, setQuery] = useState("");
  const list = useQuery({
    queryKey: ["admin", "plugins"],
    queryFn: () => api<{ plugins: Listed[]; broken: { dir: string; error: string }[] }>("/admin/plugins"),
  });
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string; enabled?: boolean; values?: Values }) => api(`/admin/plugins/${id}`, { method: "PATCH", body }),
    // Pages load the blocks and code of plugins: they need the new list.
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ["admin", "plugins"] }), qc.invalidateQueries({ queryKey: ["plugins"] })]),
  });
  const plugins = useMemo(
    () => (list.data?.plugins ?? []).filter((p) => !p.module && !p.space && (!only || only.includes(p.id)) && !except?.includes(p.id)),
    [list.data, only, except],
  );
  const shown = useMemo(() => plugins.filter((p) => matches(p, query)), [plugins, query]);
  const modules = only || except ? [] : (list.data?.plugins ?? []).filter((p) => p.module && matches(p, query));
  const forSpaces = only || except ? [] : (list.data?.plugins ?? []).filter((p) => p.space && matches(p, query));
  const rows = (of: Listed[]) => (
    <ul className="divide-y divide-neutral-200 overflow-hidden rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
      {of.map((p) => (
        <PluginRow key={p.id} plugin={p} pending={update.isPending} onUpdate={(body) => update.mutateAsync({ id: p.id, ...body })} />
      ))}
    </ul>
  );

  return (
    <section>
      <h2 className="mb-1 text-lg font-semibold">{t("admin.plugins")}</h2>
      <p className="mb-3 text-sm text-neutral-500">
        <Rich text={t("plugins.help")} />
      </p>
      <ErrorText error={update.error} />
      {plugins.length > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="relative min-w-0 flex-1 basis-56">
            <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-neutral-400" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setQuery("")}
              placeholder={t("plugins.search")}
              aria-label={t("plugins.search")}
              className="w-full rounded-md border border-neutral-300 bg-white py-2 pr-8 pl-9 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800 [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={t("plugins.clearSearch")}
                title={t("plugins.clearSearch")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600 dark:hover:bg-neutral-700"
              >
                <X size={14} />
              </button>
            )}
          </div>
          <span className="shrink-0 text-sm text-neutral-500">
            {t("plugins.count", { enabled: plugins.filter((p) => p.enabled).length, count: plugins.length })}
          </span>
        </div>
      )}
      {shown.length > 0 && rows(shown)}
      {list.data && !plugins.length && <p className="text-sm text-neutral-500">{t("plugins.none")}</p>}
      {plugins.length > 0 && !shown.length && !modules.length && !forSpaces.length && (
        <p className="py-2 text-sm text-neutral-500">{t("plugins.noMatch", { query: query.trim() })}</p>
      )}
      {forSpaces.length > 0 && (
        <>
          <h3 className="mt-6 mb-1 text-sm font-medium">{t("plugins.spaceFeatures")}</h3>
          <p className="mb-2 text-sm text-neutral-500">{t("plugins.spaceFeaturesHelp")}</p>
          {rows(forSpaces)}
        </>
      )}
      {modules.length > 0 && (
        <>
          <h3 className="mt-6 mb-2 text-sm font-medium" data-modules>
            {appName()} <span className="font-normal text-neutral-400">· {t("plugins.builtin")}</span>
          </h3>
          {rows(modules)}
        </>
      )}
      {list.data?.broken.map((b) => (
        <p key={b.dir} className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {t("plugins.broken", { dir: b.dir, error: b.error })}
        </p>
      ))}
    </section>
  );
}

/** Round mark in front of a plugin: green check when on, grey dot when off, red when it failed. */
function StatusMark({ plugin: p }: { plugin: AdminPluginInfo }) {
  if (p.error) return <CircleAlert size={18} className="shrink-0 text-red-500" aria-label={t("plugins.error", { error: p.error })} />;
  if (p.enabled) return <CircleCheck size={18} className="shrink-0 text-green-600 dark:text-green-500" aria-label={t("plugins.enabled")} />;
  return (
    <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center" aria-label={t("plugins.disabled")} role="img">
      <span className="h-2.5 w-2.5 rounded-full bg-neutral-300 dark:bg-neutral-600" />
    </span>
  );
}

function PluginRow({
  plugin: p,
  pending,
  onUpdate,
}: {
  plugin: Listed;
  pending: boolean;
  onUpdate: (body: { enabled?: boolean; values?: Values }) => Promise<unknown>;
}) {
  const panelId = useId();
  // A plugin that failed opens by itself, so the error is not missed.
  const [open, setOpen] = useState(!!p.error);
  return (
    <li aria-label={`Plugin ${p.name}`} data-plugin={p.id}>
      <div className="flex items-center gap-2 pr-3 sm:pr-4">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-3 text-left hover:bg-neutral-50 sm:pl-4 dark:hover:bg-neutral-900"
        >
          <ChevronRight size={16} className={`shrink-0 text-neutral-400 transition-transform duration-150 ${open ? "rotate-90" : ""}`} aria-hidden />
          <StatusMark plugin={p} />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span className="truncate font-medium">{p.name}</span>
              {!p.module && !p.space && (
                <span className="hidden shrink-0 text-xs text-neutral-400 sm:inline">
                  v{p.version}
                  {p.builtin && ` · ${t("plugins.builtin")}`}
                </span>
              )}
            </span>
            {!open && <span className="block truncate text-sm text-neutral-500">{p.description}</span>}
          </span>
          {p.settings.length > 0 && (
            <span className="hidden shrink-0 text-xs text-neutral-400 md:inline">{t("plugins.settingsCount", { count: p.settings.length })}</span>
          )}
        </button>
        <Toggle label={p.name} checked={p.enabled} disabled={pending} onChange={(enabled) => onUpdate({ enabled })} />
      </div>
      <div id={panelId} hidden={!open} className="px-4 pb-4 sm:pl-[74px]">
        <p className="text-sm text-neutral-600 dark:text-neutral-400">{p.description}</p>
        {p.author && <p className="mt-1 text-xs text-neutral-400">{p.author}</p>}
        {p.homepage && (
          <a href={p.homepage} target="_blank" rel="noopener noreferrer" className="text-xs break-all text-blue-600 hover:underline">
            {p.homepage}
          </a>
        )}
        {p.error && <p className="mt-2 text-sm text-red-600">{t("plugins.error", { error: p.error })}</p>}
        {p.settings.length > 0 && <SettingsForm settings={p.settings} current={p.values} pending={pending} onSave={(values) => onUpdate({ values })} />}
      </div>
    </li>
  );
}
