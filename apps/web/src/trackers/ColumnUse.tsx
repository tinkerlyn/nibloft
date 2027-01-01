import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { t, type DatabaseProperty } from "@nibloft/shared";
import { COLUMN_MEANINGS, holdsOne, type SetPropertyMeaning } from "@nibloft/shared/property-meanings";
import { endsInTracker, type TrackerMeaning } from "@nibloft/shared/trackers";
import { toastError } from "../components/Toasts";
import { TRACKERS, useTrackerDatabase } from "./api";

/** In the settings of a column whose database is in a tracker: what the column is there. Only what its type allows. */
export function ColumnUse({
  databaseId,
  prop,
  onSetMeaning,
  onEnds,
}: {
  databaseId: string;
  prop: DatabaseProperty;
  onSetMeaning: (change: SetPropertyMeaning) => Promise<unknown>;
  /** Told what would end without the column, as soon as it is known: nothing where it is in no tracker. */
  onEnds: (ends: string[]) => void;
}) {
  const qc = useQueryClient();
  const tracker = useTrackerDatabase(databaseId);
  useEffect(() => {
    if (tracker !== undefined) onEnds(tracker ? endsInTracker(tracker, prop.id, t) : []);
  }, [tracker, prop.id, onEnds]);
  const [busy, setBusy] = useState(false);
  const offered = (tracker?.columns ?? []).filter(({ fitting }) => fitting.some(({ id }) => id === prop.id));
  if (!tracker || !offered.length) return null;
  const had = prop.config.meaning ?? [];
  const change = async (meaning: TrackerMeaning, use: boolean) => {
    setBusy(true);
    try {
      await onSetMeaning({
        meaning: use ? [...new Set([...had, meaning])] : had.filter((other) => other !== meaning),
        ...(use && "single" in COLUMN_MEANINGS[meaning] && !holdsOne(prop) && { single: true }),
      });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: [TRACKERS] });
    }
  };
  return (
    <fieldset className="space-y-1" data-tracker-use>
      <legend className="mb-0.5 text-xs text-neutral-500">{t("trackers.useAs", { name: tracker.title || t("trackers.items") })}</legend>
      {offered.map(({ meaning, column }) => {
        // Another column has it: it is taken from there in the settings of the tracker.
        const other = column && column.id !== prop.id ? column : undefined;
        return (
          <label key={meaning} className={`flex items-center gap-2 px-1 ${other ? "text-neutral-500" : ""}`}>
            <input
              type="checkbox"
              checked={!other && had.includes(meaning)}
              disabled={busy || !!other}
              onChange={(e) => void change(meaning, e.target.checked)}
            />
            <span className="min-w-0 truncate">
              {t(meaning)}
              {other && ` (${t("trackers.usedBy", { name: other.name })})`}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
