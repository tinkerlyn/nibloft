import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OPTIONAL_PAGE_TYPES, t, type InstanceSettings } from "@nibloft/shared";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { capabilitiesKey, useCapabilitiesQuery } from "../lib/capabilities";
import { PageTypeIcon, pageTypeLabel } from "../page-types/PageTypeIcon";

export function PageTypesAdmin() {
  const qc = useQueryClient();
  const capabilities = useCapabilitiesQuery();
  const settings = useQuery({ queryKey: ["admin", "settings"], queryFn: () => api<{ settings: InstanceSettings }>("/admin/settings") });
  const save = useMutation({
    mutationFn: ({ type, enabled }: { type: string; enabled: boolean }) =>
      api<{ settings: InstanceSettings }>("/admin/settings", { method: "PUT", body: { pageTypes: { [type]: enabled } } }),
    onSuccess: async (data) => {
      qc.setQueryData(["admin", "settings"], data);
      await qc.invalidateQueries({ queryKey: capabilitiesKey });
    },
  });
  const supported = OPTIONAL_PAGE_TYPES.filter((type) => capabilities.data?.supported.includes(type));

  return (
    <section>
      <h2 className="mb-3 text-lg font-semibold">{t("pageType.adminTitle")}</h2>
      <ErrorText error={save.error ?? settings.error ?? capabilities.error} />
      {(settings.isPending || capabilities.isPending) && (
        <p role="status" className="text-sm text-neutral-500">
          {t("common.loading")}
        </p>
      )}
      {settings.data && capabilities.data && (
        <div className="space-y-2">
          {supported.length === 0 && <p className="text-sm text-neutral-500">{t("pageType.adminNone")}</p>}
          {supported.map((type) => (
            <label key={type} className="flex cursor-pointer items-start gap-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
              <PageTypeIcon type={type} className="mt-0.5 size-4 shrink-0 text-neutral-500" />
              <span className="min-w-0 flex-1 text-sm">
                <span className="block font-medium">{pageTypeLabel(type)}</span>
                <span id={`page-type-${type}-help`} className="text-neutral-500">
                  {t("pageType.adminHelp")}
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                aria-label={pageTypeLabel(type)}
                aria-describedby={`page-type-${type}-help`}
                checked={save.isPending && save.variables.type === type ? save.variables.enabled : (settings.data.settings.pageTypes?.[type] ?? false)}
                disabled={save.isPending}
                onChange={(e) => save.mutate({ type, enabled: e.target.checked })}
                className="mt-1 accent-blue-600"
              />
            </label>
          ))}
        </div>
      )}
    </section>
  );
}
