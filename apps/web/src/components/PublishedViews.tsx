import { t, type PublicLinkInfo } from "@nibloft/shared";
import { ViewIcon } from "../database/ViewBar";
import { pageIcon } from "../lib/icons";
import { pageTitle } from "../lib/tree";

/** What a public link shows of the databases it reaches: the views chosen, or everything. */
export function PublishedViews({
  link,
  pending,
  onChange,
}: {
  link: PublicLinkInfo;
  pending: boolean;
  onChange: (change: { wholeDatabases?: boolean; views?: Record<string, string[]> }) => void;
}) {
  return (
    <fieldset className="space-y-2 rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-800" disabled={pending} data-published-views>
      <legend className="px-1 font-medium">{t("share.databases")}</legend>
      <label className="flex items-center gap-2">
        <input type="radio" name="published" checked={!link.wholeDatabases} onChange={() => onChange({ wholeDatabases: false })} />
        {t("share.chosenViews")}
      </label>
      {!link.wholeDatabases && (
        <div className="ml-6 max-h-60 space-y-2 overflow-y-auto">
          {link.databases.map((d) => {
            const published = d.views.filter((v) => v.published).map((v) => v.id);
            const toggle = (id: string) => onChange({ views: { [d.id]: published.includes(id) ? published.filter((v) => v !== id) : [...published, id] } });
            return (
              <div key={d.id} role="group" aria-label={pageTitle(d.title)} data-published-database={d.id}>
                {link.databases.length > 1 && (
                  <div className="flex items-center gap-1.5 truncate text-xs text-neutral-500">
                    {d.icon && pageIcon(d.icon)} {pageTitle(d.title)}
                  </div>
                )}
                {d.views.map((v) => (
                  <label key={v.id} className="flex items-center gap-2 py-0.5">
                    <input type="checkbox" checked={v.published} onChange={() => toggle(v.id)} />
                    <ViewIcon type={v.type} /> <span className="truncate">{v.name}</span>
                  </label>
                ))}
                {!published.length && <p className="text-xs text-neutral-500">{t("share.noViews")}</p>}
              </div>
            );
          })}
        </div>
      )}
      <label className="flex items-center gap-2">
        <input type="radio" name="published" checked={link.wholeDatabases} onChange={() => onChange({ wholeDatabases: true })} />
        {t("share.wholeDatabases")}
      </label>
      <p className={`text-xs ${link.wholeDatabases ? "text-amber-700 dark:text-amber-400" : "text-neutral-500"}`}>
        {t(link.wholeDatabases ? "share.wholeDatabasesHelp" : "share.chosenViewsHelp")}
      </p>
    </fieldset>
  );
}
