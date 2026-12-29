import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CAPTURE_VARIABLES, t, type CaptureTarget, type CaptureTargetInfo, type CaptureTargetInput } from "@nibloft/shared";
import { api } from "../lib/api";
import { pageIcon } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { useDatabase } from "../database/hooks";
import { ColumnValues, PagePicker } from "../buttons/ColumnValues";
import { Button, ErrorText } from "./ui";

const targetKey = ["capture-target"] as const;

// The variables, written as they are typed: "{{today}}".
const VARIABLES = Object.fromEntries(CAPTURE_VARIABLES.map((v) => [v, `{{${v}}}`]));

export function useCaptureTarget() {
  return useQuery({ queryKey: targetKey, queryFn: () => api<CaptureTargetInfo>("/capture/target") });
}

export function useSaveCaptureTarget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (target: CaptureTargetInput["target"]) => api<{ target: CaptureTarget | null }>("/capture/target", { method: "PUT", body: { target } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: targetKey }),
  });
}

export function CaptureDestinationPicker({ pageId, onChange, disabled }: { pageId: string | null; onChange(id: string | null): void; disabled?: boolean }) {
  return (
    <fieldset disabled={disabled}>
      <PagePicker value={pageId} emptyLabel={t("capture.choose")} onChange={onChange} documentsOnly />
    </fieldset>
  );
}

export function CaptureDestination({ page }: { page: NonNullable<CaptureTargetInfo["page"]> }) {
  return <span data-capture-destination>{t("capture.goesTo", { title: `${page.icon ? `${pageIcon(page.icon)} ` : ""}${pageTitle(page.title)}` })} </span>;
}

export function CaptureSettings() {
  const info = useCaptureTarget();
  const save = useSaveCaptureTarget();
  const { target, page } = info.data ?? {};

  return (
    <div className="space-y-3" data-capture-settings>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("capture.help")}</p>
      <p className="text-xs text-neutral-500">{t("capture.elsewhereHelp")}</p>
      {info.data && <CaptureDestinationPicker pageId={page?.id ?? null} disabled={save.isPending} onChange={(id) => save.mutate(id ? { pageId: id } : null)} />}
      {target && !page && <p className="text-sm text-amber-700 dark:text-amber-400">{t("capture.unreachable")}</p>}
      {page?.kind === "database" && target && (
        <PresetValues
          key={page.id}
          databaseId={page.id}
          values={target.values}
          onSave={async (values) => {
            try {
              await save.mutateAsync({ pageId: page.id, values });
              return true;
            } catch {
              return false;
            }
          }}
          disabled={save.isPending}
        />
      )}
      <ErrorText error={save.error ?? info.error} />
    </div>
  );
}

/** The values a database destination gives the columns of each new row, saved together. */
function PresetValues({
  databaseId,
  values,
  onSave,
  disabled,
}: {
  databaseId: string;
  values: Record<string, string>;
  disabled: boolean;
  onSave: (values: Record<string, string>) => Promise<boolean>;
}) {
  const database = useDatabase(databaseId);
  const [draft, setDraft] = useState(values);
  const [saved, setSaved] = useState(false);
  if (!database.data) return null;
  // The title is the note's first line.
  const properties = database.data.properties.filter((p) => p.type !== "title");
  return (
    <div className="space-y-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-800" data-capture-values>
      <h3 className="text-sm font-medium">{t("capture.values")}</h3>
      <p className="text-xs text-neutral-500">{t("capture.valuesHelp", VARIABLES)}</p>
      <ColumnValues
        properties={properties}
        newRowOf={databaseId}
        values={draft}
        onChange={(v) => {
          setDraft(v);
          setSaved(false);
        }}
      />
      <div className="flex items-center gap-3 pt-1">
        <Button type="button" disabled={disabled} onClick={async () => setSaved(await onSave(draft))}>
          {t("common.save")}
        </Button>
        {saved && <span className="text-sm text-green-600 dark:text-green-400">{t("common.saved")}</span>}
      </div>
    </div>
  );
}
