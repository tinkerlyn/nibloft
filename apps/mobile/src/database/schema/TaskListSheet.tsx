import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { columnsForPart, declaredTaskColumns, suggestTaskColumns, TASK_PARTS, type SetTaskColumns, type TaskPart } from "../../reuse/database";
import { PickingSheet } from "../links/PickingSheet";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { Action, ChoiceField, Note, styles } from "../view-config/controls";
import { useColumns } from "./useColumns";

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  send: () => void;
  close: () => void;
};

/**
 * "Use as a task list": which columns are the status, who is responsible and when it is due, as on the web (`TaskList` there).
 * All three go in one change, which works without a connection too.
 */
export function TaskListSheet({ model, selection, send, close }: Props) {
  const { t } = useAccountPresentation();
  const { columns, problem, declare } = useColumns(model, selection, send);
  const [chosen, setChosen] = useState<Partial<Record<TaskPart, string>>>({});
  const [busy, setBusy] = useState(false);

  const properties = columns?.properties ?? [];
  const declared = declaredTaskColumns({ properties });
  // What stands in the settings, also of a column that no longer fits: it can be taken away.
  const some = properties.some(({ config }) => config.meaning?.some((meaning) => meaning.startsWith("task.")));
  const suggested = suggestTaskColumns(properties);
  /** The column shown for a part. Of a list that is there, a part that is missing stays so until somebody chooses one. */
  const columnOf = (part: TaskPart) => {
    const picked = chosen[part];
    if (picked !== undefined) return columnsForPart(properties, part).find(({ id }) => id === picked)?.id ?? "";
    return (declared[part] ?? (some && part !== "status" ? undefined : suggested[part]))?.id ?? "";
  };
  const status = columnOf("status");
  const changed = TASK_PARTS.some((part) => columnOf(part) !== (declared[part]?.id ?? ""));
  const save = async (next: SetTaskColumns) => {
    setBusy(true);
    if (await declare(next)) close();
    else setBusy(false);
  };

  return (
    <PickingSheet heading={t("taskList.title")} close={close} dismiss="common.cancel" tall>
      {(open) => (
        <ScrollView contentContainerStyle={styles.content}>
          <Note>{t("taskList.help")}</Note>
          {problem && <Note alert>{t(problem)}</Note>}
          {columns === undefined ? (
            <Note>{t("common.loading")}</Note>
          ) : columns === null ? (
            <Note alert>{t("mobileProperty.unavailable")}</Note>
          ) : (
            <>
              {some && !declared.status && <Note alert>{t("taskList.ended")}</Note>}
              {TASK_PARTS.map((part) => {
                const fitting = columnsForPart(properties, part);
                if (part === "status" && !fitting.length)
                  return (
                    <Note key={part} alert>
                      {t("taskList.noStatus")}
                    </Note>
                  );
                return (
                  <ChoiceField
                    key={part}
                    label={t(`taskList.${part}`)}
                    value={columnOf(part)}
                    disabled={busy}
                    open={open}
                    options={[...(part === "status" ? [] : [{ id: "", label: t("taskList.none") }]), ...fitting.map(({ id, name }) => ({ id, label: name }))]}
                    change={(id) => setChosen((now) => ({ ...now, [part]: id }))}
                  />
                );
              })}
              <Action
                label={t(declared.status ? "common.save" : "taskList.use")}
                disabled={busy || !status || !changed}
                press={() => void save({ status, assignee: columnOf("assignee") || null, due: columnOf("due") || null })}
              />
              {some && (
                <View style={styles.field}>
                  <Action label={t("taskList.stop")} disabled={busy} press={() => void save({ status: null, assignee: null, due: null })} />
                </View>
              )}
            </>
          )}
        </ScrollView>
      )}
    </PickingSheet>
  );
}
