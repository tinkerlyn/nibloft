import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import type { SeveralEntries } from "@nibloft/shared/property-meanings";
import {
  isRequiredPart,
  isWorthSaying,
  pauseText,
  TRACKER_PARTS,
  type TrackerColumn,
  type TrackerDatabases,
  type TrackerInfo,
  type TrackerPart,
  type TrackerPartInfo,
} from "@nibloft/shared/trackers";
import { Button, CancelButton, ErrorText, Modal, Select, useModalClose } from "../components/ui";
import { useDatabaseList } from "../database/hooks";
import { api, ApiError } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { path, TRACKERS, useTrackers } from "./api";
import { Setups, SetUpTracker } from "./Setup";

/**
 * The trackers of a space, in its settings under the feature "Product management", for its owners: their databases, which
 * column is what, and what is missing. "Set up" makes new databases (Setup.tsx), "Add" takes those that are there.
 */
export function Trackers({ workspaceId }: { workspaceId: string }) {
  const { data: trackers, error } = useTrackers(workspaceId);
  const [dialog, setDialog] = useState<"add" | TrackerInfo>();
  return (
    <div className="mt-3 space-y-3 border-t border-neutral-200 pt-3 text-sm dark:border-neutral-800" data-trackers>
      <h3 className="font-medium">{t("trackers.title")}</h3>
      <ErrorText error={error} />
      {trackers && !trackers.length && <p className="text-neutral-500">{t("trackers.empty")}</p>}
      <Setups workspaceId={workspaceId} />
      {trackers?.map((tracker) => (
        <Tracker key={tracker.id} tracker={tracker} workspaceId={workspaceId} onDatabases={() => setDialog(tracker)} />
      ))}
      {trackers && (
        <div className="flex flex-wrap gap-2">
          <SetUpTracker workspaceId={workspaceId} first={!trackers.length} />
          <Button type="button" variant="ghost" onClick={() => setDialog("add")}>
            {t("trackers.add")}
          </Button>
        </div>
      )}
      {trackers && dialog && (
        <Modal title={t(dialog === "add" ? "trackers.add" : "trackers.databases")} onClose={() => setDialog(undefined)} trapFocus>
          <Databases workspaceId={workspaceId} trackers={trackers} tracker={dialog === "add" ? undefined : dialog} onClose={() => setDialog(undefined)} />
        </Modal>
      )}
    </div>
  );
}

const WARNING = "text-amber-700 dark:text-amber-400";

/** A change of the trackers. The answer has all of them as they are then; databases that are open may show other columns. */
function useChange<Input>(workspaceId: string, send: (input: Input) => Promise<{ trackers: TrackerInfo[] }>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: ({ trackers }) => qc.setQueryData([TRACKERS, "space", workspaceId], trackers),
    onError: () => qc.invalidateQueries({ queryKey: [TRACKERS, "space", workspaceId] }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: [TRACKERS, "database"] }), qc.invalidateQueries({ queryKey: ["database"] })]),
  });
}

const nameOf = ({ title }: TrackerInfo) => title || t("trackers.items");

function Tracker({ tracker, workspaceId, onDatabases }: { tracker: TrackerInfo; workspaceId: string; onDatabases: () => void }) {
  const remove = useChange(workspaceId, () => api(path(`/trackers/${tracker.id}`), { method: "DELETE" }));
  const shown = tracker.parts.filter(({ database, pause }) => database || pause);
  const items = shown.find(({ part }) => part === "items");
  return (
    <section className="space-y-4 rounded-md bg-neutral-50 p-3 dark:bg-neutral-900" aria-label={nameOf(tracker)} data-tracker={tracker.id}>
      <h4 className="font-semibold break-words">{nameOf(tracker)}</h4>
      {shown.map((part) => (
        <Part key={part.part} tracker={tracker} found={part} workspaceId={workspaceId} />
      ))}
      {items?.database && !tracker.taskList && <p className={WARNING}>{t("trackers.noTaskList")}</p>}
      <ErrorText error={remove.error} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="ghost" onClick={onDatabases}>
          {t("trackers.databases")}
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={remove.isPending}
          onClick={() => confirm(t("trackers.confirmRemove", { name: nameOf(tracker) })) && remove.mutate(undefined)}
        >
          {t("common.remove")}
        </Button>
      </div>
    </section>
  );
}

function Part({ tracker, found: { part, database, pause, columns }, workspaceId }: { tracker: TrackerInfo; found: TrackerPartInfo; workspaceId: string }) {
  return (
    <div className="space-y-2" data-tracker-part={part}>
      <p>
        <span className="text-neutral-500">{t(`trackers.${part}`)}: </span>
        {database && (
          <Link to={`/page/${database.id}`} className="underline">
            {pageTitle(database.title)}
          </Link>
        )}
        {pause && <span className={WARNING}>{pauseText(pause, t)}</span>}
      </p>
      {columns
        // What points to a database that the tracker doesn't have, or can't use now, is said with that database.
        .filter(({ pause }) => !pause || pause.meaning)
        .map((column) => (
          <Column key={column.meaning} trackerId={tracker.id} part={part} column={column} workspaceId={workspaceId} />
        ))}
    </div>
  );
}

