import { t } from "@nibloft/shared";

export function SurfaceStatus({ children, loading = false }: { children: React.ReactNode; loading?: boolean }) {
  return (
    <div role={loading ? "status" : undefined} className="grid h-full min-h-0 place-items-center overflow-auto p-6 text-center text-sm text-neutral-500">
      <div>{children}</div>
    </div>
  );
}

export function UnsupportedSurface() {
  return (
    <SurfaceStatus>
      <p className="font-medium text-neutral-700 dark:text-neutral-200">{t("page.typeUnavailable")}</p>
      <p className="mt-1">{t("pageType.reloadHint")}</p>
    </SurfaceStatus>
  );
}
