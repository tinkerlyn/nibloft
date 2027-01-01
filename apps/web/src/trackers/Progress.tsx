import { numberFormat, t } from "@nibloft/shared";
import { ErrorText } from "../components/ui";
import type { SectionProps } from "../lib/screens";
import { useProgress } from "./api";

/** On the page of a project, a sprint or a release: how much of its items is done. Of those that the reader may read. */
export function Progress({ pageId }: SectionProps) {
  const { data, error, isPending } = useProgress(pageId);
  if (error) return <ErrorText error={error} />;
  if (isPending) return <div data-print-wait className="h-9" />;
  if (!data || !(data.total || data.cancelled)) return <p className="text-neutral-500">{t("trackerSetup.progressNone")}</p>;
  const { done, started, total, cancelled } = data;
  const share = total ? done / total : 0;
  // Rounded down: nothing is at 100 % while an item is open.
  const percent = numberFormat({ style: "percent" }).format(Math.floor(share * 100) / 100);
  const text = t("trackerSetup.progressDone", { done, total, percent });
  return (
    <div className="space-y-1 pt-1" data-progress={`${done}/${total}`}>
      <div className="flex h-2 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800" aria-hidden="true">
        <div className="bg-green-600" style={{ width: `${share * 100}%` }} />
        <div className="bg-blue-500/60" style={{ width: `${total ? (started / total) * 100 : 0}%` }} />
      </div>
      <p>{text}</p>
      {started > 0 && <p className="text-neutral-500">{t("trackerSetup.progressStarted", { count: started })}</p>}
      {cancelled > 0 && <p className="text-neutral-500">{t("trackerSetup.progressCancelled", { count: cancelled })}</p>}
    </div>
  );
}