/** Which column has a meaning, with another one to choose. */
function Column({ trackerId, part, column, workspaceId }: { trackerId: string; part: TrackerPart; column: TrackerColumn; workspaceId: string }) {
  const { meaning, pause, fitting } = column;
  const choose = useChange(workspaceId, ({ propertyId, keep }: { propertyId: string | null; keep?: "first" }) =>
    api(path(`/trackers/${trackerId}/columns`), { method: "PUT", body: { part, meaning, propertyId, ...(keep && { keep }) } }),
  );
  const several = choose.error instanceof ApiError && choose.error.code === "several_entries" ? (choose.error.data as SeveralEntries | undefined) : undefined;
  const asked = choose.variables?.propertyId;
  return (
    <div className="grid gap-x-3 gap-y-1 sm:grid-cols-[10rem_1fr] sm:items-center" data-tracker-column={meaning}>
      <label htmlFor={`${trackerId}-${part}-${meaning}`}>{t(meaning)}</label>
      <Select
        id={`${trackerId}-${part}-${meaning}`}
        className="w-full min-w-0 touch:min-h-11"
        value={(choose.isPending ? asked : column.column?.id) ?? ""}
        disabled={choose.isPending || (!fitting.length && !column.column)}
        onChange={(e) => choose.mutate({ propertyId: e.target.value || null })}
      >
        <option value="">{t(fitting.length ? "taskList.none" : "trackers.nothingFits")}</option>
        {fitting.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </Select>
      {pause && isWorthSaying(pause) && (
        <p role="status" className={`sm:col-start-2 ${WARNING}`}>
          {pauseText(pause, t)}
        </p>
      )}
      {choose.error && !choose.isPending && (
        <div role="alert" className="space-y-1 sm:col-start-2">
          <ErrorText error={choose.error} />
          {several && asked && (
            <Button type="button" variant="ghost" onClick={() => choose.mutate({ propertyId: asked, keep: "first" })}>
              {t("property.oneEntryKeepFirst")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** Adds a tracker, or gives one other databases. Those that are in another tracker aren't offered. */
function Databases({ workspaceId, trackers, tracker, onClose }: { workspaceId: string; trackers: TrackerInfo[]; tracker?: TrackerInfo; onClose: () => void }) {
  const close = useModalClose(onClose);
  const { data: all, error } = useDatabaseList();
  const partOf = (part: TrackerPart) => tracker?.parts.find((found) => found.part === part);
  const [chosen, setChosen] = useState<Partial<Record<TrackerPart, string>>>({});
  const value = (part: TrackerPart) => chosen[part] ?? partOf(part)?.database?.id ?? "";
  const elsewhere = new Set(trackers.filter((other) => other !== tracker).flatMap(({ parts }) => parts.flatMap(({ database }) => database?.id ?? [])));
  const databases = all?.filter((database) => database.workspaceId === workspaceId && !elsewhere.has(database.id));
  const save = useChange(workspaceId, (input: TrackerDatabases) =>
    api(path(tracker ? `/trackers/${tracker.id}` : `/spaces/${workspaceId}/trackers`), { method: tracker ? "PATCH" : "POST", body: input }),
  );
  // Only what somebody changed: a database in the trash stays, and comes back.
  const changes: TrackerDatabases = Object.fromEntries(
    TRACKER_PARTS.flatMap((part) => (chosen[part] === undefined || chosen[part] === (partOf(part)?.database?.id ?? "") ? [] : [[part, chosen[part] || null]])),
  );
  const complete = TRACKER_PARTS.every((part) => !isRequiredPart(part) || value(part) || (partOf(part)?.pause && chosen[part] === undefined));

  if (error) return <ErrorText error={error} />;
  if (!databases) return <p className="text-sm text-neutral-500">{t("common.loading")}</p>;
  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(changes, { onSuccess: close });
      }}
    >
      <p className="text-neutral-600 dark:text-neutral-300">{t(databases.length < 2 && !tracker ? "trackers.tooFew" : "trackers.addHelp")}</p>
      {TRACKER_PARTS.map((part) => {
        const required = isRequiredPart(part);
        const taken = new Set(TRACKER_PARTS.flatMap((other) => (other === part ? [] : value(other) || [])));
        return (
          <label key={part} className="block">
            <span className="mb-0.5 block text-xs text-neutral-500">{t(`trackers.${part}`)}</span>
            <Select
              className="w-full touch:min-h-11"
              value={value(part)}
              required={required && !partOf(part)?.pause}
              onChange={(e) => setChosen({ ...chosen, [part]: e.target.value })}
            >
              {(!required || !value(part)) && <option value="">{t(required ? "common.choose" : "trackers.none")}</option>}
              {databases
                .filter(({ id }) => !taken.has(id))
                .map(({ id, title }) => (
                  <option key={id} value={id}>
                    {pageTitle(title)}
                  </option>
                ))}
            </Select>
          </label>
        );
      })}
      <ErrorText error={save.error} />
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={save.isPending || !complete || !Object.keys(changes).length}>
          {t(tracker ? "common.save" : "common.add")}
        </Button>
      </div>
    </form>
  );
}
