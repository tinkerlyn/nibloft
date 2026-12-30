import { useState } from "react";
import { t, type DatabaseData } from "@nibloft/shared";
import { columnsForPart, declaredTaskColumns, suggestTaskColumns, TASK_PARTS, type SetTaskColumns, type TaskPart } from "@nibloft/shared/task-columns";
import { Button, CancelButton, Modal, useModalClose } from "../components/ui";
import { api } from "../lib/api";

interface Props {
  data: DatabaseData;
  refresh: () => Promise<unknown>;
  onClose: () => void;
}

/** "Use as a task list": which columns are the status, who is responsible and when it is due. */
export function TaskList(props: Props) {
  return (
    <Modal title={t("taskList.title")} onClose={props.onClose} trapFocus>
      <Settings {...props} />
    </Modal>
  );
}

function Settings({ data: { id, properties }, refresh, onClose }: Props) {
  const close = useModalClose(onClose);
  const declared = declaredTaskColumns({ properties });
  // What stands in the settings, also of a column that no longer fits: it can be taken away.
  const some = properties.some(({ config }) => config.meaning?.some((meaning) => meaning.startsWith("task.")));
  const suggested = suggestTaskColumns(properties);
  const [chosen, setChosen] = useState<Partial<Record<TaskPart, string>>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** The column shown for a part. Of a list that is there, a part that is missing stays so until somebody chooses one. */
  const columnOf = (part: TaskPart) => {
    const picked = chosen[part];
    if (picked !== undefined) return columnsForPart(properties, part).find((p) => p.id === picked)?.id ?? "";
    return (declared[part] ?? (some && part !== "status" ? undefined : suggested[part]))?.id ?? "";
  };
  const status = columnOf("status");
  const changed = TASK_PARTS.some((part) => columnOf(part) !== (declared[part]?.id ?? ""));

  const save = async (columns: SetTaskColumns) => {
    setBusy(true);
    setError("");
    try {
      await api(`/databases/${id}/task-columns`, { method: "PUT", body: columns });
      void refresh();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Somebody else may have changed the columns meanwhile.
      void refresh();
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void save({ status, assignee: columnOf("assignee") || null, due: columnOf("due") || null });
      }}
    >
      <p className="text-neutral-600 dark:text-neutral-300">{t("taskList.help")}</p>
      {some && !declared.status && <p className="rounded bg-amber-50 p-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200">{t("taskList.ended")}</p>}
      {TASK_PARTS.map((part) => {
        const fitting = columnsForPart(properties, part);
        if (part === "status" && !fitting.length)
          return (
            <p key={part} role="alert">
              {t("taskList.noStatus")}
            </p>
          );
        return (
          <label key={part} className="block">
            <span className="mb-0.5 block text-xs text-neutral-500">{t(`taskList.${part}`)}</span>
            <select
              className="w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:border-neutral-700 dark:bg-neutral-900"
              value={columnOf(part)}
              required={part === "status"}
              onChange={(e) => setChosen({ ...chosen, [part]: e.target.value })}
            >
              {(part !== "status" || !status) && <option value="">{t(part === "status" ? "common.choose" : "taskList.none")}</option>}
              {fitting.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        {some && (
          <Button type="button" variant="danger" className="mr-auto" disabled={busy} onClick={() => void save({ status: null, assignee: null, due: null })}>
            {t("taskList.stop")}
          </Button>
        )}
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={busy || !status || !changed}>
          {t(declared.status ? "common.save" : "taskList.use")}
        </Button>
      </div>
    </form>
  );
}
