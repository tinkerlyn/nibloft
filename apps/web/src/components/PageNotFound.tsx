import { t } from "@nibloft/shared";

/** A page that doesn't exist, or that this person may not see: the two read the same. */
export function PageNotFound() {
  return (
    <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y) text-neutral-500">
      <h1 className="text-xl font-semibold text-neutral-900 dark:text-neutral-100">{t("page.notFound")}</h1>
      <p className="mt-2">{t("page.notFoundHelp")}</p>
    </div>
  );
}
