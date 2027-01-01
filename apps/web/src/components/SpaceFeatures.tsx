import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t, type SpaceFeatureInfo } from "@nibloft/shared";
import { api } from "../lib/api";
import { keys } from "../lib/queries";
import { SettingsForm, Toggle, type Values } from "./PluginSettings";
import { ErrorText } from "./ui";

/** In the settings of a space, for its owners: the features an administrator made available, each with its switch and settings. */
export function SpaceFeatures({ workspaceId, features }: { workspaceId: string; features: SpaceFeatureInfo[] }) {
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string; enabled?: boolean; values?: Values }) =>
      api(`/workspaces/${workspaceId}/features/${id}`, { method: "PATCH", body }),
    // The list of spaces says what shows in the sidebar and the palette.
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ["space-features", workspaceId] }), qc.invalidateQueries({ queryKey: keys.workspaces })]),
  });
  return (
    <section data-space-features>
      <h2 className="mb-1 text-lg font-semibold">{t("workspace.features")}</h2>
      <p className="mb-3 text-sm text-neutral-500">{t("workspace.featuresHelp")}</p>
      <ErrorText error={update.error} />
      <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {features.map((feature) => (
          <li key={feature.id} className="p-3" data-space-feature={feature.id}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 text-sm">
                <div className="font-medium">{feature.name}</div>
                <p className="text-neutral-500">{feature.description}</p>
                {!feature.allowed && <p className="mt-1 text-amber-700 dark:text-amber-400">{t("workspace.featureNotAllowed")}</p>}
              </div>
              <Toggle
                label={feature.name}
                checked={feature.enabled}
                disabled={update.isPending || (!feature.allowed && !feature.enabled)}
                onChange={(enabled) => update.mutate({ id: feature.id, enabled })}
              />
            </div>
            {feature.enabled && feature.settings.length > 0 && (
              <SettingsForm
                settings={feature.settings}
                current={feature.values}
                pending={update.isPending}
                onSave={(values) => update.mutateAsync({ id: feature.id, values })}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
