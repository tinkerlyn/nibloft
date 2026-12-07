import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CAPTURE_VARIABLES, t, type CaptureTarget, type CaptureTargetInfo } from "@nibloft/shared";
import { api } from "../lib/api";
import { pageIcon } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { useDatabase } from "../database/hooks";
import { ColumnValues, PagePicker } from "../buttons/ButtonEditor";
import { Button, ErrorText } from "./ui";

const targetKey = ["capture-target"] as const;

// The variables, written as they are typed: "{{today}}".
const VARIABLES = Object.fromEntries(CAPTURE_VARIABLES.map((v) => [v, `{{${v}}}`]));

/** Where quick notes go: the inbox, or a page or database the person chose. */
export function useCaptureTarget() {
  return useQuery({ queryKey: targetKey, queryFn: () => api<CaptureTargetInfo>("/inbox/target") });
}

/** "Goes to Notes.", under the quick capture box, once notes go somewhere else than the inbox. */
export function CaptureDestination() {
  const page = useCaptureTarget().data?.page;
  if (!page) return null;
  return <span data-capture-destination>{t("capture.goesTo", { title: `${page.icon ? `${pageIcon(page.icon)} ` : ""}${pageTitle(page.title)}` })} </span>;
}

/** My account › Quick capture: the inbox, or a page (notes become subpages) or a database (new rows, columns preset). */
export function CaptureSettings() {
  const qc = useQueryClient();
  const info = useCaptureTarget();
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function save(target: CaptureTarget | null) {
    setError(null);
    try {
      await api("/inbox/target", { method: "PUT", body: { target } });
      await qc.invalidateQueries({ queryKey: targetKey });
      return true;
    } catch (err) {
      setError(err);
      return false;
    }
  }

  if (!info.data) return null;
  const { target, page } = info.data;
  const elsewhere = choosing || !!target;
  const radio = (checked: boolean, onChange: () => void, label: string, help: string, data: string) => (
    <label className="flex items-start gap-2 text-sm">
      <input type="radio" name="capture-target" className="mt-0.5 h-4 w-4 accent-blue-600" checked={checked} onChange={onChange} data-capture-choice={data} />
      <span>
        {label}
        <span className="mt-0.5 block text-xs text-neutral-500">{help}</span>
      </span>
    </label>
  );

  return (
    <div className="space-y-4" data-capture-settings>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("capture.help")}</p>
      {radio(
        !elsewhere,
        () => {
          setChoosing(false);
          if (target) void save(null);
        },
        t("capture.inbox"),
        t("capture.inboxHelp"),
        "inbox",
      )}
      {radio(elsewhere, () => setChoosing(true), t("capture.elsewhere"), t("capture.elsewhereHelp"), "elsewhere")}
      {elsewhere && (
        <div className="ml-6 space-y-3">
          <PagePicker value={target?.pageId ?? null} emptyLabel={t("capture.choose")} onChange={(id) => void save(id ? { pageId: id, values: {} } : null)} />
          {target && !page && <p className="text-sm text-amber-700 dark:text-amber-400">{t("capture.unreachable")}</p>}
          {page && page.kind !== "database" && <p className="text-xs text-neutral-500">{t("capture.pageHelp")}</p>}
          {page?.kind === "database" && (
            <PresetValues key={page.id} databaseId={page.id} values={target!.values} onSave={(values) => save({ pageId: page.id, values })} />
          )}
        </div>
      )}
      <ErrorText error={error} />
    </div>
  );
}

/** The values a database destination gives the columns of each new row, saved together. */
function PresetValues({
  databaseId,
  values,
  onSave,
}: {
  databaseId: string;
  values: Record<string, string>;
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
        values={draft}
        onChange={(v) => {
          setDraft(v);
          setSaved(false);
        }}
      />
      <div className="flex items-center gap-3 pt-1">
        <Button type="button" onClick={async () => setSaved(await onSave(draft))}>
          {t("common.save")}
        </Button>
        {saved && <span className="text-sm text-green-600 dark:text-green-400">{t("common.saved")}</span>}
      </div>
    </div>
  );
}
