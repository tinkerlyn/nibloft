import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t, type DatabaseProperty } from "@nibloft/shared";
import { ACCESS_CHANGED, type AccessColumnInput, type AccessPreview, type AccessSetting } from "@nibloft/shared/project-sharing";
import { Button, CancelButton, ErrorText, Modal, useModalClose } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { AccessList } from "./AccessList";

/** "Share items with their project": access to the rows of a database follows one of its relations (docs/TRACKER_CONTRACTS.md, "Access to rows"). */

const settingKey = (databaseId: string) => ["access-column", databaseId];
const path = (databaseId: string) => `/databases/${databaseId}/access-column`;

/** The setting of a database. Undefined: not known yet, nothing this person may change, or nothing this server does. */
export const useAccessSetting = (databaseId: string, enabled: boolean): AccessSetting | undefined => {
  const { data, isSuccess } = useQuery({
    queryKey: settingKey(databaseId),
    queryFn: () => api<AccessSetting>(path(databaseId)),
    enabled,
    refetchOnMount: "always",
    retry: false,
  });
  return isSuccess ? data : undefined;
};

/** The setting in the menu of a relation: where it is on, and where it could be. */
export function AccessOfItems({ setting, databaseId, prop }: { setting: AccessSetting | undefined; databaseId: string; prop: DatabaseProperty }) {
  const [open, setOpen] = useState(false);
  const help = useId();
  const column = setting?.columns?.find(({ id }) => id === prop.id);
  const on = setting?.propertyId === prop.id;
  if (!setting || (!on && (!column || column.problem === "unfit"))) return null;
  // For who may change the columns, but not who has access: what it does is worth knowing before the column changes.
  const mayChange = !!setting.columns;
  const follows = !on && setting.propertyId !== null;
  const why = on || !column?.problem ? undefined : column.problem === "one_entry" ? t("itemAccess.needsOneEntry") : t("itemAccess.needsRights");
  return (
    <div className="px-1" data-item-access={on ? "on" : "off"}>
      <button
        type="button"
        disabled={!mayChange || !!why || follows}
        aria-describedby={why ? help : undefined}
        onClick={() => setOpen(true)}
        className="flex w-full items-baseline justify-between gap-2 rounded border border-neutral-200 px-2 py-1 text-left enabled:hover:bg-neutral-50 disabled:text-neutral-500 touch:min-h-11 dark:border-neutral-700 dark:enabled:hover:bg-neutral-800"
      >
        <span>{t("itemAccess.title")}</span>
        <span className="shrink-0 text-neutral-500">{t(on ? "plugins.enabled" : "plugins.disabled")}</span>
      </button>
      {why && (
        <p id={help} className="mt-0.5 text-xs text-neutral-500">
          {why}
        </p>
      )}
      {open && <AccessDialog databaseId={databaseId} column={prop} change={on ? "off" : "on"} onClose={() => setOpen(false)} />}
    </div>
  );
}

interface Change {
  databaseId: string;
  column: { id: string; name: string };
  /** "delete": off, and then `onDone` takes the column away. */
  change: "on" | "off" | "delete";
  onDone?: () => void;
}

/** Who gets access, or loses it, and the button that does exactly that: never one without the other. */
export function AccessDialog({ onClose, ...change }: Change & { onClose: () => void }) {
  return (
    <Modal title={t("itemAccess.title")} onClose={onClose} wide>
      <Agree {...change} onClose={onClose} />
    </Modal>
  );
}

function Agree({ databaseId, column, change, onDone, onClose }: Change & { onClose: () => void }) {
  const qc = useQueryClient();
  const close = useModalClose(onClose);
  const on = change === "on";
  const propertyId = on ? column.id : null;
  const [earlierHistory, setEarlierHistory] = useState(false);
  const [changed, setChanged] = useState(false);
  const send = (input: Partial<AccessColumnInput>) => api<AccessPreview>(path(databaseId), { method: "PUT", body: { propertyId, ...input } });
  const key = ["access-preview", databaseId, propertyId];
  const { data, error, isFetching } = useQuery({
    queryKey: key,
    queryFn: () => send({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const agree = useMutation({
    mutationFn: (confirm: string) => send({ confirm, ...(on && earlierHistory && { earlierHistory }) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: settingKey(databaseId) });
      void qc.invalidateQueries({ queryKey: ["shares"] });
      onDone?.();
      close();
    },
    onError: (err) => {
      // Somebody was added, or went: the list as it is now comes with the refusal.
      const isNew = err instanceof ApiError && err.code === ACCESS_CHANGED && !!err.data;
      setChanged(isNew);
      if (isNew) qc.setQueryData(key, err.data as AccessPreview);
    },
  });
  const access = data?.access;
  return (
    <div className="space-y-3 text-sm" data-access-dialog>
      {on && <p>{t("itemAccess.about", { name: column.name })}</p>}
      <ErrorText error={error ?? (changed ? null : agree.error)} />
      {!data && !error && <p role="status">{t("common.loading")}</p>}
      {data && (
        <>
          {!access && <p>{t("itemAccess.loseUnseen")}</p>}
          {!!access?.projects.length && <p className="font-medium">{t(on ? "adopt.shareNow" : "itemAccess.lose")}</p>}
          {access && <AccessList access={access} ends={!on} />}
          {on && <p className="text-xs text-neutral-500">{t("itemAccess.whole")}</p>}
          {on && !!access?.projects.length && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={earlierHistory} onChange={(e) => setEarlierHistory(e.target.checked)} />
              <span>
                {t("itemAccess.earlier")}
                <span className="block text-xs text-neutral-500">{t("itemAccess.earlierHelp")}</span>
              </span>
            </label>
          )}
        </>
      )}
      <div role="status">
        {changed && <p className="rounded-md border border-amber-300 bg-amber-50 p-2 dark:border-amber-800 dark:bg-amber-950">{t("error.accessChanged")}</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <CancelButton onClose={onClose} />
        <Button type="button" disabled={!data || isFetching || agree.isPending} onClick={() => data && agree.mutate(data.confirm)}>
          {t(on ? "itemAccess.turnOn" : change === "off" ? "itemAccess.turnOff" : "property.delete")}
        </Button>
      </div>
    </div>
  );
}
