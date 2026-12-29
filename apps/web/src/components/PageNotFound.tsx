import { t } from "@nibloft/shared";
import { Button } from "./ui";

const column = "mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y) text-neutral-500";
const heading = "text-xl font-semibold text-neutral-900 dark:text-neutral-100";

/** A page that doesn't exist, or that this person may not see: the two read the same. */
export function PageNotFound() {
  return (
    <div className={column}>
      <h1 className={heading}>{t("page.notFound")}</h1>
      <p className="mt-2">{t("page.notFoundHelp")}</p>
    </div>
  );
}

/** A page that the server couldn't be asked for, and that this device has no copy of: whether it exists isn't known. */
export function PageOffline({ onRetry }: { onRetry: () => void }) {
  return (
    <div className={column}>
      <h1 className={heading}>{t("page.offline")}</h1>
      <p className="mt-2 mb-4">{t("page.offlineHelp")}</p>
      <Button onClick={onRetry}>{t("surfaceSync.retry")}</Button>
    </div>
  );
}
